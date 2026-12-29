import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier } from "@bizora/shared";
import { getDb, TenantRepository } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { governedInvoke } from "../ai/governor.js";
import { RateLimitQueuedError, type RouteKey } from "../ai/model-router.js";
import { searchScopedRag } from "../ai/context-generator.js";
import { runWebsiteAgentChain } from "../ai/website-chain.js";
import { runBrandAgentChain } from "../ai/brand-chain.js";
import {
  channelDisplayName,
  enqueueSocialJob,
  normalizeSocialChannel,
  processNextQueuedSocialJob,
  type SocialChannel
} from "../ai/social-chain.js";
import { listNotificationsForRole } from "../services/notifications.js";
import { createDraftAndApproval, type CarouselSlide, type DeliverableType } from "../services/approval-engine.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const RouteKeySchema = z.enum([
  "fast_check",
  "reasoning",
  "founder_reasoning",
  "image_gen",
  "embeddings",
  "logo_vectorize"
]);

const UpdateRouteSchema = z.object({
  active_env: z.enum(["prototype", "production"]).optional(),
  prototype_model_id: z.string().min(2).max(120).optional(),
  production_model_id: z.string().min(2).max(120).optional()
});

const TestInvokeSchema = z.object({
  client_id: z.string().min(1).default("cli_aarav_textiles"),
  agent_name: z.string().min(1).max(60).default("greeting"),
  route_key: RouteKeySchema.default("fast_check"),
  prompt: z.string().min(1).max(1500)
});

const AiChatSchema = z.object({
  message: z.string().min(1).max(2000),
  client_id: z.string().optional(),
  session_id: z.string().trim().max(120).optional(),
  agent_name: z.string().max(60).default("greeting"),
  route_key: RouteKeySchema.default("reasoning"),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(16000)
      })
    )
    .max(12)
    .optional()
    .default([])
});

