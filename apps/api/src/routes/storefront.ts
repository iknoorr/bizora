import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import {
  createOnlineOrder,
  getPublicOrderStatus,
  getPublicStorefrontPayload,
  listOnlineOrdersForClient,
  transitionOnlineOrder
} from "../services/online-orders.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const CreateOrderSchema = z.object({
  customer: z.object({
    name: z.string().trim().min(2, "Enter your full name").max(120),
    phone: z.string().trim().min(6, "Enter a valid phone number").max(25),
    email: z.string().trim().email().optional().or(z.literal("")),
    address: z.string().trim().min(5, "Enter delivery address").max(300),
    city: z.string().trim().min(2, "Enter city").max(80),
    pincode: z.string().trim().min(4, "Enter PIN code").max(12)
  }),
  payment_mode: z.enum(["prepaid", "cod"]).default("prepaid"),
  items: z
    .array(
      z.object({
        sku: z.string().trim().min(1).max(60),
        qty: z.number().int().positive().max(100)
      })
    )
    .min(1, "Add at least one item to cart")
    .max(50),
  note: z.string().trim().max(300).optional()
});

const TransitionOrderSchema = z.object({
  client_id: z.string().optional(),
  next_status: z.enum(["packed", "dispatched", "delivered", "cancelled"]),
  note: z.string().trim().max(300).optional()
});

function resolveClientScope(user: SessionUser, requested?: string): string | null {
  if (user.role === "founder" || user.role === "handler") {
    return (requested && requested.trim()) || user.clientId || "cli_aarav_textiles";
  }
  return user.clientId || null;
}

export async function registerStorefrontRoutes(app: FastifyInstance): Promise<void> {
  // 0. Public Media Asset Server (/api/media/:assetId) — serves FLUX.1 JPEGs & composed Carousel SVGs cleanly & fast
  app.get("/api/media/:assetId", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
    const { assetId } = req.params as { assetId: string };
    const doc = await db.collection(COLLECTIONS.brandAssets).findOne({ _id: assetId.trim() as never });
    if (!doc || typeof doc.data_url !== "string") {
      return reply.status(404).send({ ok: false, error: "Media asset not found" });
    }
    const raw = doc.data_url;
    reply.header("Cache-Control", "public, max-age=31536000, immutable");
    if (raw.startsWith("data:image/svg+xml;charset=utf-8,")) {
      const svgBody = decodeURIComponent(raw.slice("data:image/svg+xml;charset=utf-8,".length));
      return reply.type("image/svg+xml; charset=utf-8").send(svgBody);
    }
    const b64Match = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (b64Match) {
      const buf = Buffer.from(b64Match[2], "base64");
      return reply.type(b64Match[1]).send(buf);
    }
    return reply.status(415).send({ ok: false, error: "Unsupported media format" });
  });

  // 1. Public Storefront data for Screen #19 (/store/:slug?draft=drf_... or ?chat_msg=...)
  app.get("/api/store/:slug", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
    const { slug } = req.params as { slug: string };
    const q = (req.query || {}) as { draft?: string; chat_msg?: string };
    const result = await getPublicStorefrontPayload(db, slug, q.draft, q.chat_msg);
    if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
    return result;
  });

  // 2. Public Test-Mode Checkout (Reserves stock, creates online order with is_sale_recognized: false)
  app.post("/api/store/:slug/orders", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
    const { slug } = req.params as { slug: string };

    const parsed = CreateOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        error: parsed.error.issues[0]?.message || "Please complete all checkout fields."
      });
    }

    const result = await createOnlineOrder(db, {
      slug,
      customer: {
        ...parsed.data.customer,
        email: parsed.data.customer.email || undefined
      },
      payment_mode: parsed.data.payment_mode,
      items: parsed.data.items,
      note: parsed.data.note
    });

    if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
    return reply.status(201).send(result);
  });

  // 3. Public Order Tracking (Order Status + Courier AWB + Plan-Gated Return Policy)
  app.get("/api/store/:slug/orders/:orderNo", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
    const { slug, orderNo } = req.params as { slug: string; orderNo: string };
    const result = await getPublicOrderStatus(db, slug, orderNo);
    if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
    return result;
  });

  // 4. Staff / Client / Handler: List Online Orders for Fulfillment
  app.get(
    "/api/orders/online",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      return listOnlineOrdersForClient(db, clientId);
    }
  );

  // 5. Staff / Client / Handler: Transition Online Order (Pack → Auto-Courier, Dispatch → Deduct Stock, Deliver → Recognize Sale)
  app.post(
    "/api/orders/:orderId/transition",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { orderId } = req.params as { orderId: string };

      const parsed = TransitionOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid transition request."
        });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await transitionOnlineOrder(db, {
        clientId,
        orderIdOrNo: orderId,
        nextStatus: parsed.data.next_status,
        actorUserId: user.sub,
        actorRole: user.role,
        note: parsed.data.note
      });

      if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
      return result;
    }
  );
}
