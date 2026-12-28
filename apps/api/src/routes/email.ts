import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { recordApprovalDecision } from "../services/approval-engine.js";
import {
  getActiveEmailDeliveryMode,
  resolveApprovalRecipientEmail,
  sendApprovalEmail,
  verifyEmailActionToken
} from "../services/email-approvals.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const SaveEmailSchema = z.object({
  client_id: z.string().optional(),
  approval_email: z.string().trim().email("Enter a valid email address (e.g., name@gmail.com).")
});

const EmailActionReplySchema = z.object({
  approval_id: z.string().trim().min(3),
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().trim().max(1000).optional()
});

const TestEmailSchema = z.object({
  client_id: z.string().optional(),
  to_email: z.string().trim().email().optional()
});

function renderEmailActionConfirmationPage(params: {
  ok: boolean;
  heading: string;
  detail: string;
  portalHref: string;
}): string {
  const accent = params.ok ? "#3D6B52" : "#963D1D";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bizora — Email Approval Confirmation</title>
</head>
<body style="margin:0;background:#FAF7F2;color:#292521;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;">
  <div style="max-width:480px;width:100%;background:#FFFFFF;border:1px solid #DED3C7;border-radius:14px;padding:32px;box-shadow:0 6px 24px rgba(41,37,33,0.06);text-align:center;">
    <div style="display:inline-block;padding:6px 14px;border-radius:999px;background:#F0E9DF;color:${accent};font-size:12px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;">Bizora Approvals</div>
    <h1 style="margin:16px 0 10px;font-size:22px;color:#292521;">${params.heading}</h1>
    <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:#5C534B;">${params.detail}</p>
    <a href="${params.portalHref}" style="display:inline-block;background:#963D1D;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:8px;">Open Approvals Dashboard →</a>
  </div>
</body>
</html>`;
}

export async function registerEmailRoutes(app: FastifyInstance): Promise<void> {
  // 1. GET /api/email/messages — list Email approval dispatches (tenant-locked for clients)
  app.get(
    "/api/email/messages",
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

      const filter: Record<string, unknown> = { channel: "email_approval" };
      if (scopedClientId) filter.client_id = scopedClientId;
      if (!isInternal) filter.recipient_role = "client_owner";

      const [messages, resolvedRecipient] = await Promise.all([
        db.collection(COLLECTIONS.notifications).find(filter).sort({ created_at: -1 }).limit(40).toArray(),
        scopedClientId ? resolveApprovalRecipientEmail(db, scopedClientId, "client_owner") : null
      ]);

      return {
        ok: true,
        deliveryMode: getActiveEmailDeliveryMode(),
        emailConfigured: config.status.emailConfigured,
        smtpConfigured: config.status.smtpConfigured,
        resendConfigured: config.status.resendConfigured,
        approvalEmail: resolvedRecipient?.toEmail || "",
        messages: messages.map((m) => ({
          id: String(m._id),
          client_id: String(m.client_id || ""),
          direction: String(m.direction || "outbound"),
          recipient_role: String(m.recipient_role || "client_owner"),
          title: String(m.title || ""),
          body: String(m.body || ""),
          approval_id: m.email_payload?.approval_id || null,
          business_name: m.email_payload?.business_name || null,
          to_email: m.email_payload?.to_email || null,
          platform: m.email_payload?.platform || null,
          message_type: m.email_payload?.message_type || null,
          delivery_mode: m.email_payload?.delivery_mode || "email_test",
          provider_message_id: m.email_payload?.provider_message_id || null,
          provider_error: m.email_payload?.provider_error || null,
          approve_url: m.email_payload?.approve_url || null,
          reject_url: m.email_payload?.reject_url || null,
          quick_actions: Array.isArray(m.email_payload?.quick_actions) ? m.email_payload.quick_actions : [],
          created_at: m.created_at
        }))
      };
    }
  );

  // 2. POST /api/email/address — save/update client's approval notification email address
  app.post(
    "/api/email/address",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = SaveEmailSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Enter a valid email address."
        });
      }

      const clientId =
        user.role === "founder" || user.role === "handler"
          ? parsed.data.client_id?.trim() || "cli_aarav_textiles"
          : user.clientId;
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const cleanEmail = parsed.data.approval_email.toLowerCase();
      await db.collection(COLLECTIONS.clients).updateOne(
        { _id: clientId as never },
        { $set: { approval_email: cleanEmail, updated_at: new Date() } }
      );

      return { ok: true, client_id: clientId, approval_email: cleanEmail };
    }
  );

  // 3. POST /api/email/test-send — send a live test email to verify Gmail SMTP / Resend delivery
  app.post(
    "/api/email/test-send",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = TestEmailSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Invalid test email address." });
      }

      const clientId =
        user.role === "founder" || user.role === "handler"
          ? parsed.data.client_id?.trim() || "cli_aarav_textiles"
          : user.clientId;
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const result = await sendApprovalEmail(db, {
        clientId,
        approvalId: `test_${crypto.randomBytes(4).toString("hex")}`,
        recipientRole: "client_owner",
        messageType: "test_email",
        platform: "Bizora",
        title: "Test Email Connected Successfully",
        body: "Your Bizora approval email notifications are connected! Every new post, 3-hour reminder, and publish alert will arrive right in this inbox with 1-click Approve and Request Changes buttons.",
        overrideToEmail: parsed.data.to_email
      });

      return { ok: true, ...result };
    }
  );

  // 4. GET /api/email/action?token=... — 1-click Approve / Request Changes link clicked straight from an email inbox!
  app.get("/api/email/action", async (req, reply) => {
    const db = getDb();
    if (!db) {
      return reply
        .status(503)
        .type("text/html")
        .send(
          renderEmailActionConfirmationPage({
            ok: false,
            heading: "Service Temporarily Unavailable",
            detail: "Bizora could not connect to the database. Please try again in a moment.",
            portalHref: "/client-portal/Approvals.html"
          })
        );
    }

    const q = (req.query || {}) as { token?: string };
    const payload = q.token ? verifyEmailActionToken(q.token) : null;
    if (!payload) {
      return reply
        .status(400)
        .type("text/html")
        .send(
          renderEmailActionConfirmationPage({
            ok: false,
            heading: "Invalid or Expired Approval Link",
            detail: "This email approval link is invalid or has expired. Please open your Bizora Approvals portal to review the post.",
            portalHref: "/client-portal/Approvals.html"
          })
        );
    }

    const portalHref =
      payload.actorRole === "handler" || payload.actorRole === "founder"
        ? "/internal-portal/InternalApprovals.html"
        : "/client-portal/Approvals.html";

    const result = await recordApprovalDecision(db, {
      approvalId: payload.approvalId,
      actorUserId: `email_link:${payload.actorRole}`,
      actorRole: payload.actorRole,
      decision: payload.decision,
      comment: payload.decision === "rejected" ? "Changes requested via 1-click Email button." : null
    });

    if (!result.ok) {
      return reply
        .status(400)
        .type("text/html")
        .send(
          renderEmailActionConfirmationPage({
            ok: false,
            heading: "Approval Already Processed",
            detail: result.error || "This deliverable has already been finalized.",
            portalHref
          })
        );
    }

    const title = String(result.draft?.title || "Your post");
    const outcome = String(result.approval?.final_outcome || "pending");
    const heading =
      payload.decision === "approved"
        ? outcome === "published"
          ? "✓ Approved & Published!"
          : "✓ Your Approval Was Recorded"
        : "✕ Stopped — Changes Requested";

    const detail =
      payload.decision === "approved"
        ? outcome === "published"
          ? `"${title}" is now approved by both parties and marked Published in Bizora.`
          : `"${title}" has your approval! Your Bizora Handler has been notified (30-minute auto-publish window started).`
        : `"${title}" has been stopped and sent back to your Bizora team for revisions.`;

    return reply
      .status(200)
      .type("text/html")
      .send(renderEmailActionConfirmationPage({ ok: true, heading, detail, portalHref }));
  });

  // 5. POST /api/email/action-reply — in-app quick Approve / Reject button on the Email Approval Alerts panel
  app.post(
    "/api/email/action-reply",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = EmailActionReplySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Missing approval_id or decision." });
      }

      const approval = await db
        .collection(COLLECTIONS.approvals)
        .findOne({ _id: parsed.data.approval_id as never });
      if (!approval) {
        return reply.status(404).send({ ok: false, error: "Approval not found." });
      }
      if (user.role === "client_owner" && String(approval.client_id) !== String(user.clientId)) {
        return reply.status(403).send({ ok: false, error: "Forbidden: cannot act on another client's approval." });
      }

      const result = await recordApprovalDecision(db, {
        approvalId: parsed.data.approval_id,
        actorUserId: user.sub,
        actorRole: user.role === "client_owner" ? "client_owner" : user.role,
        decision: parsed.data.decision,
        comment:
          parsed.data.decision === "rejected"
            ? parsed.data.comment || "Changes requested via Email approval action."
            : null
      });

      if (!result.ok) {
        return reply.status(400).send({ ok: false, error: result.error });
      }

      const now = new Date();
      const recipientInfo = await resolveApprovalRecipientEmail(db, String(approval.client_id), "client_owner");
      await db.collection(COLLECTIONS.notifications).insertOne({
        _id: `eml_act_${crypto.randomBytes(6).toString("hex")}` as never,
        client_id: String(approval.client_id),
        recipient_user_id: user.sub,
        recipient_role: "client_owner",
        channel: "email_approval",
        direction: "inbound",
        severity: "info",
        title: `Email Action (${user.name})`,
        body:
          parsed.data.decision === "approved"
            ? "Clicked ✓ Approve via Email"
            : `Clicked ✕ Request Changes: ${parsed.data.comment || "Changes requested"}`,
        dedupe_key: null,
        email_payload: {
          approval_id: parsed.data.approval_id,
          business_name: recipientInfo.businessName,
          to_email: recipientInfo.toEmail,
          message_type: "email_action",
          delivery_mode: getActiveEmailDeliveryMode(),
          quick_actions: []
        },
        read_at: now,
        created_at: now
      });

      return { ok: true, approval: result.approval, draft: result.draft };
    }
  );
}
