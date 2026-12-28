import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS, PLANS_CONFIG, PlanTierSchema } from "@bizora/shared";
import { getDb, TenantRepository } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";

const ProductCreateSchema = z.object({
  sku: z.string().min(1).max(60),
  title: z.string().min(2).max(160),
  price_inr: z.number().nonnegative(),
  stock_available: z.number().int().nonnegative(),
  low_stock_threshold: z.number().int().nonnegative().default(5)
});

const BriefCreateSchema = z.object({
  business_summary: z.string().min(5).max(3000),
  target_audience: z.string().max(1000).optional(),
  brand_tone: z.string().max(500).optional(),
  notes: z.string().max(3000).optional()
});

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

export async function registerClientRoutes(app: FastifyInstance): Promise<void> {
  // Internal Team: List ALL real stored clients in MongoDB with Owner info & live counts
  app.get(
    "/api/internal/clients",
    { preHandler: requireAuth(["founder", "handler"]) },
    async (_req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });

      const [clients, owners, productsAgg, ordersAgg, briefsAgg, activeContexts] = await Promise.all([
        db.collection(COLLECTIONS.clients).find({}).sort({ created_at: -1 }).toArray(),
        db.collection(COLLECTIONS.users).find({ role: "client_owner" }).toArray(),
        db
          .collection(COLLECTIONS.products)
          .aggregate<{ _id: string; count: number }>([{ $group: { _id: "$client_id", count: { $sum: 1 } } }])
          .toArray(),
        db
          .collection(COLLECTIONS.orders)
          .aggregate<{ _id: string; count: number }>([{ $group: { _id: "$client_id", count: { $sum: 1 } } }])
          .toArray(),
        db
          .collection(COLLECTIONS.briefs)
          .aggregate<{ _id: string; count: number }>([{ $group: { _id: "$client_id", count: { $sum: 1 } } }])
          .toArray(),
        db.collection(COLLECTIONS.contextVersions).find({ is_active: true }).toArray()
      ]);

      const ownerByClient = new Map(owners.map((u) => [String(u.client_id), u]));
      const prodCountMap = new Map(productsAgg.map((r) => [String(r._id), r.count]));
      const ordCountMap = new Map(ordersAgg.map((r) => [String(r._id), r.count]));
      const briefCountMap = new Map(briefsAgg.map((r) => [String(r._id), r.count]));
      const ctxByClient = new Map(activeContexts.map((c) => [String(c.client_id), c]));

      const enriched = clients.map((c) => {
        const cid = String(c._id);
        const owner = ownerByClient.get(cid);
        const tier = ((c.plan_tier as "base" | "mid" | "high") || "mid");
        const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.mid;
        const ctx = ctxByClient.get(cid);
        return {
          clientId: cid,
          slug: String(c.slug || cid),
          displayName: String(c.display_name || cid),
          industry: String(c.industry || "Small Business"),
          status: String(c.status || "active"),
          ownerName: owner ? String(owner.name) : "Client Owner",
          ownerEmail: owner ? String(owner.email) : "",
          planTier: tier,
          planName: plan.displayName,
          monthlyFeeInr: plan.monthlyFeeInr,
          productsCount: prodCountMap.get(cid) || 0,
          ordersCount: ordCountMap.get(cid) || 0,
          briefsCount: briefCountMap.get(cid) || 0,
          activeContextVersion: ctx ? Number(ctx.version_no) : 0,
          gapsCount: ctx && Array.isArray(ctx.gaps) ? ctx.gaps.length : 0,
          createdAt: c.created_at
        };
      });

      return { ok: true, count: enriched.length, clients: enriched };
    }
  );

  // Update authenticated client's selected plan in MongoDB (server-enforced client_id)
  app.post(
    "/api/clients/select-plan",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      if (!user.clientId) return reply.status(400).send({ ok: false, error: "No client account associated with session" });

      const body = (req.body || {}) as { plan?: string; selectedServices?: string[] };
      const slugToTier: Record<string, "base" | "mid" | "high"> = {
        essential: "base",
        base: "base",
        growth: "mid",
        mid: "mid",
        elite: "high",
        high: "high"
      };
      const tier = slugToTier[String(body.plan || "mid").toLowerCase()] || "mid";
      const parsedTier = PlanTierSchema.parse(tier);

      await db.collection(COLLECTIONS.clients).updateOne(
        { _id: user.clientId as never },
        {
          $set: {
            plan_tier: parsedTier,
            selected_services: Array.isArray(body.selectedServices) ? body.selectedServices.slice(0, 8) : undefined,
            updated_at: new Date()
          }
        }
      );

      await db.collection(COLLECTIONS.auditLog).insertOne({
        client_id: user.clientId,
        actor_user_id: user.sub,
        actor_role: user.role,
        action: "client.select_plan",
        resource_type: "client",
        resource_id: user.clientId,
        diff_summary: `Plan updated to ${PLANS_CONFIG[parsedTier].displayName}`,
        created_at: new Date()
      });

      return { ok: true, clientId: user.clientId, plan: PLANS_CONFIG[parsedTier] };
    }
  );

  // Exact tenant-scoped single SKU lookup (proves cross-tenant isolation)
  app.get(
    "/api/client/products/:sku",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      if (!user.clientId) return reply.status(400).send({ ok: false, error: "Missing client_id" });

      const { sku } = req.params as { sku: string };
      const repo = TenantRepository.forClient(db, user.clientId);
      const product = await repo.findOne(COLLECTIONS.products, { sku });
      if (!product) {
        return reply.status(404).send({ ok: false, error: "Product not found for this client" });
      }
      return { ok: true, product };
    }
  );

  // Server-enforced tenant dashboard summary
  app.get(
    "/api/client/dashboard",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "MongoDB not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const clientId = user.clientId;
      if (!clientId) return reply.status(400).send({ ok: false, error: "No client_id associated with session" });

      const repo = TenantRepository.forClient(db, clientId);
      const [clientDoc, productCount, orderCount, pendingApprovals, briefCount] = await Promise.all([
        db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
        repo.count(COLLECTIONS.products),
        repo.count(COLLECTIONS.orders),
        repo.count(COLLECTIONS.approvals, { final_outcome: "pending" }),
        repo.count(COLLECTIONS.briefs)
      ]);

      const planTier = (clientDoc?.plan_tier as "base" | "mid" | "high") || "mid";
      return {
        ok: true,
        meta: { is_sample_data: Boolean(clientDoc?.is_sample_data ?? true) },
        client: clientDoc,
        plan: PLANS_CONFIG[planTier],
        counts: { products: productCount, orders: orderCount, pendingApprovals, briefs: briefCount }
      };
    }
  );

  // Exact tenant-scoped products list & creation
  app.get(
    "/api/client/products",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "MongoDB not connected" });
      const user = (req as AuthedReq).sessionUser!;
      if (!user.clientId) return reply.status(400).send({ ok: false, error: "Missing client_id" });

      const repo = TenantRepository.forClient(db, user.clientId);
      const products = await repo.find(COLLECTIONS.products, {}, { limit: 100 });
      return { ok: true, client_id: user.clientId, count: products.length, products };
    }
  );

  app.post(
    "/api/client/products",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "MongoDB not connected" });
      const user = (req as AuthedReq).sessionUser!;
      if (!user.clientId) return reply.status(400).send({ ok: false, error: "Missing client_id" });

      const parsed = ProductCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Invalid product data", issues: parsed.error.issues });
      }
      const repo = TenantRepository.forClient(db, user.clientId);
      const res = await repo.insertOne(COLLECTIONS.products, {
        ...parsed.data,
        stock_reserved: 0,
        stock_damaged: 0,
        is_sample_data: true,
        active: true
      });
      return reply.status(201).send({ ok: true, id: res.insertedId, client_id: user.clientId });
    }
  );

  // Client Brief intake (server injects client_id; never trusts client_id from body)
  app.post(
    "/api/client/brief",
    { preHandler: requireAuth(["client_owner", "handler"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "MongoDB not connected" });
      const user = (req as AuthedReq).sessionUser!;
      if (!user.clientId) return reply.status(400).send({ ok: false, error: "Missing client_id" });

      const parsed = BriefCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Invalid brief payload", issues: parsed.error.issues });
      }
      const repo = TenantRepository.forClient(db, user.clientId);
      const res = await repo.insertOne(COLLECTIONS.briefs, {
        submitted_by: user.sub,
        raw_answers: parsed.data,
        uploaded_photo_refs: [],
        quarantine_status: "sanitized_data_only"
      });
      return reply.status(201).send({ ok: true, id: res.insertedId, client_id: user.clientId });
    }
  );
}
