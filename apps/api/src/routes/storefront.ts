import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { governedInvoke } from "../ai/governor.js";
import { composeBrandCreativePoster, generateFluxImage, saveMediaAsset } from "../ai/image-maker.js";
import {
  createOnlineOrder,
  getPublicOrderStatus,
  getPublicStorefrontPayload,
  listOnlineOrdersForClient,
  transitionOnlineOrder
} from "../services/online-orders.js";
import {
  dispatchExchangeReplacement,
  listReturnsForClient,
  markOrderCodUndelivered,
  markOrderLostInTransit,
  requestOrderReturnOrExchange,
  requestPublicStoreReturnOrExchange,
  verifyReturnItem
} from "../services/returns-engine.js";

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

const ReturnRequestSchema = z.object({
  client_id: z.string().optional(),
  type: z.enum(["return", "exchange"]).default("return"),
  sku: z.string().trim().max(60).optional(),
  qty: z.number().int().positive().max(100).optional(),
  reason_category: z.enum(["wrong_item", "damaged", "size_or_fit", "changed_mind", "other"]).default("damaged"),
  reason: z.string().trim().max(300).default(""),
  replacement_sku: z.string().trim().max(60).optional()
});

const OrderExceptionNoteSchema = z.object({
  client_id: z.string().optional(),
  note: z.string().trim().max(300).optional()
});

const VerifyReturnSchema = z.object({
  client_id: z.string().optional(),
  condition: z.enum(["sellable", "damaged"]),
  note: z.string().trim().max(300).optional()
});

