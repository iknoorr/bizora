import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb, TenantRepository } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { BriefInputSchema, processClientBrief, searchScopedRag } from "../ai/context-generator.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const RagQuerySchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(5).optional().default(5),
  client_id: z.string().optional()
});

export async function registerBriefRoutes(app: FastifyInstance): Promise<void> {
  // Submit Business Brief -> runs Context Generator (Brief Reader + Gap Finder) + Scoped RAG ingestion
  app.post(
    "/api/briefs",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const rawBody = (req.body || {}) as Record<string, unknown>;
      const parsed = BriefInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid brief submission",
          issues: parsed.error.issues
        });
      }

      // Strictly enforce server session client_id for client owners (ignore any body client_id!)
      const targetClientId =
        user.role === "founder" || user.role === "handler"
          ? (typeof rawBody.client_id === "string" && rawBody.client_id.trim()) || "cli_aarav_textiles"
          : user.clientId;

      if (!targetClientId) {
        return reply.status(400).send({ ok: false, error: "No client account associated with session." });
      }

      const result = await processClientBrief(db, {
        clientId: targetClientId,
        submittedBy: user.sub,
        input: parsed.data
      });

      await db.collection(COLLECTIONS.auditLog).insertOne({
        client_id: targetClientId,
        actor_user_id: user.sub,
        actor_role: user.role,
        action: "brief.submitted",
        resource_type: "context_version",
        resource_id: String(result.contextVersion._id),
        diff_summary: `v${result.contextVersion.version_no} (${result.contextVersion.gaps.length} gaps marked)`,
        created_at: new Date()
      });

      return reply.status(201).send({ ok: true, ...result });
    }
  );

  // Get active Client Context File (structured profile + gaps marked + version history)
  app.get(
    "/api/briefs/current",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };

      const targetClientId =
        user.role === "founder" || user.role === "handler"
          ? (q.client_id && q.client_id.trim()) || "cli_aarav_textiles"
          : user.clientId;

      if (!targetClientId) {
        return reply.status(400).send({ ok: false, error: "Missing client_id." });
      }

      const repo = TenantRepository.forClient(db, targetClientId);
      const [activeContext, versions, chunkCount] = await Promise.all([
        repo.findOne(COLLECTIONS.contextVersions, { is_active: true }),
        repo.find(COLLECTIONS.contextVersions, {}, { sort: { version_no: -1 }, limit: 10 }),
        repo.count(COLLECTIONS.knowledgeChunks, { scope: "client" })
      ]);

      return {
        ok: true,
        client_id: targetClientId,
        activeContext,
        versionCount: versions.length,
        chunkCount
      };
    }
  );

  // Scoped RAG Search (hard-capped at 5 passages, strictly isolated to client_id)
  app.post(
    "/api/rag/search",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = RagQuerySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Enter a search query." });
      }

      const targetClientId =
        user.role === "founder" || user.role === "handler"
          ? parsed.data.client_id || "cli_aarav_textiles"
          : user.clientId;

      if (!targetClientId) {
        return reply.status(400).send({ ok: false, error: "Missing client_id." });
      }

      const results = await searchScopedRag(db, targetClientId, parsed.data.query, parsed.data.limit);
      return { ok: true, ...results };
    }
  );
}
