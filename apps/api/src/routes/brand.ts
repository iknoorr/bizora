import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { runBrandAgentChain } from "../ai/brand-chain.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const BrandGenerateSchema = z.object({
  client_id: z.string().optional(),
  mode: z.enum(["logo", "brand_kit"]).default("logo"),
  direction: z.string().trim().max(800).optional()
});

function resolveClientScope(user: SessionUser, requested?: string): string | null {
  if (user.role === "founder" || user.role === "handler") {
    return (requested && requested.trim()) || user.clientId || "cli_aarav_textiles";
  }
  return user.clientId || null;
}

export async function registerBrandRoutes(app: FastifyInstance): Promise<void> {
  // 1. Trigger Brand / Logo Agents (PRD §7: Logo = 3 SVG options, max 4 rounds; Brand Kit = max 2 rounds; Client approves)
  app.post(
    "/api/brand/generate",
    { preHandler: requireAuth(["handler", "founder", "client_owner"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = BrandGenerateSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid brand generation payload."
        });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await runBrandAgentChain(db, {
        clientId,
        mode: parsed.data.mode,
        direction: parsed.data.direction,
        actorUserId: user.sub,
        actorRole: user.role,
        autoDispatch: true
      });

      if (!result.ok) {
        return reply.status(result.status).send({ ok: false, error: result.error });
      }
      return reply.status(201).send(result);
    }
  );

  // 2. Get Brand & Logo Status (rounds used, published SVG logo, published Brand Kit)
  app.get(
    "/api/brand/status",
    { preHandler: requireAuth(["handler", "founder", "client_owner", "client_staff"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const [clientDoc, logoRounds, brandKitRounds] = await Promise.all([
        db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
        db.collection(COLLECTIONS.drafts).countDocuments({ client_id: clientId, deliverable_type: "logo" }),
        db.collection(COLLECTIONS.drafts).countDocuments({ client_id: clientId, deliverable_type: "brand_kit" })
      ]);

      return {
        ok: true,
        client_id: clientId,
        business_name: String(clientDoc?.display_name || clientId),
        logo_rounds_used: logoRounds,
        logo_max_rounds: 4,
        brand_kit_rounds_used: brandKitRounds,
        brand_kit_max_rounds: 2,
        published_logo: clientDoc?.published_logo || null,
        published_brand_kit: clientDoc?.published_brand_kit || null
      };
    }
  );
}