const PublicDemoCreativeSchema = z.object({
  businessName: z.string().trim().min(1).max(100),
  industry: z.string().trim().min(1).max(60).default("Retail"),
  product: z.string().trim().min(1).max(160),
  audience: z.string().trim().max(120).optional().default("modern customers"),
  offer: z.string().trim().max(80).optional().default(""),
  personality: z.enum(["Minimal", "Elegant", "Playful", "Premium", "Bold"]).default("Elegant"),
  platform: z.enum(["Instagram", "Facebook", "LinkedIn"]).default("Instagram"),
  uploadedImageDataUrl: z.string().max(3_000_000).optional().nullable(),
  variantIndex: z.number().int().min(0).max(50).optional().default(0)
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

  // 5b. Feature 6.3 — Public End-Customer Return or Exchange Request (Screen #19 Order Tracker, Plan-Gated per PRD §6)
  app.post("/api/store/:slug/orders/:orderNo/return-request", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
    const { slug, orderNo } = req.params as { slug: string; orderNo: string };

    const parsed = ReturnRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ ok: false, error: parsed.error.issues[0]?.message || "Invalid return request." });
    }

    const result = await requestPublicStoreReturnOrExchange(db, {
      slug,
      orderNo,
      type: parsed.data.type,
      sku: parsed.data.sku,
      qty: parsed.data.qty,
      reasonCategory: parsed.data.reason_category,
      reason: parsed.data.reason,
      replacementSku: parsed.data.replacement_sku
    });
    if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
    return reply.status(201).send(result);
  });

  // 5c. Feature 6.3 — List Returns, Exchanges, COD RTOs & Lost-in-Transit Orders (Staff / Owner / Handler / Founder)
  app.get(
    "/api/returns",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });
      return listReturnsForClient(db, clientId);
    }
  );

  // 5d. Feature 6.3 — Staff / Handler Initiate Return on Delivered Order
  app.post(
    "/api/orders/:orderId/return",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { orderId } = req.params as { orderId: string };
      const parsed = ReturnRequestSchema.safeParse({ ...(req.body as Record<string, unknown>), type: "return" });
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: parsed.error.issues[0]?.message || "Invalid return payload." });
      }
      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await requestOrderReturnOrExchange(db, {
        clientId,
        orderIdOrNo: orderId,
        type: "return",
        sku: parsed.data.sku,
        qty: parsed.data.qty,
        reasonCategory: parsed.data.reason_category,
        reason: parsed.data.reason,
        requestedBy: user.sub,
        requestedByRole: user.role
      });
      if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
      return reply.status(201).send(result);
    }
  );

  // 5e. Feature 6.3 — Staff / Handler Initiate Exchange on Delivered Order (Mid & High plans only)
  app.post(
    "/api/orders/:orderId/exchange",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { orderId } = req.params as { orderId: string };
      const parsed = ReturnRequestSchema.safeParse({ ...(req.body as Record<string, unknown>), type: "exchange" });
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: parsed.error.issues[0]?.message || "Invalid exchange payload." });
      }
      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await requestOrderReturnOrExchange(db, {
        clientId,
        orderIdOrNo: orderId,
        type: "exchange",
        sku: parsed.data.sku,
        qty: parsed.data.qty,
        reasonCategory: parsed.data.reason_category,
        reason: parsed.data.reason,
        replacementSku: parsed.data.replacement_sku,
        requestedBy: user.sub,
        requestedByRole: user.role
      });
      if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
      return reply.status(201).send(result);
    }
  );

  // 5f. Feature 6.3 — Mark Dispatched COD Order as Unpaid / Undelivered (Treated as Return → Restock After Checking)
  app.post(
    "/api/orders/:orderId/cod-undelivered",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { orderId } = req.params as { orderId: string };
      const parsed = OrderExceptionNoteSchema.safeParse(req.body || {});
      if (!parsed.success) return reply.status(400).send({ ok: false, error: "Invalid request." });
      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await markOrderCodUndelivered(db, {
        clientId,
        orderIdOrNo: orderId,
        actorUserId: user.sub,
        actorRole: user.role,
        note: parsed.data.note
      });
      if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
      return result;
    }
  );

  // 5g. Feature 6.3 — Mark Dispatched Order as Lost in Transit (Stock Stays Reduced Once; NOT a Sale; Courier Claim Filed)
  app.post(
    "/api/orders/:orderId/lost-in-transit",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { orderId } = req.params as { orderId: string };
      const parsed = OrderExceptionNoteSchema.safeParse(req.body || {});
      if (!parsed.success) return reply.status(400).send({ ok: false, error: "Invalid request." });
      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await markOrderLostInTransit(db, {
        clientId,
        orderIdOrNo: orderId,
        actorUserId: user.sub,
        actorRole: user.role,
        note: parsed.data.note
      });
      if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
      return result;
    }
  );

  // 5h. Feature 6.3 — Staff / Handler Verify Returned Item (sellable → +stock_available | damaged → +stock_damaged ONLY!)
  app.post(
    "/api/returns/:returnId/verify",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { returnId } = req.params as { returnId: string };
      const parsed = VerifyReturnSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: parsed.error.issues[0]?.message || "Select sellable or damaged." });
      }
      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await verifyReturnItem(db, {
        clientId,
        returnId,
        condition: parsed.data.condition,
        actorUserId: user.sub,
        actorRole: user.role,
        note: parsed.data.note
      });
      if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
      return result;
    }
  );

  // 5i. Feature 6.3 — Staff / Handler Dispatch Exchange Replacement (Reduces replacement SKU stock at dispatch + AWB)
  app.post(
    "/api/returns/:returnId/dispatch-exchange",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { returnId } = req.params as { returnId: string };
      const parsed = OrderExceptionNoteSchema.safeParse(req.body || {});
      if (!parsed.success) return reply.status(400).send({ ok: false, error: "Invalid request." });
      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await dispatchExchangeReplacement(db, {
        clientId,
        returnId,
        actorUserId: user.sub,
        actorRole: user.role,
        note: parsed.data.note
      });
      if (!result.ok) return reply.status(result.status).send({ ok: false, error: result.error });
      return result;
    }
  );

  // 6. Public Landing Page "Try Bizora For Free" Live AI Brand Creative Studio
  app.post("/api/public/demo-creative", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });

    const parsed = PublicDemoCreativeSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        error: parsed.error.issues[0]?.message || "Please fill in your business name and product."
      });
    }

    const { businessName, industry, product, audience, offer, personality, platform, uploadedImageDataUrl, variantIndex } =
      parsed.data;
    const cleanAudience = audience || "modern customers";
    const moodCue =
      personality === "Playful"
        ? "vibrant, upbeat, warm natural daylight, joyful editorial styling"
        : personality === "Premium"
          ? "luxury dark moody studio lighting, refined champagne highlights, high-craft aesthetic"
          : personality === "Minimal"
            ? "ultra-clean Scandinavian studio minimalism, soft ivory shadows, breathing room"
            : personality === "Bold"
              ? "high-contrast dynamic editorial lighting, dramatic studio shadows, energetic framing"
              : "warm minimal editorial commercial photography, soft sunlit ivory & terracotta mood";

    const fallbackTag = `#${businessName.replace(/[^A-Za-z0-9]/g, "").slice(0, 20) || "BizoraBrand"}`;
    const fallbackCreative = {
      eyebrow:
        personality === "Playful"
          ? "Fresh & Vibrant"
          : personality === "Premium"
            ? "Signature Edition"
            : personality === "Minimal"
              ? "Clean & Essential"
              : personality === "Bold"
                ? "Limited Spotlight"
                : "Curated Highlight",
      headline: product.slice(0, 60),
      subcopy: `Crafted for ${cleanAudience}. Experience ${product} from ${businessName}${offer ? ` — with ${offer}` : ""}.`,
      cta: platform === "LinkedIn" ? "Explore Solution" : platform === "Facebook" ? "Learn More" : "Order Now",
      caption: `${product} by ${businessName} — tailored for ${cleanAudience}.${offer ? ` Enjoy ${offer} for a limited time!` : ""} ${fallbackTag} #${industry.replace(/[^A-Za-z0-9]/g, "") || "SmallBusiness"} #MadeWithBizora`
    };

    const copyPromise = governedInvoke(db, {
      clientId: "public_demo",
      agentName: "landing_demo",
      subAgent: "demo_creative_writer",
      routeKey: "reasoning",
      dbDocsRead: 0,
      systemPrompt:
        `You are Bizora's Senior Brand Creative Director crafting a high-converting ${platform} post for a small business demo.\n` +
        `Return ONLY raw JSON (no markdown fences) with these exact keys:\n` +
        `{"eyebrow":"2-4 word punchy kicker","headline":"3-6 word catchy headline","subcopy":"1 crisp sentence max 18 words","cta":"2-4 word CTA button","caption":"ready-to-post ${platform} caption with 3-5 relevant hashtags","visualPrompt":"detailed commercial photography scene of ONLY the product/service in ${industry} — strictly zero text or logos"}\n` +
        `Match the "${personality}" brand personality and vary creative angle #${variantIndex + 1}.`,
      prompt:
        `Business Name: ${businessName}\nIndustry: ${industry}\nProduct/Service: ${product}\nTarget Audience: ${cleanAudience}\nOffer: ${offer || "None"}\nPersonality: ${personality}\nPlatform: ${platform}\nReturn JSON:`,
      groundedFallbackText: JSON.stringify(fallbackCreative)
    });

    const copyOut = await copyPromise;
    let creative = { ...fallbackCreative };
    let visualPrompt = `Editorial commercial product photograph of ${product} for "${businessName}" (${industry} business). Aesthetic: ${moodCue}, studio-grade lens focus, appetizing/tactile authentic textures, strictly no text, no letters, no watermarks.`;

    try {
      const m = copyOut.result.text.match(/\{[\s\S]*\}/);
      if (m) {
        const j = JSON.parse(m[0]) as Record<string, unknown>;
        if (typeof j.eyebrow === "string" && j.eyebrow.trim()) creative.eyebrow = j.eyebrow.trim().slice(0, 48);
        if (typeof j.headline === "string" && j.headline.trim()) creative.headline = j.headline.trim().slice(0, 72);
        if (typeof j.subcopy === "string" && j.subcopy.trim()) creative.subcopy = j.subcopy.trim().slice(0, 160);
        if (typeof j.cta === "string" && j.cta.trim()) creative.cta = j.cta.trim().slice(0, 32);
        if (typeof j.caption === "string" && j.caption.trim()) creative.caption = j.caption.trim().slice(0, 400);
        if (typeof j.visualPrompt === "string" && j.visualPrompt.trim().length > 15) {
          visualPrompt = `${j.visualPrompt.trim().slice(0, 300)}. ${moodCue}, strictly no text, no words, no watermarks.`;
        }
      }
    } catch {
      // keep fallbackCreative
    }

    // ALWAYS generate a fresh bespoke AI photograph via our 3-tier FLUX cascade (Cloudflare → HF → Pollinations),
    // then compose a genuine full-bleed 1080x1080 Brand Creative Poster (4 distinct visual architectures)
    // with optional user-uploaded logo/product cleanly framed as an overlay badge!
    const imgRes = await generateFluxImage(db, {
      clientId: "public_demo",
      agentName: "landing_demo",
      prompt: visualPrompt
    });

    const validOverlay =
      typeof uploadedImageDataUrl === "string" && uploadedImageDataUrl.startsWith("data:image/")
        ? uploadedImageDataUrl
        : null;

    const composedPosterDataUrl = composeBrandCreativePoster({
      backgroundDataUrl: imgRes.generated && imgRes.imageUrl ? imgRes.imageUrl : null,
      uploadedOverlayDataUrl: validOverlay,
      brandName: businessName,
      industry,
      eyebrow: creative.eyebrow,
      headline: creative.headline,
      subcopy: creative.subcopy,
      offer,
      audience: cleanAudience,
      cta: creative.cta,
      personality,
      variantIndex
    });

    const posterUrl = await saveMediaAsset(db, {
      clientId: "public_demo",
      dataUrl: composedPosterDataUrl,
      kind: "social_creative"
    });

    const layoutNames = [
      "Full-Bleed Editorial Poster",
      "Magazine Split Cover",
      "Studio Gallery Frame",
      "Asymmetric Brand Split"
    ];

    return {
      ok: true,
      creative,
      posterUrl,
      imageUrl: posterUrl,
      layoutName: layoutNames[Math.abs(variantIndex) % layoutNames.length],
      imageModel: imgRes.generated ? imgRes.model : "studio-vector-poster",
      hasLivePhoto: Boolean(imgRes.generated && imgRes.imageUrl),
      copyModel: copyOut.result.prototypeModel,
      executionMode: copyOut.result.executionMode
    };
  });
}
