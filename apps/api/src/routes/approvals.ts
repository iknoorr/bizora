import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import {
  createDraftAndApproval,
  processDailySocialTimers,
  recordApprovalDecision,
  type DeliverableType
} from "../services/approval-engine.js";
import { getClientPublicSlug } from "../services/online-orders.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const CreateDraftSchema = z.object({
  client_id: z.string().optional(),
  deliverable_type: z
    .enum([
      "social_post",
      "logo",
      "brand_kit",
      "website",
      "website_update",
      "blog",
      "seo_change",
      "review_reply",
      "extra_quote"
    ])
    .default("social_post"),
  platform: z.string().trim().min(1).max(60).default("Instagram"),
  format: z.string().trim().min(1).max(80).default("Instagram Post"),
  title: z.string().trim().min(3).max(180),
  caption: z.string().trim().min(3).max(4000),
  media_url: z.string().trim().max(1_500_000).optional(),
  media_urls: z.array(z.string().trim().max(1_500_000)).max(10).optional(),
  carousel_slides: z
    .array(
      z.object({
        slide_no: z.number().int().min(1).max(10),
        headline: z.string().max(240),
        body: z.string().max(1000),
        image_url: z.string().max(1_500_000),
        visual_prompt: z.string().max(600).optional()
      })
    )
    .max(10)
    .optional(),
  scheduled_for: z.string().optional(),
  round_no: z.number().int().min(1).max(6).optional(),
  website_blueprint: z.record(z.unknown()).optional(),
  sent_at: z.string().optional()
});

const DecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().trim().max(1000).optional()
});

const EditDraftSchema = z.object({
  title: z.string().trim().min(2).max(180).optional(),
  caption: z.string().trim().min(3).max(4000)
});

const ProcessTimersSchema = z.object({
  client_id: z.string().optional(),
  approval_id: z.string().optional(),
  advance_minutes: z.number().int().min(0).max(1440).optional(),
  simulated_now: z.string().optional()
});

function resolveClientScope(user: SessionUser, requested?: string): string | null {
  if (user.role === "founder" || user.role === "handler") {
    return (requested && requested.trim()) || null;
  }
  return user.clientId || null;
}

