import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier } from "@bizora/shared";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { getMonthlyWebsiteUpdateUsage, runWebsiteAgentChain } from "../ai/website-chain.js";
import { RateLimitQueuedError } from "../ai/model-router.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const RunWebsiteChainSchema = z.object({
  client_id: z.string().optional(),
  mode: z.enum(["full_website", "website_update"]).default("full_website"),
  title: z.string().trim().max(180).optional(),
  request_notes: z.string().trim().max(1500).optional().default(""),
  auto_dispatch: z.boolean().optional().default(false)
});

export async function registerWebsiteChainRoutes(app: FastifyInstance): Promise<void> {
  // 1. POST /api/agents/website/run — Run 5 Website AI Agents (Website Manager, Copy, Catalogue, Page Builder/Updates, Feedback, QA)
  app.post(
    "/api/agents/website/run",
    { preHandler: requireAuth(["handler", "founder", "client_owner"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = RunWebsiteChainSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid website generation payload."
        });
      }

      const targetClientId =
        user.role === "founder" || user.role === "handler"
          ? parsed.data.client_id?.trim() || "cli_aarav_textiles"
          : user.clientId;
      if (!targetClientId) {
        return reply.status(400).send({ ok: false, error: "Missing client_id." });
      }

      try {
        const result = await runWebsiteAgentChain(db, {
          clientId: targetClientId,
          mode: parsed.data.mode,
          title: parsed.data.title,
          requestNotes: parsed.data.request_notes,
          actorUserId: user.sub,
          actorRole: user.role,
          autoDispatch: parsed.data.auto_dispatch
        });

        if (!result.ok) {
          return reply.status(result.status).send({ ok: false, error: result.error });
        }

        return reply.status(201).send(result);
      } catch (err) {
        if (err instanceof RateLimitQueuedError) {
          return reply.status(429).send({
            ok: false,
            error: err.message,
            retry_after_sec: err.retryAfterSec
          });
        }
        throw err;
      }
    }
  );

  // 2. GET /api/website/status — Get a client's published website snapshot, rounds used & monthly update quota
  app.get(
    "/api/website/status",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };

      const targetClientId =
        user.role === "founder" || user.role === "handler"
          ? q.client_id?.trim() || "cli_aarav_textiles"
          : user.clientId;
      if (!targetClientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: targetClientId as never });
      if (!clientDoc) return reply.status(404).send({ ok: false, error: "Client not found." });

      const tier = (clientDoc.plan_tier || "base") as PlanTier;
      const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.base;

      const [updatesUsed, websiteRounds] = await Promise.all([
        getMonthlyWebsiteUpdateUsage(db, targetClientId),
        db.collection(COLLECTIONS.drafts).countDocuments({
          client_id: targetClientId,
          deliverable_type: "website"
        })
      ]);

      return {
        ok: true,
        client_id: targetClientId,
        business_name: String(clientDoc.display_name || targetClientId),
        plan_tier: tier,
        plan_website_scope: plan.websiteScope,
        updates_used_this_month: updatesUsed,
        updates_limit_per_month: plan.updatesPerMonth,
        website_rounds_used: websiteRounds,
        website_max_rounds: 6,
        published_website: clientDoc.published_website || null
      };
    }
  );
}