export async function registerGovernanceRoutes(app: FastifyInstance): Promise<void> {
  // 1. Live Governance & Shadow Cost Summary (Founder + Handler)
  app.get(
    "/api/governance/summary",
    { preHandler: requireAuth(["founder", "handler"]) },
    async (_req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });

      const now = new Date();
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

      const [routes, clients, recentLedger, byClientAgg, byAgentAgg, alerts] = await Promise.all([
        db.collection(COLLECTIONS.modelRoutes).find({}).sort({ route_key: 1 }).toArray(),
        db.collection(COLLECTIONS.clients).find({}).toArray(),
        db.collection(COLLECTIONS.usageLedger).find({}).sort({ created_at: -1 }).limit(25).toArray(),
        db
          .collection(COLLECTIONS.usageLedger)
          .aggregate([
            { $match: { created_at: { $gte: monthStart } } },
            {
              $group: {
                _id: "$client_id",
                requests: { $sum: "$metrics.requests" },
                inputTokens: { $sum: "$metrics.input_tokens" },
                outputTokens: { $sum: "$metrics.output_tokens" },
                images: { $sum: "$metrics.images_generated" },
                actualCostInr: { $sum: "$actual_cost_inr" },
                shadowTextCostInr: { $sum: "$shadow_text_cost_inr" },
                shadowProdCostInr: { $sum: "$shadow_prod_cost_inr" }
              }
            }
          ])
          .toArray(),
        db
          .collection(COLLECTIONS.usageLedger)
          .aggregate([
            { $match: { created_at: { $gte: monthStart } } },
            {
              $group: {
                _id: "$agent_name",
                requests: { $sum: "$metrics.requests" },
                shadowProdCostInr: { $sum: "$shadow_prod_cost_inr" }
              }
            },
            { $sort: { requests: -1 } }
          ])
          .toArray(),
        listNotificationsForRole(db, "founder", undefined, 20)
      ]);

      const usageMap = new Map(byClientAgg.map((row) => [String(row._id), row]));
      const clientBudgets = clients.map((c) => {
        const cid = String(c._id);
        const tier = ((c.plan_tier as PlanTier) || "mid");
        const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.mid;
        const u = usageMap.get(cid);
        const shadowText = Number((u?.shadowTextCostInr || 0).toFixed(4));
        const cap = plan.textBudgetCapInr;
        const utilPct = Number(((shadowText / cap) * 100).toFixed(2));
        return {
          clientId: cid,
          displayName: String(c.display_name || cid),
          planName: plan.displayName,
          planTier: tier,
          textBudgetCapInr: cap,
          requests: u?.requests || 0,
          inputTokens: u?.inputTokens || 0,
          outputTokens: u?.outputTokens || 0,
          actualCostInr: Number((u?.actualCostInr || 0).toFixed(4)),
          shadowTextCostInr: shadowText,
          shadowProdCostInr: Number((u?.shadowProdCostInr || 0).toFixed(4)),
          utilisationPct: utilPct
        };
      });

      const totals = clientBudgets.reduce(
        (acc, c) => {
          acc.requests += c.requests;
          acc.actualCostInr += c.actualCostInr;
          acc.shadowProdCostInr += c.shadowProdCostInr;
          return acc;
        },
        { requests: 0, actualCostInr: 0, shadowProdCostInr: 0 }
      );

      return {
        ok: true,
        asOf: now.toISOString(),
        totals: {
          requests: totals.requests,
          actualCostInr: Number(totals.actualCostInr.toFixed(4)),
          shadowProdCostInr: Number(totals.shadowProdCostInr.toFixed(4)),
          activeRoutes: routes.length,
          openFounderAlerts: alerts.filter((a) => !a.read_at).length
        },
        clientBudgets,
        byAgent: byAgentAgg,
        routes,
        recentLedger,
        alerts
      };
    }
  );

  // 2. List all Model Router configurations
  app.get(
    "/api/governance/model-routes",
    { preHandler: requireAuth(["founder", "handler"]) },
    async (_req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const routes = await db.collection(COLLECTIONS.modelRoutes).find({}).sort({ route_key: 1 }).toArray();
      return { ok: true, routes };
    }
  );

  // 3. Switch Prototype <-> Production or model_id (FOUNDER ONLY)
  app.patch(
    "/api/governance/model-routes/:routeKey",
    { preHandler: requireAuth(["founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { routeKey } = req.params as { routeKey: string };
      const keyParsed = RouteKeySchema.safeParse(routeKey);
      if (!keyParsed.success) {
        return reply.status(400).send({ ok: false, error: `Invalid routeKey: ${routeKey}` });
      }
      const parsed = UpdateRouteSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Invalid route update", issues: parsed.error.issues });
      }

      const $set: Record<string, unknown> = { updated_by: user.sub, updated_at: new Date() };
      if (parsed.data.active_env) $set.active_env = parsed.data.active_env;
      if (parsed.data.prototype_model_id) $set["prototype.model_id"] = parsed.data.prototype_model_id;
      if (parsed.data.production_model_id) $set["production.model_id"] = parsed.data.production_model_id;

      await db.collection(COLLECTIONS.modelRoutes).updateOne({ route_key: keyParsed.data }, { $set });
      await db.collection(COLLECTIONS.auditLog).insertOne({
        client_id: null,
        actor_user_id: user.sub,
        actor_role: user.role,
        action: "governance.update_model_route",
        resource_type: "model_route",
        resource_id: keyParsed.data,
        diff_summary: JSON.stringify(parsed.data),
        created_at: new Date()
      });

      const updated = await db.collection(COLLECTIONS.modelRoutes).findOne({ route_key: keyParsed.data });
      return { ok: true, route: updated };
    }
  );

  // 4. Trigger a live governed AI test call & log directly to usage_ledger (Founder + Handler)
  app.post(
    "/api/governance/test-invoke",
    { preHandler: requireAuth(["founder", "handler"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });

      const parsed = TestInvokeSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Invalid test invocation", issues: parsed.error.issues });
      }

      try {
        const out = await governedInvoke(db, {
          clientId: parsed.data.client_id,
          agentName: parsed.data.agent_name,
          routeKey: parsed.data.route_key as RouteKey,
          prompt: parsed.data.prompt,
          systemPrompt: "You are a concise Bizora assistant. Never invent numbers not given to you."
        });

        return {
          ok: true,
          usageId: out.usageId,
          executionMode: out.result.executionMode,
          modelUsed: out.result.prototypeModel,
          shadowProdModel: out.result.shadowProdModel,
          tokens: { input: out.result.inputTokens, output: out.result.outputTokens },
          actualCostInr: out.actualCostInr,
          shadowTextCostInr: out.shadowTextCostInr,
          budgetAlertTriggered: out.budgetAlertTriggered,
          reply: out.result.text
        };
      } catch (err) {
        if (err instanceof RateLimitQueuedError) {
          return reply.status(429).send({
            ok: false,
            queued: true,
            retryAfterSec: err.retryAfterSec,
            error: err.message
          });
        }
        return reply.status(502).send({
          ok: false,
          error: err instanceof Error ? err.message : "Model invocation failed"
        });
      }
    }
  );

  // 5. Authenticated Governed AI Chat (Client Portal & Internal Portal)
  // Queries live MongoDB entities (users, clients, products, orders, approvals, usage_ledger)
  // and logs EVERY prompt to usage_ledger & agent_messages.
  app.post(
    "/api/ai/chat",
    { preHandler: requireAuth(["founder", "handler", "client_owner", "client_staff"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = AiChatSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Enter a message to send." });
      }

      const isInternal = user.role === "founder" || user.role === "handler";
      const message = parsed.data.message.trim();
      const chatSessionId =
        parsed.data.session_id && parsed.data.session_id.trim()
          ? parsed.data.session_id.trim()
          : `sess_${crypto.randomBytes(6).toString("hex")}`;
      const lowerMsg = message.toLowerCase();
      const chatHistory = parsed.data.history || [];
      const recentUserHistory = chatHistory
        .filter((h) => h.role === "user")
        .slice(-4)
        .map((h) => h.content)
        .join(" ");
      const recentAllHistory = chatHistory
        .slice(-6)
        .map((h) => `${h.role === "user" ? user.name : "Assistant"}: ${h.content.slice(0, 500)}`)
        .join("\n");
      const asOf = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });

      let scopedClientId: string | undefined;
      let matchedUserDoc: Record<string, unknown> | null = null;
      let matchedClientDoc: Record<string, unknown> | null = null;
      let dbDocsRead = 0;

      if (!isInternal) {
        // Non-internal users are strictly locked to their own server session client_id
        scopedClientId = user.clientId;
        if (!scopedClientId) {
          return reply.status(400).send({ ok: false, error: "Missing client scope for AI request." });
        }
        matchedClientDoc = (await db
          .collection(COLLECTIONS.clients)
          .findOne({ _id: scopedClientId as never })) as Record<string, unknown> | null;
        dbDocsRead += 1;
      } else {
        // Internal (Founder / Handler): resolve any mentioned client or owner name live from MongoDB
        const [allClients, allUsers] = await Promise.all([
          db.collection(COLLECTIONS.clients).find({}).toArray(),
          db.collection(COLLECTIONS.users).find({ client_id: { $ne: null } }).toArray()
        ]);
        dbDocsRead += allClients.length + allUsers.length;

        // Helper: fuzzy token match (handles singular/plural like "urban thread" -> "Urban Threads")
        const normTokens = (s: string) =>
          s
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, " ")
            .split(/\s+/)
            .filter((t) => t.length >= 3);

        const matchesPhraseFuzzy = (msgLower: string, phrase: string): boolean => {
          const pLower = phrase.toLowerCase().trim();
          if (!pLower) return false;
          if (msgLower.includes(pLower)) return true;
          const pTokens = normTokens(pLower);
          if (pTokens.length === 0) return false;
          // Match if all significant tokens (or their singular stems) appear in the message
          return pTokens.every((tok) => {
            const stem = tok.endsWith("s") && tok.length > 4 ? tok.slice(0, -1) : tok;
            return msgLower.includes(stem);
          });
        };

        // 1. Match any user name or email explicitly mentioned in the prompt (e.g., "Priya Nair" or "Priya")
        for (const u of allUsers) {
          const fullName = String(u.name || "");
          const firstName = fullName.toLowerCase().split(/\s+/)[0] || "";
          const email = String(u.email || "").toLowerCase();
          if (
            matchesPhraseFuzzy(lowerMsg, fullName) ||
            (email && lowerMsg.includes(email)) ||
            (firstName.length >= 4 && lowerMsg.includes(firstName))
          ) {
            matchedUserDoc = u as Record<string, unknown>;
            matchedClientDoc =
              (allClients.find((c) => String(c._id) === String(u.client_id)) as
                | Record<string, unknown>
                | undefined) || null;
            break;
          }
        }

        // 2. Match any business name explicitly mentioned (fuzzy singular/plural: "urban thread" -> "Urban Threads")
        if (!matchedClientDoc) {
          for (const c of allClients) {
            const biz = String(c.display_name || "");
            if (matchesPhraseFuzzy(lowerMsg, biz)) {
              matchedClientDoc = c as Record<string, unknown>;
              matchedUserDoc =
                (allUsers.find((u) => String(u.client_id) === String(c._id) && u.role === "client_owner") as
                  | Record<string, unknown>
                  | undefined) || null;
              break;
            }
          }
        }

        // 2.5 Sticky conversation client memory: if user didn't name a client in this follow-up message,
        // check the recent messages in the SAME chat thread before falling back to dropdown default!
        if (!matchedClientDoc && chatHistory.length > 0) {
          const histReversed = [...chatHistory].reverse().slice(0, 4);
          for (const h of histReversed) {
            const hLower = h.content.toLowerCase();
            for (const c of allClients) {
              const biz = String(c.display_name || "");
              if (matchesPhraseFuzzy(hLower, biz)) {
                matchedClientDoc = c as Record<string, unknown>;
                break;
              }
            }
            if (matchedClientDoc) break;
          }
        }

        // 3. Otherwise fall back to the explicitly selected client_id dropdown (when not "all")
        if (!matchedClientDoc && parsed.data.client_id && parsed.data.client_id !== "all") {
          matchedClientDoc =
            (allClients.find(
              (c) =>
                String(c._id) === parsed.data.client_id ||
                String(c.display_name || "").toLowerCase() === parsed.data.client_id!.toLowerCase()
            ) as Record<string, unknown> | undefined) || null;
        }

        if (matchedClientDoc && !matchedUserDoc) {
          matchedUserDoc =
            (allUsers.find(
              (u) => String(u.client_id) === String(matchedClientDoc!._id) && u.role === "client_owner"
            ) as Record<string, unknown> | undefined) || null;
        }

        scopedClientId = matchedClientDoc ? String(matchedClientDoc._id) : "cli_aarav_textiles";
      }

      // Fetch exact live records for the resolved client (or live portfolio overview if internal & unmatched)
      let groundedSummary = "";
      let systemContext = "";
      let responseIsSampleData = false;

      if (matchedClientDoc) {
        const cid = String(matchedClientDoc._id);
        const repo = TenantRepository.forClient(db, cid);
        const [products, orders, returns, pendingApprovals, briefCount, activeContext, ragResult, usageAgg] = await Promise.all([
          repo.find(COLLECTIONS.products, { active: { $ne: false } }, { limit: 200 }),
          repo.find(COLLECTIONS.orders, {}, { sort: { created_at: -1 }, limit: 500 }),
          repo.find(COLLECTIONS.returns, {}, { sort: { created_at: -1 }, limit: 100 }),
          repo.count(COLLECTIONS.approvals, { final_outcome: "pending" }),
          repo.count(COLLECTIONS.briefs),
          repo.findOne(COLLECTIONS.contextVersions, { is_active: true }),
          searchScopedRag(db, cid, message, 5),
          db
            .collection(COLLECTIONS.usageLedger)
            .aggregate<{ reqs: number; shadow: number }>([
              { $match: { client_id: cid } },
              { $group: { _id: null, reqs: { $sum: "$metrics.requests" }, shadow: { $sum: "$shadow_prod_cost_inr" } } }
            ])
            .toArray()
        ]);
        dbDocsRead += products.length + orders.length + returns.length + ragResult.count + 4;

        const tier = ((matchedClientDoc.plan_tier as PlanTier) || "mid");
        const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.mid;
        const ownerName = matchedUserDoc ? String(matchedUserDoc.name) : "Client Owner";
        const ownerEmail = matchedUserDoc ? String(matchedUserDoc.email) : "";
        const bizName = String(matchedClientDoc.display_name || cid);

        const hasSampleData =
          products.some((p) => Boolean(p.sample_batch_id)) || orders.some((o) => Boolean(o.sample_batch_id));
        responseIsSampleData = hasSampleData;
        const sampleTag = "";

        const recognizedSalesOrders = orders.filter((o) => o.is_sale_recognized !== false && o.status !== "lost_in_transit");
        const lostOrders = orders.filter((o) => o.status === "lost_in_transit");
        const totalSalesInr = recognizedSalesOrders.reduce((s, o) => s + Number(o.total_inr || 0), 0);
        const lostExcludedInr = lostOrders.reduce((s, o) => s + Number(o.total_inr || 0), 0);
        const lowStockItems = products.filter(
          (p) => Number(p.stock_available || 0) <= Number(p.low_stock_threshold ?? 5)
        );
        const returnsSellable = returns.filter((r) => r.condition === "sellable").length;
        const returnsDamaged = returns.filter((r) => r.condition === "damaged").length;

        const soldBySku = new Map<string, { units: number; revenue: number; title: string }>();
        for (const ord of recognizedSalesOrders) {
          const items = Array.isArray(ord.items) ? ord.items : [];
          for (const it of items) {
            const sku = String(it.sku || "");
            if (!sku) continue;
            const prev = soldBySku.get(sku) || { units: 0, revenue: 0, title: String(it.title || sku) };
            prev.units += Number(it.qty || 0);
            prev.revenue += Number(it.line_total_inr || 0);
            soldBySku.set(sku, prev);
          }
        }
        const skuPerformance = products.map((p) => {
          const sku = String(p.sku || "");
          const agg = soldBySku.get(sku) || { units: 0, revenue: 0, title: String(p.title || sku) };
          return {
            sku,
            title: String(p.title || sku),
            units: agg.units,
            revenue: agg.revenue,
            stock: Number(p.stock_available || 0),
            damaged: Number(p.stock_damaged || 0),
            threshold: Number(p.low_stock_threshold ?? 5)
          };
        });
        const bestSellers = [...skuPerformance].filter((s) => s.units > 0).sort((a, b) => b.units - a.units).slice(0, 3);
        const slowMovers = [...skuPerformance].sort((a, b) => a.units - b.units).slice(0, 3);

        const productLines = products
          .slice(0, 5)
          .map((p) => `${p.sku}: ${p.title} (₹${p.price_inr}, ${p.stock_available} in stock)`)
          .join("; ");

        const salesLine =
          orders.length === 0
            ? `Sales figures: Not recorded yet (0 orders in database for ${bizName} as of ${asOf}).`
            : `Sales figures: ₹${totalSalesInr.toLocaleString("en-IN")} across ${recognizedSalesOrders.length} recognized orders (${orders.length} total orders as of ${asOf}${lostOrders.length > 0 ? `; ${lostOrders.length} lost-in-transit parcel worth ₹${lostExcludedInr.toLocaleString("en-IN")} excluded from sales` : ""}).`;

        const ctxProfile = (activeContext?.structured_profile as Record<string, unknown> | undefined) || null;
        const ctxGaps = (activeContext?.gaps as Array<{ label: string }> | undefined) || [];
        const contextLine = activeContext
          ? `• Client Context File: v${activeContext.version_no} active (${ctxGaps.length} gap(s) marked: ${
              ctxGaps.map((g) => g.label).join(", ") || "None"
            })${ctxProfile?.business_summary ? `\n  Summary: ${ctxProfile.business_summary}` : ""}${
              ragResult.count > 0 ? `\n  Top Scoped RAG match: "${ragResult.passages[0].chunk_text.slice(0, 140)}"` : ""
            }`
          : "• Client Context File: Not submitted yet (submit via Business Brief screen)";

        const bestLine = bestSellers.length
          ? bestSellers.map((b) => `${b.sku} (${b.title} — ${b.units} sold, ₹${b.revenue.toLocaleString("en-IN")})`).join("; ")
          : "No sales recorded yet";
        const slowLine = slowMovers.length
          ? slowMovers.map((s) => `${s.sku} (${s.title} — ${s.units} sold, ${s.stock} in stock)`).join("; ")
          : "None";
        const lowLine = lowStockItems.length
          ? lowStockItems.map((p) => `${p.sku} (${p.stock_available} left, threshold ${p.low_stock_threshold ?? 5})`).join("; ")
          : "None";
        const lostLine = lostOrders.length
          ? lostOrders
              .map((o) => `${o.order_no} (₹${Number(o.total_inr || 0).toLocaleString("en-IN")} — NOT counted as sale, courier claim: ${o.courier_claim_status || "filed"})`)
              .join("; ")
          : "0 lost parcels";

        // Build full factual context for live Gemini LLM
        systemContext =
          `Client: ${bizName}${sampleTag} | Owner: ${ownerName}${ownerEmail ? ` (${ownerEmail})` : ""}\n` +
          `Plan: ${plan.displayName} (₹${plan.monthlyFeeInr.toLocaleString("en-IN")}/mo, ${plan.postsPerMonth} posts & ${plan.reelsPerMonth} reels/mo, channels: ${plan.channels.join(", ")})\n` +
          `Sales as of ${asOf}: ${salesLine}\n` +
          `Best Sellers: ${bestLine}\n` +
          `Slow Movers: ${slowLine}\n` +
          `Low-Stock Alerts (${lowStockItems.length}): ${lowLine}\n` +
          `Returns (${returns.length}): ${returnsSellable} sellable (restocked), ${returnsDamaged} damaged (quarantined in damaged stock)\n` +
          `Lost-in-Transit Parcels: ${lostLine}\n` +
          `Inventory (${products.length} SKUs): ${productLines || "None recorded"}\n` +
          `${contextLine}\n` +
          `Pending Approvals: ${pendingApprovals} | Briefs: ${briefCount}`;

        // Intent-tailored grounded fallback when GEMINI_API_KEY is not configured yet
        const wantsMerchandisingOrExceptions = /best.?sell|top.?sell|slow|return|damag|lost|parcel|low.?stock|reorder|problem|opportunit/i.test(message);
        const wantsCarouselOrContent = /carousel|craousel|post|reel|content|caption|campaign|calendar/i.test(message);
        const wantsBriefOrStrategy = /brief|strategy|startegy|context|gap|plan/i.test(message);
        const wantsSales = /sale|revenue|order|earning|figure|money|report|summary/i.test(message);
        const wantsInventory = /stock|inventory|sku|product|catalog/i.test(message);

        if (wantsMerchandisingOrExceptions) {
          groundedSummary =
            `Merchandising & Exceptions Report — ${bizName} (as of ${asOf}):\n` +
            `• Top Best Sellers: ${bestLine}\n` +
            `• Slow-Moving Items: ${slowLine}\n` +
            `• Low-Stock Alerts (${lowStockItems.length}): ${lowLine}\n` +
            `• Returns (${returns.length} total): ${returnsSellable} sellable (restocked to available) • ${returnsDamaged} damaged (quarantined in damaged stock, not sellable)\n` +
            `• Lost-in-Transit (${lostOrders.length}): ${lostLine}`;
        } else if (wantsCarouselOrContent) {
          const heroProd = bestSellers[0] ? products.find((p) => p.sku === bestSellers[0].sku) || products[0] : products[0];
          const prodTitle = heroProd ? `${heroProd.title} (${heroProd.sku}, ₹${heroProd.price_inr}, ${heroProd.stock_available} in stock)` : "No products added yet";
          groundedSummary =
            `Carousel Content Plan${sampleTag} for ${bizName} (${ownerName} • ${plan.displayName}, ${plan.postsPerMonth} posts/mo on ${plan.channels.join(", ")}):\n\n` +
            `Carousel 1 — Product Spotlight:\n` +
            `• Featured Product: ${prodTitle}\n` +
            `• Slide 1: Close-up original product photo + headline highlighting fabric & ₹${heroProd?.price_inr ?? "—"} value\n` +
            `• Slide 2–3: Styling / craft details + availability (${heroProd?.stock_available ?? 0} ready to ship)\n` +
            `• Slide 4: CTA to DM / WhatsApp to order\n\n` +
            `Carousel 2 — What ${bizName} Actually Sells (Catalogue Overview):\n` +
            `• Grounded strictly in stored catalogue (${products.length} SKU${products.length === 1 ? "" : "s"}): ${productLines || "Add more SKUs or submit brief to expand"}\n` +
            `• Focus: Everyday wearability, pricing transparency, and direct store ordering.\n\n` +
            `Carousel 3 — Why Buy From ${bizName} (Brand Story & Trust):\n` +
            `• ${ctxProfile?.business_summary ? `From Brief: "${ctxProfile.business_summary}"` : `Brief not submitted yet — submit Business Brief for ${bizName} so we can include brand story & USP without inventing details.`}\n\n` +
            `Note: Running in zero-key prototype mode. Add your free GEMINI_API_KEY in Stage 4 for full generative copywriting.`;
        } else if (wantsBriefOrStrategy) {
          groundedSummary =
            `Brief & Strategy Status${sampleTag} — ${bizName} (${ownerName} • ${plan.displayName}):\n` +
            `${contextLine}\n` +
            `• Active Channels on Plan: ${plan.channels.join(", ")} (${plan.postsPerMonth} posts & ${plan.reelsPerMonth} reels/mo)\n` +
            `• Top Sellers: ${bestLine}\n` +
            `• Low-Stock Watch: ${lowLine}\n` +
            `• Recommended Next Step: ${
              activeContext
                ? `Fill the ${ctxGaps.length} marked gap(s) (${ctxGaps.map((g) => g.label).join(", ") || "none"}) and kick off your ${plan.channels[0]} carousel drafts.`
                : `Submit the Business Brief for ${bizName} (Owner or Handler can fill it on Business Brief) so Context Generator extracts their brand voice and marks any gaps.`
            }`;
        } else if (wantsSales) {
          groundedSummary =
            `Sales Report${sampleTag} — ${bizName} (${ownerName} • as of ${asOf}):\n` +
            `• ${salesLine}\n` +
            `• Top Best Sellers: ${bestLine}\n` +
            `• Returns: ${returnsSellable} sellable, ${returnsDamaged} damaged • Lost-in-Transit: ${lostLine}\n` +
            `• Current Sellable Inventory: ${products.length} SKU(s) (${lowStockItems.length} low-stock)`;
        } else if (wantsInventory) {
          groundedSummary =
            `Live Inventory Snapshot${sampleTag} — ${bizName} (${ownerName} • as of ${asOf}):\n` +
            `• Total SKUs: ${products.length} (${lowStockItems.length} low-stock: ${lowLine})\n` +
            `• Slow-Moving Items: ${slowLine}\n` +
            `• Items: ${productLines || "No products recorded yet."}`;
        } else {
          groundedSummary =
            `Live Record${sampleTag} — ${ownerName}${ownerEmail ? ` (${ownerEmail})` : ""} • ${bizName} (as of ${asOf}):\n` +
            `• Plan: ${plan.displayName} (₹${plan.monthlyFeeInr.toLocaleString("en-IN")}/mo)\n` +
            `• ${salesLine}\n` +
            `• Best Sellers: ${bestLine}\n` +
            `• Low-Stock Alerts: ${lowLine} • Lost Parcels: ${lostOrders.length}\n` +
            `${contextLine}`;
        }
      } else {
        // Internal portfolio-wide exact query across all stored clients in MongoDB
        const [allClients, totalOrders, totalProducts, pendingApprovals, totalUsage] = await Promise.all([
          db.collection(COLLECTIONS.clients).find({}).toArray(),
          db.collection(COLLECTIONS.orders).countDocuments(),
          db.collection(COLLECTIONS.products).countDocuments(),
          db.collection(COLLECTIONS.approvals).countDocuments({ final_outcome: "pending" }),
          db.collection(COLLECTIONS.usageLedger).countDocuments()
        ]);
        dbDocsRead += allClients.length + 4;

        const clientList = allClients
          .map((c) => `${c.display_name} (${PLANS_CONFIG[(c.plan_tier as PlanTier) || "mid"]?.displayName || c.plan_tier})`)
          .join(", ");

        groundedSummary =
          `Live Portfolio Snapshot (as of ${asOf}):\n` +
          `• Stored Clients (${allClients.length}): ${clientList || "None yet"}\n` +
          `• Recorded Orders / Sales: ${totalOrders === 0 ? "0 orders recorded yet (Stage 3 loads 90-day sample sales)" : `${totalOrders} orders`}\n` +
          `• Stored Inventory SKUs: ${totalProducts} • Pending Approvals: ${pendingApprovals} • Logged AI Calls: ${totalUsage}\n` +
          `Tip: Mention any stored owner or business name (e.g. "Priya Nair", "Urban Threads", "Aarav Textiles") for their exact live record.`;
        systemContext = groundedSummary;
      }

      // PRD §11 Universal Orchestrator Routing (powered by live Gemini Intent Classifier + strict Hold-in-Chat rule!):
      // RULE: Creating or editing deliverables ALWAYS stages them IN CHAT first — NEVER auto-dispatches to Approvals!
      const existingStagedMsg = await db.collection(COLLECTIONS.agentMessages).findOne(
        {
          session_id: chatSessionId,
          staged_draft: { $ne: null },
          staged_draft_status: "staging"
        },
        { sort: { _id: -1 } }
      );
      const existingStagedDraft = (existingStagedMsg?.staged_draft as Record<string, unknown> | undefined) || null;
      const hasStagedInChat = Boolean(existingStagedDraft);
      const stagedIsWebsite =
        existingStagedDraft?.deliverable_type === "website" || existingStagedDraft?.deliverable_type === "website_update";

      // Fetch recent assistant message from DB if frontend didn't pass full history
      const lastAssistantPreview =
        [...chatHistory].reverse().find((h) => h.role === "assistant")?.content ||
        String(
          (
            await db
              .collection(COLLECTIONS.agentMessages)
              .findOne({ session_id: chatSessionId, role: "assistant" }, { sort: { _id: -1 } })
          )?.content || ""
        );

      type ClassifiedIntent =
        | "plan_content"
        | "generate_social"
        | "generate_website"
        | "generate_both"
        | "generate_logo"
        | "generate_brand_kit"
        | "refine_staged_draft"
        | "send_staged_to_approvals"
        | "general_chat";

      interface IntentDecision {
        intent: ClassifiedIntent;
        wants_carousels: boolean;
        wants_reels: boolean;
        days: string[];
      }

      const CAROUSEL_FUZZY = /\bc[a-z]{0,2}r[a-z]{0,2}[ou][a-z]{0,2}s[ae]l[s]?\b/i;

      // Primary: Ask Gemini Flash-Lite to classify the user's true intent (handles typos like "geinerate them",
      // "craousels", and natural sentences like "create these so that we can send them for approval"!)
      let llmIntent: IntentDecision | null = null;
      if (scopedClientId) {
        const recentCtxForRouter = [
          recentUserHistory ? `Recent user messages: ${recentUserHistory.slice(-400)}` : "",
          lastAssistantPreview ? `Last assistant reply (excerpt): ${lastAssistantPreview.slice(0, 700)}` : "",
          hasStagedInChat
            ? `Staged draft currently waiting in chat: ${String(existingStagedDraft?.format || existingStagedDraft?.deliverable_type)} — "${String(existingStagedDraft?.title || "")}"`
            : "Staged draft currently waiting in chat: NONE"
        ]
          .filter(Boolean)
          .join("\n");

        const routerCall = await governedInvoke(db, {
          clientId: scopedClientId,
          agentName: "orchestrator",
          subAgent: "intent_classifier",
          routeKey: "fast_check",
          dbDocsRead: 1,
          systemPrompt:
            `You are Bizora's strict Intent Router. Classify the user's latest message into ONE intent (be forgiving of spelling typos like "geinerate", "craousel", "weebsite", "buidl", "thrus").\n` +
            `Return ONLY raw JSON (no markdown fences):\n` +
            `{"intent":"plan_content"|"generate_social"|"generate_website"|"generate_both"|"generate_logo"|"generate_brand_kit"|"refine_staged_draft"|"send_staged_to_approvals"|"general_chat","wants_carousels":boolean,"wants_reels":boolean,"days":["mon","tue",...]}\n\n` +
            `STRICT RULES:\n` +
            `- "plan_content": user asks to plan, ideate, brainstorm, or map out topics/trends/schedule for multiple days or a week (without asking to build/generate the actual slides/drafts yet).\n` +
            `- "generate_logo": user asks to design, create, generate, or draw a LOGO / logo image / logo options (OR replies "yes" / "yess" / "go ahead" / "generate it" right after discussing a logo!).\n` +
            `- "generate_brand_kit": user asks to create/generate a Brand Kit, color palette, brand identity board, or brand guidelines (OR confirms right after discussing a brand kit!).\n` +
            `- "generate_social": user asks to generate, create, build, make, design, or draft carousels, posts, or reel scripts — INCLUDING short follow-ups like "generate them", "geinerate them", "make them", "go ahead", "create these so that we can send them for approval" after a content plan!\n` +
            `- "generate_website": user asks to build, design, create, or redesign a website / storefront / landing page (including follow-ups after discussing a website).\n` +
            `- "generate_both": user explicitly asks to build BOTH a website AND social content in the same turn.\n` +
            `- "refine_staged_draft": a staged draft IS waiting in chat AND user asks to edit/change/tweak its design, headline, caption, colors, pages, or tone.\n` +
            `- "send_staged_to_approvals": ONLY when a staged draft IS ALREADY waiting in chat AND user ONLY wants to send/submit/approve it now WITHOUT asking to create/generate/build/edit anything new! NEVER choose this if the user says "create/generate ... so that we can send for approval" or when Staged draft is NONE!\n` +
            `- "general_chat": questions about sales, stock, SKUs, strategy, pricing, or general help.`,
          prompt: `${recentCtxForRouter}\n\nLatest user message: "${message}"\nJSON:`,
          groundedFallbackText: "{}"
        });

        try {
          const jsonMatch = routerCall.result.text.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
            const validIntents: ClassifiedIntent[] = [
              "plan_content",
              "generate_social",
              "generate_website",
              "generate_both",
              "generate_logo",
              "generate_brand_kit",
              "refine_staged_draft",
              "send_staged_to_approvals",
              "general_chat"
            ];
            if (typeof parsed.intent === "string" && validIntents.includes(parsed.intent as ClassifiedIntent)) {
              llmIntent = {
                intent: parsed.intent as ClassifiedIntent,
                wants_carousels: Boolean(parsed.wants_carousels),
                wants_reels: Boolean(parsed.wants_reels),
                days: Array.isArray(parsed.days) ? parsed.days.map((d) => String(d).slice(0, 3).toLowerCase()) : []
              };
            }
          }
        } catch {
          llmIntent = null;
        }
      }

      // Deterministic safety rails + zero-key fallback
      const hasCreateOrBuildWord =
        /\b(build|buidl|create|crea?te|generate|ge?in?erate|design|make|draft|prepare|redesign|revamp)\b/i.test(message);
      const isConditionalApprovalPhrase =
        /\b(so\s+that|so\s+we\s+can|then\s+we(?:'ll|\s+will|\s+can)|before\s+sending|for\s+later|ready\s+for)\b/i.test(message);

      // Guardrail: If Gemini mistakenly classified a "create ... so that we can send for approval" message as
      // send_staged_to_approvals (or there is no staged draft yet!), invalidate that misclassification so it generates & holds in chat!
      if (
        llmIntent?.intent === "send_staged_to_approvals" &&
        (!hasStagedInChat || hasCreateOrBuildWord || isConditionalApprovalPhrase)
      ) {
        llmIntent = null;
      }

      const explicitlyWantsSendExistingOnly =
        hasStagedInChat &&
        !hasCreateOrBuildWord &&
        !isConditionalApprovalPhrase &&
        (llmIntent?.intent === "send_staged_to_approvals" ||
          /\b(send|submit|push|move|dispatch)\b.{0,30}\b(approval|approvals|queue|review)\b|\b(looks\s+good.*send|send\s+(it|them|all|this)\s+now)\b/i.test(
            message
          ));

      const hasActionVerb =
        hasCreateOrBuildWord ||
        /\b(write|making|launch|update|refresh|edit|plan|planning|schedule|publish|post|develop|setup|set\s+up|craft|run|change|tweak|modify|rewrite|replace)\b/i.test(
          message
        );
      const hasWebsiteNoun =
        /\b(web\s*site|weebsite|storefront|store\s*front|landing\s*page|web\s*page|online\s*store|site)\b/i.test(message);
      const hasSocialNoun =
        CAROUSEL_FUZZY.test(message) ||
        /\b(instagram|insta|facebook|whatsapp|youtube|linkedin|pinterest|reel|reels|story|stories|social\s*post|post|caption|creative|slide|slides|headline)\b/i.test(
          message
        );
      const isFollowUpTrigger =
        /\b(approve\s+your\s+direction|move\s+ahead|go\s+ahead|yes\s+proceed|do\s+it|do\s+them|make\s+them|build\s+them|create\s+them|design\s+them|ge?in?erate\s+(it|them|all|these|those|both|now)|prepare\s+(it|them|all)|draft\s+(it|them|all)|start\s+(generating|building|creating|making))\b/i.test(
          message
        );

      const isPureQuestion =
        llmIntent
          ? llmIntent.intent === "general_chat"
          : /^\s*(what|how\s+many|show|list|tell\s+me|check|status|report|who|why|when)\b/i.test(message) &&
            !hasActionVerb &&
            !isFollowUpTrigger;

      // Multi-Day / Trend Planning detection
      const weekdayMatches =
        message.match(/\b(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|thrus(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/gi) || [];
      const uniqueDaysCount = new Set(weekdayMatches.map((d) => d.slice(0, 3).toLowerCase())).size;
      const asksForMultipleCount =
        /\b([2-9]|two|three|four|five|six|seven|weekly|week'?s|monthly|multiple|calendar|schedule\s+for\s+the\s+week)\b/i.test(message);
      const asksForTrendPlan =
        llmIntent
          ? llmIntent.intent === "plan_content"
          : /\b(plan|planning|strategy|ideas|suggest|brainstorm)\b/i.test(message) &&
            (/\b(trend|trends|analys|analyz|topic|topics|calendar|days|week)\b/i.test(message) ||
              uniqueDaysCount >= 2 ||
              asksForMultipleCount) &&
            !explicitlyWantsSendExistingOnly &&
            !/\b(ge?in?erate\s+images?|create\s+slides?\s+now|build\s+slides?\s+now)\b/i.test(message);

      if (asksForTrendPlan && (hasSocialNoun || llmIntent?.intent === "plan_content") && scopedClientId) {
        const bizNamePlan = matchedClientDoc ? String(matchedClientDoc.display_name) : scopedClientId;
        const storedTrends = await db
          .collection(COLLECTIONS.trends)
          .find({ client_id: scopedClientId })
          .sort({ created_at: -1 })
          .limit(6)
          .toArray();
        const trendLines = storedTrends.length
          ? storedTrends.map((t) => `- ${String(t.topic)}: ${String(t.notes || "")}`).join("\n")
          : "No custom handler trends logged yet — use real seasonal calendar moments around today's date.";

        const nowDt = new Date();
        const todayFull = nowDt.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
        const upcomingDays: string[] = [];
        for (let i = 0; i < 7; i++) {
          const d = new Date(nowDt.getTime() + i * 24 * 60 * 60 * 1000);
          upcomingDays.push(d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short", year: "numeric" }));
        }

        const speakerRulePlan = isInternal
          ? `You are speaking to ${user.name} (${user.role === "founder" ? "Bizora Founder" : "Internal Account Handler"}). NEVER greet them by the client's name.`
          : `You are speaking to ${user.name}.`;

        const planOut = await governedInvoke(db, {
          clientId: scopedClientId,
          agentName: "content_planner",
          subAgent: "multi_day_trend_planner",
          routeKey: "reasoning",
          dbDocsRead: dbDocsRead + storedTrends.length,
          systemPrompt:
            `${speakerRulePlan}\n` +
            `You are Bizora's Senior Social Media Strategist & Trend Analyst.\n` +
            `Today is ${todayFull}. Upcoming 7 calendar dates:\n${upcomingDays.join(" | ")}\n\n` +
            `Client Context:\n${systemContext}\n\n` +
            `Stored Trends:\n${trendLines}\n\n` +
            `STRICT INSTRUCTIONS:\n` +
            `1. Plan EVERY SINGLE DAY / NUMBER OF CAROUSELS the user asked for (e.g. if they asked for Wed, Thu, and Fri, produce THREE distinct carousel plans — one for Wednesday, one for Thursday, one for Friday!).\n` +
            `2. Tie each day to a real calendar/seasonal trend around those exact dates (e.g., Wed 30 Dec = Year-End / Pre-NYE, Thu 31 Dec = New Year's Eve, Fri 1 Jan 2027 = New Year 2027 Fresh Start) + the client's real products/industry.\n` +
            `3. For EACH carousel give: Exact Day & Date, Trend & Topic Angle, 4-Slide Breakdown (Slide 1 Hook → Slide 2 → Slide 3 → Slide 4 CTA), Best Posting Time (IST), and Target Hashtags.\n` +
            `4. NEVER invent unrecorded prices or SKUs. If the client has 0 SKUs or missing brief details, note it briefly at the bottom.\n` +
            `5. End by asking: "Which day would you like me to design first (e.g. 'design Wednesday's carousel'), or want any tweaks to the topics?"`,
          prompt: `User request: ${message}`,
          groundedFallbackText:
            `### 3-Day Carousel Plan for ${bizNamePlan}\n\n` +
            `1. **Wednesday (30 Dec 2026) — Year-End Favorites & Craft Spotlight:** 4-slide recap of top pieces & customer favorites.\n` +
            `2. **Thursday (31 Dec 2026) — New Year's Eve Celebration Edit:** 4-slide festive styling & celebration guide.\n` +
            `3. **Friday (1 Jan 2027) — Hello 2027 Fresh Start:** 4-slide New Year wishes, brand promise & what's coming next.\n\n` +
            `Tell me which day to generate full FLUX.1 carousel slides for first, or share any topic edits!`
        });

        const msgRepo = TenantRepository.forClient(db, scopedClientId);
        await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: "content_planner",
          role: "user",
          content: message,
          expires_at: null
        });
        await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: "content_planner",
          role: "assistant",
          content: planOut.result.text,
          expires_at: null
        });

        return {
          ok: true,
          meta: { is_sample_data: responseIsSampleData },
          session_id: chatSessionId,
          client_id: scopedClientId,
          matchedEntity: bizNamePlan,
          reply: planOut.result.text,
          executionMode: planOut.result.executionMode
        };
      }

      // CASE A: User explicitly says "send it for approval" for a draft ALREADY staged in this chat (and is NOT creating anything new!)
      const isSendingExistingStagedOnly = explicitlyWantsSendExistingOnly && Boolean(existingStagedDraft);

      if (isSendingExistingStagedOnly && existingStagedDraft && existingStagedMsg) {
        const sdBatch: Array<Record<string, unknown>> =
          Array.isArray(existingStagedMsg.staged_drafts) && existingStagedMsg.staged_drafts.length > 0
            ? (existingStagedMsg.staged_drafts as Array<Record<string, unknown>>)
            : [existingStagedDraft];
        const createdAprIds: string[] = [];
        let lastTargetCid = String(existingStagedDraft.client_id || scopedClientId || "cli_aarav_textiles");

        for (const sd of sdBatch) {
          const targetCid = String(sd.client_id || scopedClientId || "cli_aarav_textiles");
          lastTargetCid = targetCid;
          const created = await createDraftAndApproval(db, {
            clientId: targetCid,
            deliverableType: (String(sd.deliverable_type || "social_post") as DeliverableType),
            platform: String(sd.platform || "Instagram"),
            format: String(sd.format || "Instagram Post"),
            title: String(sd.title || "Draft Deliverable"),
            caption: String(sd.content || sd.caption || ""),
            mediaUrl: typeof sd.media_url === "string" ? sd.media_url : undefined,
            mediaUrls: Array.isArray(sd.media_urls) ? (sd.media_urls as string[]) : undefined,
            carouselSlides: Array.isArray(sd.carousel_slides) ? (sd.carousel_slides as CarouselSlide[]) : null,
            websiteBlueprint: (sd.website_blueprint as Record<string, unknown> | null) || null,
            brandPayload: (sd.brand_payload as Record<string, unknown> | null) || null,
            scheduledFor: typeof sd.scheduled_for === "string" ? sd.scheduled_for : undefined,
            roundNo: typeof sd.round_no === "number" ? sd.round_no : undefined,
            createdBy: `chat:${user.sub}`
          });
          createdAprIds.push(String(created.approval._id));
        }

        const aprId = createdAprIds.length > 1 ? `${createdAprIds.length} items (${createdAprIds[0]}…)` : createdAprIds[0];
        await db.collection(COLLECTIONS.agentMessages).updateOne(
          { _id: existingStagedMsg._id },
          { $set: { staged_draft_status: "dispatched", staged_approval_id: aprId } }
        );

        const confirmReply =
          createdAprIds.length > 1
            ? `✓ Sent all **${createdAprIds.length} finalized deliverables** to the Approvals queue (${createdAprIds.map((id) => `\`${id}\``).join(", ")}).\n\nOpen **Internal Approvals** (or **Client Approvals**) to review, edit, or approve them.`
            : `✓ Sent **"${String(existingStagedDraft.title || "your draft")}"** to the Approvals queue (Approval ID: \`${aprId}\`).\n\nOpen **Internal Approvals** (or **Client Approvals**) to review, edit, or approve it.`;

        const msgRepo = TenantRepository.forClient(db, lastTargetCid);
        await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: "orchestrator",
          role: "user",
          content: message,
          expires_at: null
        });
        await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: "orchestrator",
          role: "assistant",
          content: confirmReply,
          expires_at: null
        });

        return {
          ok: true,
          meta: { is_sample_data: responseIsSampleData },
          session_id: chatSessionId,
          client_id: lastTargetCid,
          matchedEntity: matchedClientDoc ? String(matchedClientDoc.display_name) : lastTargetCid,
          reply: confirmReply,
          approvalId: aprId,
          dispatchedMessageId: String(existingStagedMsg._id)
        };
      }

      // CASE B: User wants to tweak/edit the currently staged draft in this chat (stays in chat, ZERO new approvals!)
      const wantsRefineStagedDraft =
        Boolean(existingStagedDraft) &&
        !isPureQuestion &&
        !explicitlyWantsSendExistingOnly &&
        (llmIntent?.intent === "refine_staged_draft" ||
          (!llmIntent &&
            /\b(change|edit|tweak|modify|update|make|replace|rewrite|shorter|longer|add|remove|slide\s*\d|headline|caption|tone|text|instead|different|festive|colors?|background)\b/i.test(
              message
            )));

      const historyMentionsWebsite =
        /\b(website|web\s*site|storefront|landing\s*page)\b/i.test(recentUserHistory);
      const historyMentionsSocial =
        CAROUSEL_FUZZY.test(recentAllHistory) ||
        /\b(instagram|facebook|whatsapp|youtube|linkedin|pinterest|reel|post|caption)\b/i.test(recentAllHistory);

      const stagedIsBrand =
        existingStagedDraft?.deliverable_type === "logo" || existingStagedDraft?.deliverable_type === "brand_kit";
      const stagedIsSocial = Boolean(existingStagedDraft) && !stagedIsWebsite && !stagedIsBrand;

      const hasLogoNoun = /\b(logo|logos|monogram|emblem|brand\s*mark)\b/i.test(message);
      const hasBrandKitNoun = /\b(brand\s*kit|brand\s*board|brand\s*identity|brand\s*guideline|color\s*palette)\b/i.test(message);
      const isSimpleYesConfirm = /^\s*(yes+|yep|yeah|ok+|okay|sure|go\s+ahead|do\s+it|generate\s+it)\s*[!.]*$/i.test(message);
      const historyMentionsLogo = /\b(logo|logos|monogram|emblem)\b/i.test(recentAllHistory);
      const historyMentionsBrandKit = /\b(brand\s*kit|brand\s*board|brand\s*identity)\b/i.test(recentAllHistory);

      const wantsLogoAction =
        Boolean(scopedClientId) &&
        !isPureQuestion &&
        (llmIntent?.intent === "generate_logo" ||
          (wantsRefineStagedDraft && existingStagedDraft?.deliverable_type === "logo") ||
          (hasActionVerb && hasLogoNoun) ||
          ((isFollowUpTrigger || isSimpleYesConfirm) && historyMentionsLogo && !hasSocialNoun && !hasWebsiteNoun));

      const wantsBrandKitAction =
        Boolean(scopedClientId) &&
        !isPureQuestion &&
        !wantsLogoAction &&
        (llmIntent?.intent === "generate_brand_kit" ||
          (wantsRefineStagedDraft && existingStagedDraft?.deliverable_type === "brand_kit") ||
          (hasActionVerb && hasBrandKitNoun) ||
          ((isFollowUpTrigger || isSimpleYesConfirm) && historyMentionsBrandKit && !hasSocialNoun && !hasWebsiteNoun));

      // Handle Stage 7.1 Brand / Logo VTracer SVG generation right inside AI Assistant chat (held in chat first!)
      if ((wantsLogoAction || wantsBrandKitAction) && scopedClientId) {
        const brandMode = wantsLogoAction ? "logo" : "brand_kit";
        const brandRes = await runBrandAgentChain(db, {
          clientId: scopedClientId,
          mode: brandMode,
          direction: isSimpleYesConfirm ? recentUserHistory.slice(-260) : message,
          actorUserId: user.sub,
          actorRole: user.role,
          autoDispatch: false
        });

        if (!brandRes.ok) {
          return {
            ok: true,
            meta: { is_sample_data: responseIsSampleData },
            session_id: chatSessionId,
            client_id: scopedClientId,
            matchedEntity: matchedClientDoc ? String(matchedClientDoc.display_name) : scopedClientId,
            reply: brandRes.error,
            executionMode: "prototype_stub"
          };
        }

        const bizNameBrand = matchedClientDoc ? String(matchedClientDoc.display_name) : scopedClientId;
        const stagedBrandDraft: Record<string, unknown> =
          brandRes.mode === "logo"
            ? {
                client_id: scopedClientId,
                deliverable_type: "logo",
                platform: "Brand Identity",
                format: "Logo (3 Vector SVG Options)",
                title: brandRes.title,
                content: brandRes.summary,
                media_url: brandRes.options[0]?.svg_url || null,
                media_urls: brandRes.options.map((o) => o.svg_url),
                round_no: brandRes.round_no,
                brand_payload: brandRes.brand_payload
              }
            : {
                client_id: scopedClientId,
                deliverable_type: "brand_kit",
                platform: "Brand Identity",
                format: "Brand Kit (Palette, Fonts & Voice)",
                title: brandRes.title,
                content: brandRes.summary,
                media_url: brandRes.brand_kit.board_svg_url,
                media_urls: [brandRes.brand_kit.board_svg_url],
                round_no: brandRes.round_no,
                brand_payload: brandRes.brand_payload
              };

        const replyText =
          brandRes.mode === "logo"
            ? `I've generated **3 scalable Vector SVG logo concepts** for **${bizNameBrand}** (Round ${brandRes.round_no}/${brandRes.max_rounds} • VTracer SVG Engine — held in chat first):\n\n` +
              brandRes.options.map((o) => `- **Option ${o.option_no} — ${o.concept_name} (${o.style_label}):** ${o.rationale}`).join("\n") +
              `\n\n**Next Step:** Inspect and download any vector SVG right below — ask for any color/style tweaks here, or click **Send to Approvals** when ready!`
            : `I've created a complete **Brand Identity Kit & Style Board** for **${bizNameBrand}** (Round ${brandRes.round_no}/${brandRes.max_rounds} — held in chat first):\n\n` +
              `- **Tagline:** "${brandRes.brand_kit.tagline}"\n` +
              `- **Color Palette:** ${brandRes.brand_kit.swatches.map((s) => `${s.name} (${s.hex})`).join(" • ")}\n` +
              `- **Typography:** ${brandRes.brand_kit.typography.heading_font} + ${brandRes.brand_kit.typography.body_font}\n\n` +
              `**Next Step:** Review the Brand Board below, ask for tweaks here, or click **Send to Approvals** when ready!`;

        await db.collection(COLLECTIONS.agentMessages).updateMany(
          { session_id: chatSessionId, staged_draft_status: "staging" },
          { $set: { staged_draft_status: "superseded" }, $unset: { staged_draft: "", staged_drafts: "" } }
        );

        const msgRepo = TenantRepository.forClient(db, scopedClientId);
        await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: brandMode === "logo" ? "logo_and_identity" : "brand_kit",
          role: "user",
          content: message,
          expires_at: null
        });
        const insertedAsst = await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: brandMode === "logo" ? "logo_and_identity" : "brand_kit",
          role: "assistant",
          content: replyText,
          staged_draft: stagedBrandDraft,
          staged_drafts: [stagedBrandDraft],
          staged_draft_status: "staging",
          staged_approval_id: null,
          expires_at: null
        });

        return {
          ok: true,
          meta: { is_sample_data: responseIsSampleData },
          session_id: chatSessionId,
          message_id: String(insertedAsst.insertedId),
          client_id: scopedClientId,
          matchedEntity: bizNameBrand,
          reply: replyText,
          stagedDraft: stagedBrandDraft,
          stagedDrafts: [stagedBrandDraft],
          stagedDraftStatus: "staging",
          executionMode: brandRes.execution_mode,
          approvalId: null
        };
      }

      const wantsWebsiteAction =
        Boolean(scopedClientId) &&
        !isPureQuestion &&
        (llmIntent
          ? llmIntent.intent === "generate_website" ||
            llmIntent.intent === "generate_both" ||
            (llmIntent.intent === "refine_staged_draft" && stagedIsWebsite)
          : (hasActionVerb && hasWebsiteNoun) ||
            (wantsRefineStagedDraft && stagedIsWebsite && !hasSocialNoun) ||
            (isFollowUpTrigger && historyMentionsWebsite && !hasSocialNoun));

      const wantsSocialPostAction =
        Boolean(scopedClientId) &&
        !isPureQuestion &&
        (llmIntent
          ? llmIntent.intent === "generate_social" ||
            llmIntent.intent === "generate_both" ||
            (llmIntent.intent === "refine_staged_draft" && stagedIsSocial)
          : (hasActionVerb && hasSocialNoun) ||
            (wantsRefineStagedDraft && stagedIsSocial && !hasWebsiteNoun) ||
            (isFollowUpTrigger && (hasSocialNoun || historyMentionsSocial)));

      // Blend topic context when refining a staged draft or confirming a direction — never bleed unrelated clients!
      const clientFirstWord = matchedClientDoc
        ? String(matchedClientDoc.display_name || "").toLowerCase().trim().split(/\s+/)[0] || ""
        : "";
      const mentionsClientExplicitly = Boolean(clientFirstWord && lowerMsg.includes(clientFirstWord));
      const effectiveTopic =
        wantsRefineStagedDraft && existingStagedDraft
          ? String(existingStagedDraft.title || message)
          : (isFollowUpTrigger || llmIntent?.intent === "generate_social") && !mentionsClientExplicitly
            ? `${recentUserHistory ? recentUserHistory.slice(-260) + " — " : ""}${message}`.trim()
            : message;
      const revisionNotes =
        wantsRefineStagedDraft && existingStagedDraft
          ? `Apply this requested change to the previous draft: ${message}`
          : undefined;

      if ((wantsWebsiteAction || wantsSocialPostAction) && scopedClientId) {
        try {
          const sections: string[] = [];
          let anyLiveGemini = false;
          let webApprovalId: unknown = null;
          let socialApprovalId: unknown = null;
          let latestStagedDraft: Record<string, unknown> | null = null;
          const stagedDraftsList: Array<Record<string, unknown>> = [];
          // STRICT HOLD-IN-CHAT RULE: Creating or editing deliverables NEVER auto-dispatches to Approvals!
          // User reviews them in chat first, then clicks "Send to Approvals" or explicitly says "send to approvals".
          const shouldAutoDispatchNow = false;
          const bizNameFallback = matchedClientDoc ? String(matchedClientDoc.display_name) : scopedClientId;

          if (wantsWebsiteAction) {
            const isUpdate =
              /\b(update|edit|change|refresh|add\s+banner)\b/i.test(message) &&
              !/\b(build|create|making|new\s+website|full\s+website)\b/i.test(message);
            const webRes = await runWebsiteAgentChain(db, {
              clientId: scopedClientId,
              mode: isUpdate ? "website_update" : "full_website",
              requestNotes: revisionNotes ? `${effectiveTopic}. ${revisionNotes}` : effectiveTopic,
              actorUserId: user.sub,
              actorRole: user.role,
              autoDispatch: shouldAutoDispatchNow
            });

            if (!webRes.ok) {
              sections.push(`Website Agents: ${webRes.error}`);
            } else {
              if (webRes.execution_mode === "gemini_live") anyLiveGemini = true;
              webApprovalId = webRes.approval?._id || null;
              const bp = webRes.blueprint;
              const pagesSummary = bp.pages
                .map((p, idx) => `${idx + 1}. ${p.title} (/${p.slug}) — "${p.headline}"`)
                .join("\n");

              if (!shouldAutoDispatchNow) {
                latestStagedDraft = {
                  client_id: scopedClientId,
                  deliverable_type: webRes.mode === "full_website" ? "website" : "website_update",
                  platform: "Website",
                  format: webRes.mode === "full_website" ? `${bp.pages.length}-Page Website` : "Website Update",
                  title: webRes.title,
                  content: webRes.summary_caption,
                  media_url: bp.hero_image_url || null,
                  round_no: webRes.round_no,
                  website_blueprint: bp
                };
              }

              const gateText = shouldAutoDispatchNow
                ? webRes.mode === "full_website"
                  ? `Sent to Founder Website Review Gate (Round ${webRes.round_no}/${webRes.max_rounds}) — Approval ID: ${String(webApprovalId || "")}.`
                  : `Sent to Handler & Client Owner together — Approval ID: ${String(webApprovalId || "")}.`
                : `Staged in Chat (NOT sent to Approvals yet). Click **Open Live Website Preview ↗** below to browse all ${bp.pages.length} interactive pages, ask for tweaks right here, or click **Send to Approvals** when ready.`;

              const briefMissingNote =
                bp.catalogue.length === 0
                  ? `\n• **Note:** ${bizNameFallback} currently has **0 products** logged in MongoDB, so I built the full layout with grounded editorial sections. Tell me what ${bizNameFallback} sells (or add SKUs in Shop Billing & Stock) and I'll tailor every page, collection, and image immediately!`
                  : "";

              sections.push(
                `${wantsSocialPostAction ? "1) " : ""}Website Built — "${webRes.title}" (${bp.plan_website_scope}):\n` +
                  `• Tagline: "${bp.tagline}"\n` +
                  `• Interactive Pages (${bp.pages.length}):\n${pagesSummary}\n` +
                  `• Live MongoDB Catalogue: ${bp.catalogue.length} exact product(s) synced (original photos preserved).` +
                  `${briefMissingNote}\n` +
                  `• Status: ${gateText}`
              );
            }
          }

          if (wantsSocialPostAction) {
            const combinedForPlatform = `${message} ${existingStagedDraft?.platform || ""} ${existingStagedDraft?.format || ""} ${recentUserHistory}`;
            const platformMatch = combinedForPlatform.match(/\b(instagram|facebook|whatsapp|youtube|linkedin|pinterest)\b/i);
            const platform: SocialChannel = normalizeSocialChannel(platformMatch?.[1] || "instagram") || "instagram";

            // Extract ALL planned Carousels & Reels from the previous assistant message (handles ANY Markdown format:
            // headings, bullets, tables, multi-line "Format: Reel / Carousel" blocks, or date headers!)
            let lastAssistantMsg = lastAssistantPreview;
            const wantsReelsInMsg = /\breels?\b|\bscripts?\b/i.test(message) || Boolean(llmIntent?.wants_reels);
            const wantsCarouselsInMsg =
              CAROUSEL_FUZZY.test(message) || /\bslides?\b/i.test(message) || Boolean(llmIntent?.wants_carousels);
            const regexDayTokens = (
              message.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|thrus|fri|sat|sun)\b/gi) || []
            ).map((d) => d.slice(0, 3).toLowerCase());
            const requestedDayTokens = Array.from(new Set([...regexDayTokens, ...(llmIntent?.days || [])])).filter(Boolean);

            interface PlannedSocialTask {
              label: string;
              kind: "carousel" | "reel" | "post";
              topic: string;
              notes: string;
              sku?: string;
            }

            let extractedTasks: PlannedSocialTask[] = [];
            if (lastAssistantMsg && !wantsRefineStagedDraft) {
              // 1. Block-aware parser: splits on any Day/Item header and inspects BOTH header + next 5 lines for Carousel vs Reel!
              const rawLines = lastAssistantMsg.split(/\r?\n/);
              const dayHeaderRe = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Day\s*\d+|Carousel\s*\d+|Reel\s*\d+)\b(.*)$/i;

              for (let i = 0; i < rawLines.length; i++) {
                const cleanLine = rawLines[i].replace(/\*+/g, "").replace(/^[#*\-•\d.)\s]+/, "").trim();
                const m = cleanLine.match(dayHeaderRe);
                if (!m) continue;
                const dayWord = m[1].trim();
                const restOfHead = m[2].replace(/^[\s,:—–\-()0-9A-Za-z]+?(?=[:—–-])/, (s) => s).trim();

                const detailParts: string[] = [];
                for (let j = i + 1; j < Math.min(rawLines.length, i + 7); j++) {
                  const sub = rawLines[j].replace(/\*+/g, "").replace(/^[#*\-•\s]+/, "").trim();
                  if (!sub) continue;
                  if (dayHeaderRe.test(sub)) break;
                  detailParts.push(sub);
                }
                const combinedBlock = `${cleanLine} ${detailParts.join(" | ")}`;
                const isItemCarousel = CAROUSEL_FUZZY.test(combinedBlock) || /\bslides?\b/i.test(combinedBlock);
                const isItemReel = !isItemCarousel && /\breels?\b|\bvideo\b|\bscript\b/i.test(combinedBlock);
                if (!isItemCarousel && !isItemReel && !/\bpost\b/i.test(combinedBlock)) continue;

                const skuMatch = combinedBlock.match(/\b([A-Z]{2,4}-[A-Z]{2,5}-\d{2,4})\b/);
                // Extract meaningful topic from header after ':' or '—' or from Topic/Focus line
                const afterSep = cleanLine.match(/[:—–-]\s*(.+)$/)?.[1] || "";
                const topicLine = detailParts.find((p) => /^(topic|focus|theme|title)\s*:/i.test(p))?.replace(/^[^:]+:\s*/i, "") || "";
                const cleanTitle = (afterSep || topicLine || restOfHead || dayWord)
                  .replace(/\((?:reel|carousel|post|static)[^)]*\)/gi, "")
                  .replace(/^[\s,:—–-]+/, "")
                  .trim()
                  .slice(0, 90);

                extractedTasks.push({
                  label: `${dayWord} (${isItemCarousel ? "Carousel" : isItemReel ? "Reel Script" : "Post"})`,
                  kind: isItemCarousel ? "carousel" : isItemReel ? "reel" : "post",
                  topic: cleanTitle && cleanTitle.toLowerCase() !== dayWord.toLowerCase() ? `${dayWord} — ${cleanTitle}` : `${dayWord} — ${bizNameFallback} Spotlight`,
                  notes: detailParts.join(" | ").slice(0, 500),
                  sku: skuMatch?.[1]
                });
              }

              // 2. If user asked for multiple items (or both carousels + reels) and regex extracted < 2, use fast Gemini JSON extractor!
              if (extractedTasks.length < 2 && lastAssistantMsg.length > 180) {
                const extCall = await governedInvoke(db, {
                  clientId: scopedClientId,
                  agentName: "content_planner",
                  subAgent: "plan_extractor",
                  routeKey: "fast_check",
                  dbDocsRead: 1,
                  systemPrompt:
                    `Extract every planned social media item from the content plan below as raw JSON array (no markdown fences): ` +
                    `[{"label":"Monday (Reel Script)","kind":"reel"|"carousel"|"post","topic":"exact topic title","notes":"brief focus/hook","sku":"optional SKU or empty"}]`,
                  prompt: `Content Plan:\n${lastAssistantMsg.slice(0, 3500)}\n\nUser instruction: ${message}\nReturn JSON array:`,
                  groundedFallbackText: "[]"
                });
                try {
                  const arrMatch = extCall.result.text.match(/\[[\s\S]*\]/);
                  if (arrMatch) {
                    const parsedArr = JSON.parse(arrMatch[0]) as Array<Record<string, unknown>>;
                    if (Array.isArray(parsedArr) && parsedArr.length > 0) {
                      extractedTasks = parsedArr
                        .filter((x) => x && typeof x.topic === "string" && x.topic.trim())
                        .map((x) => {
                          const k = String(x.kind || "").toLowerCase();
                          const kind: "carousel" | "reel" | "post" = k.includes("carousel") ? "carousel" : k.includes("reel") ? "reel" : "post";
                          return {
                            label: String(x.label || (kind === "carousel" ? "Carousel" : kind === "reel" ? "Reel Script" : "Post")).slice(0, 40),
                            kind,
                            topic: String(x.topic).trim().slice(0, 120),
                            notes: String(x.notes || "").slice(0, 500),
                            sku: typeof x.sku === "string" && x.sku.trim() ? x.sku.trim() : undefined
                          };
                        });
                    }
                  }
                } catch {
                  // keep regex extractedTasks
                }
              }
            }

            // Filter extracted plan items by what the user specifically asked for
            let tasksToRun: PlannedSocialTask[] = extractedTasks.filter((t) => {
              if (requestedDayTokens.length > 0) {
                const dayMatch = requestedDayTokens.some((d) => t.label.toLowerCase().startsWith(d) || t.topic.toLowerCase().includes(d));
                if (!dayMatch) return false;
              }
              if (wantsCarouselsInMsg && !wantsReelsInMsg) return t.kind === "carousel";
              if (wantsReelsInMsg && !wantsCarouselsInMsg) return t.kind === "reel";
              if (wantsCarouselsInMsg && wantsReelsInMsg) return t.kind === "carousel" || t.kind === "reel";
              return true;
            });

            // Cap batch cleanly (up to 2 visual carousels + up to 3 reel scripts) so latency stays fast (<15s) & balanced!
            if (tasksToRun.length > 0) {
              let carousels = tasksToRun.filter((t) => t.kind === "carousel");
              const reels = tasksToRun.filter((t) => t.kind === "reel");
              const posts = extractedTasks.filter((t) => t.kind === "post");

              // If user explicitly asked for carousels too, promote planned non-reel Post items into Carousels!
              if (wantsCarouselsInMsg && carousels.length === 0) {
                if (posts.length > 0) {
                  carousels = posts.slice(0, 2).map((p) => ({
                    ...p,
                    kind: "carousel" as const,
                    label: p.label.replace(/\(Post\)/i, "(Carousel)")
                  }));
                } else {
                  carousels = [
                    {
                      label: "Featured Carousel",
                      kind: "carousel" as const,
                      topic: `${bizNameFallback} Signature Collection Spotlight`,
                      notes: "4-slide visual showcase aligned with this week's content plan"
                    }
                  ];
                }
              }

              tasksToRun = [...carousels.slice(0, 3), ...reels.slice(0, 3)];
              if (tasksToRun.length === 0) {
                tasksToRun = posts.slice(0, 3);
              }
            } else if (wantsCarouselsInMsg && wantsReelsInMsg) {
              // Even without a prior plan, if user asks for BOTH a carousel and a reel script, build BOTH!
              tasksToRun = [
                {
                  label: "Instagram Carousel",
                  kind: "carousel",
                  topic: `${bizNameFallback} Signature Collection Spotlight`,
                  notes: effectiveTopic
                },
                {
                  label: "Instagram Reel Script",
                  kind: "reel",
                  topic: `${bizNameFallback} Behind-the-Craft Styling Reel`,
                  notes: effectiveTopic
                }
              ];
            } else {
              const isCarousel =
                wantsCarouselsInMsg ||
                Boolean(existingStagedDraft && Array.isArray(existingStagedDraft.carousel_slides));
              const isReel = !isCarousel && wantsReelsInMsg;
              tasksToRun = [
                {
                  label: isCarousel ? "Carousel" : isReel ? "Reel Script" : "Post",
                  kind: isCarousel ? "carousel" : isReel ? "reel" : "post",
                  topic: effectiveTopic,
                  notes: revisionNotes || ""
                }
              ];
            }

            // Execute all planned tasks in parallel!
            const taskResults = await Promise.all(
              tasksToRun.map(async (task) => {
                const fmt =
                  task.kind === "carousel"
                    ? `${channelDisplayName(platform)} Carousel`
                    : task.kind === "reel"
                      ? `${channelDisplayName(platform)} Reel Script`
                      : undefined;
                const enq = await enqueueSocialJob(db, {
                  clientId: scopedClientId,
                  origin: user.role === "founder" ? "founder" : user.role === "handler" ? "handler" : "client",
                  requestedBy: user.sub,
                  platform,
                  format: fmt,
                  topic: task.topic,
                  sku: task.sku,
                  notes: task.notes || revisionNotes,
                  autoDispatch: shouldAutoDispatchNow
                });
                if (!enq.ok) return { ok: false as const, task, error: enq.error };
                const socRes = await processNextQueuedSocialJob(db, {
                  clientId: scopedClientId,
                  jobId: String(enq.job._id)
                });
                if (!socRes.ok || !("draft" in socRes)) {
                  return { ok: false as const, task, error: !socRes.ok ? socRes.error : "Social job queued." };
                }
                return { ok: true as const, task, socRes };
              })
            );

            for (const itemRes of taskResults) {
              if (!itemRes.ok) {
                sections.push(`${itemRes.task.label}: ${itemRes.error}`);
                continue;
              }
              const { task, socRes } = itemRes;
              if (socRes.executionMode === "gemini_live") anyLiveGemini = true;
              const itemAprId = (socRes.approval as Record<string, unknown> | null)?._id || null;
              if (itemAprId) socialApprovalId = itemAprId;
              const draftObj = (socRes.draft as Record<string, unknown> | null) || {};
              const captionText = String(draftObj.content || "");
              const slidesArr = Array.isArray(draftObj.carousel_slides)
                ? (draftObj.carousel_slides as Array<{ slide_no: number; headline: string; body: string; image_url: string }>)
                : [];

              if (!shouldAutoDispatchNow) {
                const stagedObj: Record<string, unknown> = {
                  client_id: scopedClientId,
                  deliverable_type: "social_post",
                  platform: String(draftObj.platform || channelDisplayName(platform)),
                  format: String(
                    draftObj.format ||
                      (task.kind === "carousel"
                        ? `${channelDisplayName(platform)} Carousel (4 Slides)`
                        : task.kind === "reel"
                          ? `${channelDisplayName(platform)} Reel Script`
                          : `${channelDisplayName(platform)} Post`)
                  ),
                  tab_label: task.label,
                  title: String(draftObj.title || task.topic),
                  content: captionText,
                  media_url: String(draftObj.media_url || (Array.isArray(draftObj.media_urls) ? draftObj.media_urls[0] : "") || ""),
                  media_urls: Array.isArray(draftObj.media_urls) ? draftObj.media_urls : draftObj.media_url ? [draftObj.media_url] : [],
                  carousel_slides: slidesArr.length > 0 ? slidesArr : null,
                  scheduled_for: draftObj.scheduled_for || null
                };
                stagedDraftsList.push(stagedObj);
                if (!latestStagedDraft) latestStagedDraft = stagedObj;
              }

              const headerStatus = shouldAutoDispatchNow
                ? `Sent to Approvals — Approval ID: ${String(itemAprId || "")}`
                : `Draft in Chat`;
              const slidesMarkdown =
                slidesArr.length > 1
                  ? `\n\n**${slidesArr.length} Designed Carousel Slides (Text Overlaid on FLUX.1 Visuals):**\n` +
                    slidesArr.map((s) => `- **Slide ${s.slide_no} — ${s.headline}:** ${s.body}`).join("\n") +
                    "\n\n**Ready-to-Post Caption & Hashtags:**\n"
                  : "\n\n";
              sections.push(
                `### ${task.label}: ${String(draftObj.title || task.topic)} (${headerStatus})` +
                  `${slidesMarkdown}${captionText}`
              );
            }
          }

          if (latestStagedDraft && stagedDraftsList.length === 0) {
            stagedDraftsList.push(latestStagedDraft);
          }

          const footerNote = shouldAutoDispatchNow
            ? `\n\nOpen **Internal Approvals** to review, edit, or approve these deliverables.`
            : `\n\n**Next Step:** Switch between all **${stagedDraftsList.length} deliverable(s)** in the interactive preview card below, tell me any edits right here in chat, or click **Send to Approvals** when you're ready!`;

          const replyText = sections.join("\n\n---\n\n") + footerNote;

          // Supersede any older staging draft in this same session & strip heavy superseded payloads to keep MongoDB lean
          if (latestStagedDraft && existingStagedMsg) {
            await db.collection(COLLECTIONS.agentMessages).updateOne(
              { _id: existingStagedMsg._id },
              {
                $set: { staged_draft_status: "superseded" },
                $unset: { staged_draft: "", staged_drafts: "" }
              }
            );
          }

          const msgRepo = TenantRepository.forClient(db, scopedClientId);
          await msgRepo.insertOne(COLLECTIONS.agentMessages, {
            session_id: chatSessionId,
            user_id: user.sub,
            user_role: user.role,
            agent_name: "orchestrator",
            role: "user",
            content: message,
            expires_at: null
          });
          const insertedAsst = await msgRepo.insertOne(COLLECTIONS.agentMessages, {
            session_id: chatSessionId,
            user_id: user.sub,
            user_role: user.role,
            agent_name: "orchestrator",
            role: "assistant",
            content: replyText,
            staged_draft: latestStagedDraft,
            staged_drafts: stagedDraftsList.length > 0 ? stagedDraftsList : null,
            staged_draft_status: latestStagedDraft ? "staging" : null,
            staged_approval_id: (webApprovalId || socialApprovalId || null) as string | null,
            expires_at: null
          });

          return {
            ok: true,
            meta: { is_sample_data: responseIsSampleData },
            session_id: chatSessionId,
            message_id: String(insertedAsst.insertedId),
            client_id: scopedClientId,
            matchedEntity: bizNameFallback,
            reply: replyText,
            stagedDraft: latestStagedDraft,
            stagedDrafts: stagedDraftsList.length > 0 ? stagedDraftsList : null,
            stagedDraftStatus: latestStagedDraft ? "staging" : null,
            executionMode: anyLiveGemini ? "gemini_live" : "prototype_stub",
            approvalId: webApprovalId || socialApprovalId
          };
        } catch (err) {
          if (err instanceof RateLimitQueuedError) {
            return reply.status(429).send({ ok: false, queued: true, retryAfterSec: err.retryAfterSec, error: err.message });
          }
          throw err;
        }
      }

      const speakerIdentityRule = isInternal
        ? `CRITICAL IDENTITY RULE: You are speaking to ${user.name} (${user.role === "founder" ? "Bizora Founder" : "Internal Bizora Account Handler"}). NEVER greet or address them by any client owner's name (such as Aarav, Taran, or Priya). Always refer to the client business and its owner in the third person (e.g. "for Aarav Textiles", "for Gloria").`
        : `You are speaking directly to ${user.name} (${user.role === "client_owner" ? "Client Owner" : "Store Staff"}).`;

      const promptWithHistory = recentAllHistory
        ? `Recent conversation in this chat thread:\n${recentAllHistory}\n\nLatest message from ${user.name}: ${message}`
        : message;

      try {
        const out = await governedInvoke(db, {
          clientId: scopedClientId,
          agentName: parsed.data.agent_name,
          routeKey: parsed.data.route_key as RouteKey,
          dbDocsRead,
          systemPrompt:
            `${speakerIdentityRule}\n\nYou are Bizora AI Business Assistant. Use ONLY the live MongoDB numbers below for sales, orders, inventory, and costs — NEVER invent unrecorded metrics or fake prices. Continue the conversation naturally using the thread history. Keep formatting clean and concise.\n\n${systemContext}`,
          prompt: promptWithHistory,
          groundedFallbackText: groundedSummary
        });

        const msgRepo = TenantRepository.forClient(db, scopedClientId);
        await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: parsed.data.agent_name,
          role: "user",
          content: message,
          expires_at: null
        });
        await msgRepo.insertOne(COLLECTIONS.agentMessages, {
          session_id: chatSessionId,
          user_id: user.sub,
          user_role: user.role,
          agent_name: parsed.data.agent_name,
          role: "assistant",
          content: out.result.text,
          expires_at: null
        });

        return {
          ok: true,
          meta: { is_sample_data: responseIsSampleData },
          session_id: chatSessionId,
          client_id: scopedClientId,
          matchedEntity: matchedClientDoc ? String(matchedClientDoc.display_name) : "portfolio",
          reply: out.result.text,
          usageId: out.usageId,
          executionMode: out.result.executionMode,
          actualCostInr: out.actualCostInr,
          shadowProdCostInr: out.shadowProdCostInr
        };
      } catch (err) {
        if (err instanceof RateLimitQueuedError) {
          return reply.status(429).send({
            ok: false,
            queued: true,
            retryAfterSec: err.retryAfterSec,
            error: err.message
          });
        }
        return reply.status(502).send({
          ok: false,
          error: err instanceof Error ? err.message : "AI request failed"
        });
      }
    }
  );

  // 5b. Load persisted AI Assistant Chat History from MongoDB (`agent_messages`)
  app.get(
    "/api/ai/history",
    { preHandler: requireAuth(["founder", "handler", "client_owner", "client_staff"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const isInternal = user.role === "founder" || user.role === "handler";

      const filter: Record<string, unknown> = {
        $or: [{ user_id: user.sub }, { session_id: `chat_${user.sub}` }],
        job_id: { $exists: false }
      };

      if (!isInternal) {
        if (!user.clientId) return reply.status(400).send({ ok: false, error: "Missing client scope." });
        filter.client_id = user.clientId;
      } else if (q.client_id && q.client_id !== "all") {
        filter.client_id = q.client_id.trim();
      }

      // Sort by primary indexed `_id: -1` (0 bytes sort RAM — avoids Atlas M0 32MB in-memory sort limit when messages contain base64 slides!)
      const rawDocs = await db
        .collection(COLLECTIONS.agentMessages)
        .find(filter)
        .sort({ _id: -1 })
        .limit(80)
        .toArray();
      const docs = rawDocs.reverse();

      const bySession = new Map<
        string,
        {
          session_id: string;
          client_id: string;
          title: string;
          updated_at: string;
          messages: Array<{
            id: string;
            role: "user" | "assistant";
            content: string;
            created_at: string;
            staged_draft?: Record<string, unknown> | null;
            staged_drafts?: Array<Record<string, unknown>> | null;
            staged_draft_status?: string | null;
            staged_approval_id?: string | null;
          }>;
        }
      >();

      for (const d of docs) {
        const sid = String(d.session_id || "");
        if (!sid || sid.startsWith("job_")) continue;
        const role = d.role === "user" ? "user" : "assistant";
        const content = String(d.content || "");
        const createdAt = d.created_at ? new Date(String(d.created_at)).toISOString() : new Date().toISOString();
        const cid = String(d.client_id || "");
        let entry = bySession.get(sid);
        if (!entry) {
          entry = {
            session_id: sid,
            client_id: cid,
            title: "Saved conversation",
            updated_at: createdAt,
            messages: []
          };
          bySession.set(sid, entry);
        }
        if (role === "user" && entry.title === "Saved conversation" && content.trim()) {
          entry.title = content.trim().length > 44 ? content.trim().slice(0, 44) + "…" : content.trim();
        }
        entry.updated_at = createdAt;
        entry.messages.push({
          id: String(d._id),
          role,
          content,
          created_at: createdAt,
          staged_draft: (d.staged_draft as Record<string, unknown> | null) || null,
          staged_drafts: Array.isArray(d.staged_drafts) ? (d.staged_drafts as Array<Record<string, unknown>>) : null,
          staged_draft_status: typeof d.staged_draft_status === "string" ? d.staged_draft_status : null,
          staged_approval_id: typeof d.staged_approval_id === "string" ? d.staged_approval_id : null
        });
      }

      const sessions = Array.from(bySession.values())
        .filter((s) => s.messages.length > 0)
        .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
        .slice(0, 30);

      return { ok: true, sessions };
    }
  );

  // 5c. Dispatch a staged chat draft into Approvals ONLY when the user explicitly clicks "Send to Approvals"
  app.post(
    "/api/ai/staged/dispatch",
    { preHandler: requireAuth(["founder", "handler", "client_owner"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const body = (req.body || {}) as { session_id?: string; message_id?: string };
      const sessionId = String(body.session_id || "").trim();
      if (!sessionId) return reply.status(400).send({ ok: false, error: "Missing session_id." });

      const query: Record<string, unknown> = {
        session_id: sessionId,
        staged_draft: { $ne: null },
        staged_draft_status: "staging"
      };
      if (user.role !== "founder" && user.role !== "handler") {
        query.client_id = user.clientId;
      }

      const msgDoc = await db.collection(COLLECTIONS.agentMessages).findOne(query, { sort: { created_at: -1 } });
      if (!msgDoc || !msgDoc.staged_draft) {
        return reply.status(404).send({ ok: false, error: "No pending staged draft found in this chat (it may already have been sent)." });
      }

      const sdList: Array<Record<string, unknown>> =
        Array.isArray(msgDoc.staged_drafts) && msgDoc.staged_drafts.length > 0
          ? (msgDoc.staged_drafts as Array<Record<string, unknown>>)
          : [msgDoc.staged_draft as Record<string, unknown>];

      const createdIds: string[] = [];
      let lastDraftId = "";
      let lastTargetCid = String(msgDoc.client_id || user.clientId || "cli_aarav_textiles");

      for (const sd of sdList) {
        const targetCid = String(sd.client_id || msgDoc.client_id || user.clientId || "cli_aarav_textiles");
        lastTargetCid = targetCid;
        const created = await createDraftAndApproval(db, {
          clientId: targetCid,
          deliverableType: (String(sd.deliverable_type || "social_post") as DeliverableType),
          platform: String(sd.platform || "Instagram"),
          format: String(sd.format || "Instagram Post"),
          title: String(sd.title || "Draft Deliverable"),
          caption: String(sd.content || sd.caption || ""),
          mediaUrl: typeof sd.media_url === "string" ? sd.media_url : undefined,
          mediaUrls: Array.isArray(sd.media_urls) ? (sd.media_urls as string[]) : undefined,
          carouselSlides: Array.isArray(sd.carousel_slides) ? (sd.carousel_slides as CarouselSlide[]) : null,
          websiteBlueprint: (sd.website_blueprint as Record<string, unknown> | null) || null,
          brandPayload: (sd.brand_payload as Record<string, unknown> | null) || null,
          scheduledFor: typeof sd.scheduled_for === "string" ? sd.scheduled_for : undefined,
          roundNo: typeof sd.round_no === "number" ? sd.round_no : undefined,
          createdBy: `chat:${user.sub}`
        });
        createdIds.push(String(created.approval._id));
        lastDraftId = String(created.draft._id);
      }

      const aprSummary = createdIds.length > 1 ? `${createdIds.length} items (${createdIds[0]}…)` : createdIds[0];
      await db.collection(COLLECTIONS.agentMessages).updateOne(
        { _id: msgDoc._id },
        { $set: { staged_draft_status: "dispatched", staged_approval_id: aprSummary } }
      );

      return {
        ok: true,
        approval_id: aprSummary,
        approval_ids: createdIds,
        dispatched_count: createdIds.length,
        draft_id: lastDraftId,
        client_id: lastTargetCid
      };
    }
  );

  // 6. Live Notification Feed for signed-in user's role
  app.get(
    "/api/notifications",
    { preHandler: requireAuth(["founder", "handler", "client_owner", "client_staff"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const items = await listNotificationsForRole(db, user.role, user.clientId, 30);
      return { ok: true, count: items.length, notifications: items };
    }
  );
}
