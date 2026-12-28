import type { FastifyInstance, FastifyRequest } from "fastify";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import {
  clearSampleDataset,
  getSampleDatasetStatus,
  load90DayTextileSampleDataset
} from "../services/sample-dataset.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

function resolveClientScope(user: SessionUser, requestedClientId?: string): string | null {
  if (user.role === "founder" || user.role === "handler") {
    return (requestedClientId && requestedClientId.trim()) || user.clientId || "cli_aarav_textiles";
  }
  return user.clientId || null;
}

export async function registerSampleDataRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/sample-data/status — inspect whether Stage 3 90-day sample dataset is loaded
  app.get(
    "/api/sample-data/status",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const summary = await getSampleDatasetStatus(db, clientId);
      return {
        ok: true,
        meta: { is_sample_data: summary.loaded },
        ...summary
      };
    }
  );

  // POST /api/sample-data/load — idempotently load 90-day anonymized textile sample dataset
  app.post(
    "/api/sample-data/load",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const body = (req.body || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, body.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const summary = await load90DayTextileSampleDataset(db, clientId, user.sub);
      return reply.status(201).send({
        ok: true,
        meta: { is_sample_data: true },
        message: "90-day anonymized textile sample dataset loaded cleanly (clearly marked as Sample Data).",
        ...summary
      });
    }
  );

  // DELETE /api/sample-data/clear — remove ONLY Stage 3 sample batch docs, preserving real user records
  app.delete(
    "/api/sample-data/clear",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const body = (req.body || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, body.client_id || q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await clearSampleDataset(db, clientId);
      const summary = await getSampleDatasetStatus(db, clientId);
      return {
        ok: true,
        meta: { is_sample_data: summary.loaded },
        deletedCount: result.deletedCount,
        message: "Sample dataset cleared. Your real SKUs and manually entered shop bills were preserved.",
        ...summary
      };
    }
  );
}
