import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb, TenantRepository } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import {
  enqueueSocialJob,
  executeSocialJobById,
  normalizeSocialChannel,
  processNextQueuedSocialJob
} from "../ai/social-chain.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const RunSocialAgentSchema = z.object({
  client_id: z.string().optional(),
  platform: z.string().trim().min(2).max(40).default("Instagram"),
  format: z.string().trim().max(80).optional(),
  topic: z.string().trim().max(200).optional(),
  sku: z.string().trim().max(60).optional(),
  scheduled_for: z.string().optional(),
  notes: z.string().trim().max(1000).optional(),
  run_now: z.boolean().default(true),
  auto_dispatch: z.boolean().default(true)
});

const CreateTrendSchema = z.object({
  client_id: z.string().optional(),
  topic: z.string().trim().min(2).max(160),
  notes: z.string().trim().max(600).optional().default(""),
  valid_days: z.number().int().min(1).max(90).optional().default(14)
});

function resolveClientScope(user: SessionUser, requested?: string): string | null {
  if (user.role === "founder" || user.role === "handler") {
    return (requested && requested.trim()) || "cli_aarav_textiles";
  }
  return user.clientId || null;
}

export async function registerSocialChainRoutes(app: FastifyInstance): Promise<void> {
  // 1. POST /api/agents/social/run — Enqueue (+ optionally execute immediately) the full Social Agent Chain
  app.post(
    "/api/agents/social/run",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = RunSocialAgentSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid social agent request"
        });
      }

      const channel = normalizeSocialChannel(parsed.data.platform);
      if (!channel) {
        return reply.status(400).send({ ok: false, error: `Unsupported social platform: ${parsed.data.platform}` });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const origin = user.role === "founder" ? "founder" : user.role === "handler" ? "handler" : "client";
      const enqueued = await enqueueSocialJob(db, {
        clientId,
        origin,
        requestedBy: user.sub,
        platform: channel,
        format: parsed.data.format,
        topic: parsed.data.topic,
        sku: parsed.data.sku,
        scheduledFor: parsed.data.scheduled_for,
        notes: parsed.data.notes,
        autoDispatch: parsed.data.auto_dispatch
      });

      if (!enqueued.ok) {
        return reply.status(enqueued.status).send({ ok: false, error: enqueued.error });
      }

      if (!parsed.data.run_now) {
        return reply.status(201).send({
          ok: true,
          queued_only: true,
          job: enqueued.job
        });
      }

      const executed = await executeSocialJobById(db, String(enqueued.job._id));
      if (!executed.ok) {
        return reply.status(executed.status).send({ ok: false, error: executed.error });
      }

      return reply.status(201).send({
        ok: true,
        queued_only: false,
        executionMode: executed.executionMode,
        job: executed.job,
        draft: executed.draft,
        approval: executed.approval,
        trace: executed.trace
      });
    }
  );

  // 2. POST /api/agents/orchestrator/process-next — Pop highest-priority queued job (High first, then FIFO)
  app.post(
    "/api/agents/orchestrator/process-next",
    { preHandler: requireAuth(["handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const body = (req.body || {}) as { client_id?: string };

      const res = await processNextQueuedSocialJob(db, {
        clientId: body.client_id && body.client_id !== "all" ? body.client_id.trim() : undefined
      });
      if (!res.ok) {
        return reply.status(res.status).send({ ok: false, error: res.error });
      }
      return res;
    }
  );

  // 3. GET /api/agents/jobs — List recent orchestrator jobs (strictly tenant-locked for clients)
  app.get(
    "/api/agents/jobs",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };

      const isInternal = user.role === "founder" || user.role === "handler";
      const filter: Record<string, unknown> = {};
      if (!isInternal) {
        if (!user.clientId) return reply.status(400).send({ ok: false, error: "Missing client scope." });
        filter.client_id = user.clientId;
      } else if (q.client_id && q.client_id !== "all") {
        filter.client_id = q.client_id.trim();
      }

      const jobs = await db
        .collection(COLLECTIONS.jobs)
        .find(filter)
        .sort({ priority_weight: -1, created_at: -1 })
        .limit(40)
        .toArray();

      return { ok: true, jobs };
    }
  );

  // 4. GET / POST /api/trends — Handler-typed trends for Trend Researcher (PRD §8 Prototype Limits)
  app.get(
    "/api/trends",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const repo = TenantRepository.forClient(db, clientId);
      const trends = await repo.find(COLLECTIONS.trends, {}, { sort: { created_at: -1 }, limit: 20 });
      return { ok: true, client_id: clientId, trends };
    }
  );

  app.post(
    "/api/trends",
    { preHandler: requireAuth(["handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = CreateTrendSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: parsed.error.issues[0]?.message || "Invalid trend" });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const now = new Date();
      const doc = {
        _id: `trd_${crypto.randomBytes(6).toString("hex")}` as never,
        client_id: clientId,
        topic: parsed.data.topic,
        source: "handler_manual",
        notes: parsed.data.notes,
        entered_by: user.sub,
        valid_until: new Date(now.getTime() + parsed.data.valid_days * 24 * 60 * 60 * 1000),
        created_at: now
      };
      await db.collection(COLLECTIONS.trends).insertOne(doc);
      return reply.status(201).send({ ok: true, trend: doc });
    }
  );

  // 5. GET /api/calendar — Live Content Calendar items from MongoDB `drafts` + `approvals`
  app.get(
    "/api/calendar",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const repo = TenantRepository.forClient(db, clientId);
      const [drafts, approvals] = await Promise.all([
        repo.find(COLLECTIONS.drafts, { deliverable_type: "social_post" }, { sort: { created_at: -1 }, limit: 100 }),
        repo.find(COLLECTIONS.approvals, { rule_type: "daily_social" }, { sort: { created_at: -1 }, limit: 100 })
      ]);

      const aprByDraft = new Map(approvals.map((a) => [String(a.draft_id), a]));

      const posts = drafts.map((d) => {
        const apr = aprByDraft.get(String(d._id));
        const sched = new Date(String(d.scheduled_for || d.created_at || new Date()));
        const isoDate = isNaN(sched.getTime()) ? new Date().toISOString().slice(0, 10) : sched.toISOString().slice(0, 10);
        const timeStr = isNaN(sched.getTime())
          ? "11:00 AM"
          : sched.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

        const outcome = String(apr?.final_outcome || d.status || "pending");
        const statusLabel =
          outcome === "published"
            ? "Published"
            : outcome === "stopped"
              ? "Revision Needed"
              : outcome === "held"
                ? "Held"
                : "Pending Approval";

        return {
          id: String(d._id),
          approval_id: apr ? String(apr._id) : null,
          date: isoDate,
          time: timeStr,
          title: String(d.title || "Untitled Post"),
          platform: String(d.platform || "Instagram"),
          type: String(d.format || "Social Post"),
          status: statusLabel,
          final_outcome: outcome,
          thumb: (Array.isArray(d.media_urls) && d.media_urls[0]) || "../assets/boutique-creative.png",
          assignee: String(d.created_by || "Bizora Social Agent").replace(/^agent:/, "AI Agent: "),
          caption: String(d.content || "")
        };
      });

      return { ok: true, client_id: clientId, posts };
    }
  );
}