export async function registerApprovalRoutes(app: FastifyInstance): Promise<void> {
  // 1. GET /api/approvals — list live approvals joined with drafts & client names (strictly tenant-scoped for clients!)
  app.get(
    "/api/approvals",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string; status?: string };

      const isInternal = user.role === "founder" || user.role === "handler";
      const scopedClientId = resolveClientScope(user, q.client_id);
      if (!isInternal && !scopedClientId) {
        return reply.status(400).send({ ok: false, error: "Missing client scope." });
      }

      const filter: Record<string, unknown> = {};
      if (scopedClientId && scopedClientId !== "all") {
        filter.client_id = scopedClientId;
      }
      if (q.status && q.status !== "all") {
        filter.final_outcome = q.status;
      }

      const approvals = await db
        .collection(COLLECTIONS.approvals)
        .find(filter)
        .sort({ created_at: -1 })
        .limit(100)
        .toArray();

      const draftIds = approvals.map((a) => a.draft_id).filter(Boolean);
      const clientIds = Array.from(new Set(approvals.map((a) => String(a.client_id))));

      const [drafts, clients] = await Promise.all([
        draftIds.length
          ? db.collection(COLLECTIONS.drafts).find({ _id: { $in: draftIds as never[] } }).toArray()
          : [],
        clientIds.length
          ? db.collection(COLLECTIONS.clients).find({ _id: { $in: clientIds as never[] } }).toArray()
          : []
      ]);

      const draftById = new Map(drafts.map((d) => [String(d._id), d]));
      const clientById = new Map(clients.map((c) => [String(c._id), c]));

      const items = approvals.map((a) => {
        const d = draftById.get(String(a.draft_id)) || null;
        const c = clientById.get(String(a.client_id)) || null;
        return {
          id: String(a._id),
          draft_id: String(a.draft_id),
          client_id: String(a.client_id),
          client_name: String(c?.display_name || a.client_id),
          client_slug: c ? getClientPublicSlug(c as Record<string, unknown>) : String(a.client_id),
          deliverable_type: String(a.deliverable_type || d?.deliverable_type || "social_post"),
          rule_type: String(a.rule_type || "daily_social"),
          platform: String(d?.platform || "Instagram"),
          format: String(d?.format || "Instagram Post"),
          title: String(d?.title || "Untitled Deliverable"),
          caption: String(d?.content || ""),
          media_url: (Array.isArray(d?.media_urls) && d.media_urls[0]) || "../assets/boutique-creative.png",
          media_urls: Array.isArray(d?.media_urls) ? d.media_urls : [],
          carousel_slides: Array.isArray(d?.carousel_slides) ? d.carousel_slides : null,
          scheduled_for: d?.scheduled_for || a.sent_at,
          round_no: Number(d?.round_no || 1),
          max_rounds: Number(d?.max_rounds || 3),
          handler_decision: String(a.handler_decision || "pending"),
          handler_decided_at: a.handler_decided_at || null,
          handler_comment: a.handler_comment || null,
          client_decision: String(a.client_decision || "pending"),
          client_decided_at: a.client_decided_at || null,
          client_comment: a.client_comment || null,
          founder_decision: String(a.founder_decision || "pending"),
          founder_decided_at: a.founder_decided_at || null,
          founder_comment: a.founder_comment || null,
          website_blueprint: d?.website_blueprint || null,
          brand_payload: d?.brand_payload || null,
          sent_at: a.sent_at || a.created_at,
          client_reminded_at: a.client_reminded_at || null,
          handler_reminded_at: a.handler_reminded_at || null,
          final_outcome: String(a.final_outcome || "pending"),
          resolution_case: a.resolution_case || null,
          resolved_at: a.resolved_at || null
        };
      });

      const counts = {
        total: items.length,
        pending: items.filter((i) => i.final_outcome === "pending").length,
        published: items.filter((i) => i.final_outcome === "published").length,
        held: items.filter((i) => i.final_outcome === "held").length,
        stopped: items.filter((i) => i.final_outcome === "stopped").length
      };

      return { ok: true, role: user.role, counts, items };
    }
  );

  // 2. POST /api/approvals/drafts — create a deliverable draft & dispatch into approval queue
  app.post(
    "/api/approvals/drafts",
    { preHandler: requireAuth(["handler", "founder", "client_owner"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = CreateDraftSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid draft payload",
          issues: parsed.error.issues
        });
      }

      const clientId =
        user.role === "founder" || user.role === "handler"
          ? parsed.data.client_id?.trim() || "cli_aarav_textiles"
          : user.clientId;

      if (!clientId) {
        return reply.status(400).send({ ok: false, error: "Missing client_id." });
      }

      const sentAt = parsed.data.sent_at ? new Date(parsed.data.sent_at) : new Date();
      const created = await createDraftAndApproval(db, {
        clientId,
        deliverableType: parsed.data.deliverable_type as DeliverableType,
        platform: parsed.data.platform,
        format: parsed.data.format,
        title: parsed.data.title,
        caption: parsed.data.caption,
        mediaUrl: parsed.data.media_url,
        mediaUrls: parsed.data.media_urls,
        carouselSlides: parsed.data.carousel_slides,
        scheduledFor: parsed.data.scheduled_for,
        roundNo: parsed.data.round_no,
        websiteBlueprint: parsed.data.website_blueprint,
        createdBy: user.sub,
        sentAt: isNaN(sentAt.getTime()) ? new Date() : sentAt
      });

      return reply.status(201).send({
        ok: true,
        approval_id: String(created.approval._id),
        draft_id: String(created.draft._id),
        approval: created.approval,
        draft: created.draft
      });
    }
  );

  // 3. POST /api/approvals/:id/decision — approve or reject as Handler, Client Owner, or Founder
  app.post(
    "/api/approvals/:id/decision",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { id } = req.params as { id: string };

      const parsed = DecisionSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid decision payload"
        });
      }

      // Enforce strict tenant isolation for client_owner
      if (user.role === "client_owner") {
        const existing = await db.collection(COLLECTIONS.approvals).findOne({ _id: id as never });
        if (!existing) {
          return reply.status(404).send({ ok: false, error: "Approval record not found." });
        }
        if (String(existing.client_id) !== String(user.clientId)) {
          return reply.status(403).send({ ok: false, error: "Forbidden: cannot decide on another client's approval." });
        }
      }

      const result = await recordApprovalDecision(db, {
        approvalId: id,
        actorUserId: user.sub,
        actorRole: user.role,
        decision: parsed.data.decision,
        comment: parsed.data.comment || null
      });

      if (!result.ok) {
        return reply.status(result.status).send({ ok: false, error: result.error });
      }

      return {
        ok: true,
        approval: result.approval,
        draft: result.draft
      };
    }
  );

  // 3b. PATCH /api/approvals/:id/draft — allow Handler or Founder to edit a pending draft's title/caption
  app.patch(
    "/api/approvals/:id/draft",
    { preHandler: requireAuth(["handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const { id } = req.params as { id: string };

      const parsed = EditDraftSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Enter a valid caption."
        });
      }

      const approval = await db.collection(COLLECTIONS.approvals).findOne({ _id: id as never });
      if (!approval) {
        return reply.status(404).send({ ok: false, error: "Approval record not found." });
      }
      if (approval.final_outcome === "published") {
        return reply.status(409).send({ ok: false, error: "Cannot edit an already published post." });
      }

      const now = new Date();
      const $set: Record<string, unknown> = {
        content: parsed.data.caption,
        updated_at: now
      };
      if (parsed.data.title) $set.title = parsed.data.title;

      const updatedDraft = await db
        .collection(COLLECTIONS.drafts)
        .findOneAndUpdate({ _id: approval.draft_id as never }, { $set }, { returnDocument: "after" });

      await db.collection(COLLECTIONS.events).insertOne({
        client_id: String(approval.client_id),
        event_type: "draft.edited",
        entity_id: id,
        payload: { draft_id: String(approval.draft_id), edited_by: user.sub },
        created_at: now
      });

      return { ok: true, approval_id: id, draft: updatedDraft };
    }
  );

  // 4. POST /api/approvals/process-timers — run daily social 3h / 4h / +30m timer sweep (real or simulated)
  app.post(
    "/api/approvals/process-timers",
    { preHandler: requireAuth(["handler", "founder", "client_owner"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const parsed = ProcessTimersSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Invalid timer parameters." });
      }

      const clientScope =
        user.role === "founder" || user.role === "handler"
          ? parsed.data.client_id || undefined
          : user.clientId;

      let effectiveNow = new Date();
      if (parsed.data.simulated_now) {
        const dt = new Date(parsed.data.simulated_now);
        if (!isNaN(dt.getTime())) effectiveNow = dt;
      } else if (typeof parsed.data.advance_minutes === "number" && parsed.data.advance_minutes > 0) {
        effectiveNow = new Date(Date.now() + parsed.data.advance_minutes * 60 * 1000);
      }

      const result = await processDailySocialTimers(db, {
        now: effectiveNow,
        clientId: clientScope,
        approvalId: parsed.data.approval_id
      });

      return { ok: true, ...result };
    }
  );
}
