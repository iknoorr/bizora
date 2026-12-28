import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { recordApprovalDecision } from "../services/approval-engine.js";
import { normalizePhoneDigits, parseWhatsAppApprovalReply } from "../services/whatsapp-approvals.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const SavePhoneSchema = z.object({
  client_id: z.string().optional(),
  whatsapp_number: z.string().trim().min(8).max(24)
});

const SimulateReplySchema = z.object({
  approval_id: z.string().trim().min(3),
  reply_text: z.string().trim().min(1).max(1000)
});

export async function registerWhatsAppRoutes(app: FastifyInstance): Promise<void> {
  // 1. GET /api/whatsapp/messages — list WhatsApp approval messages (tenant-locked for clients)
  app.get(
    "/api/whatsapp/messages",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };

      const isInternal = user.role === "founder" || user.role === "handler";
      const scopedClientId = isInternal
        ? q.client_id && q.client_id !== "all"
          ? q.client_id.trim()
          : null
        : user.clientId || null;

      if (!isInternal && !scopedClientId) {
        return reply.status(400).send({ ok: false, error: "Missing client scope." });
      }

      const filter: Record<string, unknown> = { channel: "whatsapp_test" };
      if (scopedClientId) {
        filter.client_id = scopedClientId;
      }
      if (!isInternal) {
        filter.recipient_role = "client_owner";
      }

      const [messages, clientDoc] = await Promise.all([
        db.collection(COLLECTIONS.notifications).find(filter).sort({ created_at: -1 }).limit(40).toArray(),
        scopedClientId
          ? db.collection(COLLECTIONS.clients).findOne({ _id: scopedClientId as never })
          : null
      ]);

      return {
        ok: true,
        deliveryMode: config.status.whatsappConfigured ? "meta_cloud_api" : "whatsapp_test",
        whatsappConfigured: config.status.whatsappConfigured,
        whatsappNumber: clientDoc?.whatsapp_number ? String(clientDoc.whatsapp_number) : "",
        messages: messages.map((m) => ({
          id: String(m._id),
          client_id: String(m.client_id || ""),
          direction: String(m.direction || "outbound"),
          recipient_role: String(m.recipient_role || "client_owner"),
          title: String(m.title || ""),
          body: String(m.body || ""),
          approval_id: m.whatsapp_payload?.approval_id || null,
          business_name: m.whatsapp_payload?.business_name || null,
          to_phone: m.whatsapp_payload?.to_phone || null,
          platform: m.whatsapp_payload?.platform || null,
          message_type: m.whatsapp_payload?.message_type || null,
          delivery_mode: m.whatsapp_payload?.delivery_mode || "whatsapp_test",
          provider_message_id: m.whatsapp_payload?.provider_message_id || null,
          quick_actions: Array.isArray(m.whatsapp_payload?.quick_actions) ? m.whatsapp_payload.quick_actions : [],
          created_at: m.created_at
        }))
      };
    }
  );

  // 2. POST /api/whatsapp/number — save/update client WhatsApp phone number for live approval delivery
  app.post(
    "/api/whatsapp/number",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = SavePhoneSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Enter a valid WhatsApp number (e.g., +919876543210)." });
      }

      const clientId =
        user.role === "founder" || user.role === "handler"
          ? parsed.data.client_id?.trim() || "cli_aarav_textiles"
          : user.clientId;
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const digits = normalizePhoneDigits(parsed.data.whatsapp_number);
      if (digits.length < 10) {
        return reply.status(400).send({ ok: false, error: "WhatsApp number must have at least 10 digits." });
      }

      const formatted = parsed.data.whatsapp_number.startsWith("+")
        ? parsed.data.whatsapp_number
        : `+${digits}`;

      await db.collection(COLLECTIONS.clients).updateOne(
        { _id: clientId as never },
        { $set: { whatsapp_number: formatted, whatsapp_digits: digits, updated_at: new Date() } }
      );

      return { ok: true, client_id: clientId, whatsapp_number: formatted };
    }
  );

  // 3. POST /api/whatsapp/simulate-reply — process a WhatsApp reply ("APPROVE" / "REJECT <reason>") through the live approval engine
  app.post(
    "/api/whatsapp/simulate-reply",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = SimulateReplySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Missing approval_id or reply_text." });
      }

      const approval = await db
        .collection(COLLECTIONS.approvals)
        .findOne({ _id: parsed.data.approval_id as never });
      if (!approval) {
        return reply.status(404).send({ ok: false, error: "Approval not found." });
      }
      if (user.role === "client_owner" && String(approval.client_id) !== String(user.clientId)) {
        return reply.status(403).send({ ok: false, error: "Forbidden: cannot reply to another client's WhatsApp approval." });
      }

      const interpreted = parseWhatsAppApprovalReply(parsed.data.reply_text);
      if (!interpreted.decision) {
        return reply.status(400).send({
          ok: false,
          error: 'Unrecognized WhatsApp reply. Reply with "APPROVE" or "REJECT <your feedback>".'
        });
      }

      // Log inbound WhatsApp message
      const now = new Date();
      const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: approval.client_id as never });
      await db.collection(COLLECTIONS.notifications).insertOne({
        _id: `wa_in_${crypto.randomBytes(6).toString("hex")}` as never,
        client_id: String(approval.client_id),
        recipient_user_id: user.sub,
        recipient_role: "client_owner",
        channel: "whatsapp_test",
        direction: "inbound",
        severity: "info",
        title: `WhatsApp Reply (${user.name})`,
        body: parsed.data.reply_text,
        dedupe_key: null,
        whatsapp_payload: {
          approval_id: parsed.data.approval_id,
          business_name: String(clientDoc?.display_name || approval.client_id),
          to_phone: String(clientDoc?.whatsapp_number || "+91-90000-00001 (Test Mode)"),
          message_type: "inbound_reply",
          delivery_mode: config.status.whatsappConfigured ? "meta_cloud_api" : "whatsapp_test",
          quick_actions: []
        },
        read_at: now,
        created_at: now
      });

      const decisionResult = await recordApprovalDecision(db, {
        approvalId: parsed.data.approval_id,
        actorUserId: user.sub,
        actorRole: user.role,
        decision: interpreted.decision,
        comment: interpreted.comment
      });

      if (!decisionResult.ok) {
        return reply.status(decisionResult.status).send({ ok: false, error: decisionResult.error });
      }

      return {
        ok: true,
        parsedDecision: interpreted.decision,
        comment: interpreted.comment,
        approval: decisionResult.approval,
        draft: decisionResult.draft
      };
    }
  );

  // 4. GET /api/webhooks/whatsapp — Meta WhatsApp Cloud API webhook verification challenge
  app.get("/api/webhooks/whatsapp", async (req, reply) => {
    const q = (req.query || {}) as {
      "hub.mode"?: string;
      "hub.verify_token"?: string;
      "hub.challenge"?: string;
    };
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === config.whatsappVerifyToken) {
      return reply.status(200).send(q["hub.challenge"] || "OK");
    }
    return reply.status(403).send("Invalid verify token");
  });

  // 5. POST /api/webhooks/whatsapp — Live Meta WhatsApp Cloud API inbound reply receiver
  app.post("/api/webhooks/whatsapp", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(200).send({ ok: true });

    const body = (req.body || {}) as {
      entry?: Array<{
        changes?: Array<{
          value?: {
            messages?: Array<{ from?: string; text?: { body?: string } }>;
          };
        }>;
      }>;
    };

    const incoming = body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    const fromDigits = normalizePhoneDigits(incoming?.from || "");
    const textBody = incoming?.text?.body?.trim() || "";

    if (fromDigits && textBody) {
      const interpreted = parseWhatsAppApprovalReply(textBody);
      if (interpreted.decision) {
        // Match client by saved whatsapp_digits (last 10 digits)
        const last10 = fromDigits.slice(-10);
        const clientDoc = await db
          .collection(COLLECTIONS.clients)
          .findOne({ whatsapp_digits: { $regex: `${last10}$` } });

        if (clientDoc) {
          const latestPending = await db
            .collection(COLLECTIONS.approvals)
            .findOne(
              {
                client_id: String(clientDoc._id),
                final_outcome: "pending",
                client_decision: "pending"
              },
              { sort: { sent_at: -1 } }
            );

          if (latestPending) {
            await recordApprovalDecision(db, {
              approvalId: String(latestPending._id),
              actorUserId: `whatsapp:${fromDigits}`,
              actorRole: "client_owner",
              decision: interpreted.decision,
              comment: interpreted.comment
            });
          }
        }
      }
    }

    return reply.status(200).send({ ok: true });
  });
}
