import crypto from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import type { Db } from "mongodb";
import { COLLECTIONS, type Role } from "@bizora/shared";
import { config } from "../config.js";

export type EmailApprovalMessageType =
  | "approval_request"
  | "reminder_3h"
  | "handler_reminder_30m"
  | "published_notice"
  | "stopped_notice"
  | "held_notice"
  | "test_email"
  | "email_action";

export type EmailDeliveryMode = "gmail_smtp" | "resend_api" | "email_test";

export interface SendApprovalEmailInput {
  clientId: string;
  approvalId: string;
  recipientRole: Role;
  messageType: EmailApprovalMessageType;
  title: string;
  body: string;
  platform?: string;
  dedupeKey?: string;
  overrideToEmail?: string;
}

export interface EmailActionTokenPayload {
  approvalId: string;
  clientId: string;
  actorRole: Role;
  decision: "approved" | "rejected";
  exp: number;
}

function getActionSecret(): string {
  return config.jwtSecret || "bizora-local-dev-secret-change-in-env";
}

export function getActiveEmailDeliveryMode(): EmailDeliveryMode {
  if (config.status.smtpConfigured) return "gmail_smtp";
  if (config.status.resendConfigured) return "resend_api";
  return "email_test";
}

/**
 * Create a tamper-proof HMAC-SHA256 signed link token for 1-click Approve / Reject inside emails.
 */
export function signEmailActionToken(payload: Omit<EmailActionTokenPayload, "exp">): string {
  const full: EmailActionTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60 // valid 7 days
  };
  const encoded = Buffer.from(JSON.stringify(full)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getActionSecret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyEmailActionToken(token: string): EmailActionTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = crypto
    .createHmac("sha256", getActionSecret())
    .update(encoded)
    .digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8")) as EmailActionTokenPayload;
    if (!parsed.approvalId || !parsed.decision || typeof parsed.exp !== "number") return null;
    if (Math.floor(Date.now() / 1000) > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function resolveApprovalRecipientEmail(
  db: Db,
  clientId: string,
  recipientRole: Role,
  overrideToEmail?: string
): Promise<{ businessName: string; toEmail: string }> {
  const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
  const businessName = String(clientDoc?.display_name || clientId);

  if (overrideToEmail && overrideToEmail.includes("@")) {
    return { businessName, toEmail: overrideToEmail.trim() };
  }

  if (recipientRole === "handler" || recipientRole === "founder") {
    const envEmail = process.env.BIZORA_HANDLER_EMAIL?.trim();
    if (envEmail) return { businessName, toEmail: envEmail };
    const internalUser = await db.collection(COLLECTIONS.users).findOne({ role: recipientRole });
    return {
      businessName,
      toEmail: String(internalUser?.email || "founder@bizora.in")
    };
  }

  const savedApprovalEmail = clientDoc?.approval_email ? String(clientDoc.approval_email).trim() : "";
  if (savedApprovalEmail && savedApprovalEmail.includes("@")) {
    return { businessName, toEmail: savedApprovalEmail };
  }

  // Fall back cleanly to the Client Owner's real login email in MongoDB
  const ownerUser = await db
    .collection(COLLECTIONS.users)
    .findOne({ client_id: clientId, role: "client_owner" });

  return {
    businessName,
    toEmail: String(ownerUser?.email || "owner@bizora.in")
  };
}

function buildApprovalEmailHtml(params: {
  businessName: string;
  platform: string;
  title: string;
  body: string;
  approveUrl?: string;
  rejectUrl?: string;
  portalUrl: string;
}): string {
  const buttonsHtml =
    params.approveUrl && params.rejectUrl
      ? `
      <div style="margin:24px 0 16px;">
        <a href="${params.approveUrl}" style="display:inline-block;background:#3D6B52;color:#FFFFFF;text-decoration:none;font-weight:700;font-size:14px;padding:12px 22px;border-radius:8px;margin-right:10px;">
          ✓ Approve &amp; Publish
        </a>
        <a href="${params.rejectUrl}" style="display:inline-block;background:#FAF7F2;color:#963D1D;border:1.5px solid #963D1D;text-decoration:none;font-weight:700;font-size:14px;padding:11px 20px;border-radius:8px;">
          ✕ Request Changes
        </a>
      </div>`
      : "";

  return `
  <div style="background:#FAF7F2;padding:28px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#292521;">
    <div style="max-width:580px;margin:0 auto;background:#FFFFFF;border:1px solid #DED3C7;border-radius:12px;overflow:hidden;">
      <div style="background:#963D1D;padding:18px 24px;color:#FFFFFF;">
        <div style="font-size:12px;letter-spacing:1.2px;text-transform:uppercase;opacity:0.9;">BIZORA APPROVALS</div>
        <div style="font-size:19px;font-weight:700;margin-top:4px;">${escapeHtml(params.businessName)} • ${escapeHtml(params.platform)}</div>
      </div>
      <div style="padding:24px;">
        <h2 style="margin:0 0 12px;font-size:18px;color:#292521;">${escapeHtml(params.title)}</h2>
        <div style="background:#FAF7F2;border:1px solid #DED3C7;border-radius:8px;padding:16px;font-size:14px;line-height:1.6;white-space:pre-wrap;color:#292521;">${escapeHtml(params.body)}</div>
        ${buttonsHtml}
        <p style="margin:18px 0 0;font-size:12px;color:#5C534B;">
          You can also review, edit, or leave detailed feedback inside your <a href="${params.portalUrl}" style="color:#963D1D;font-weight:600;">Bizora Approvals Portal</a>.
        </p>
      </div>
    </div>
  </div>`;
}

let cachedTransporter: Transporter | null = null;
function getSmtpTransporter(): Transporter {
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpPort === 465,
      auth: {
        user: config.smtpUser,
        pass: config.smtpPass
      }
    });
  }
  return cachedTransporter;
}

/**
 * Send an approval alert, reminder, or status notice via Email.
 * - Uses Gmail SMTP automatically when GMAIL_USER + GMAIL_APP_PASSWORD (or SMTP_USER + SMTP_PASS) are set.
 * - Uses Resend API automatically when RESEND_API_KEY is set.
 * - Otherwise stores the exact email + 1-click Approve/Reject links in Email Test Outbox (`notifications`, channel: "email_approval").
 */
export async function sendApprovalEmail(
  db: Db,
  input: SendApprovalEmailInput
): Promise<{
  sent: boolean;
  deliveryMode: EmailDeliveryMode;
  toEmail: string;
  id?: string;
  providerError?: string | null;
}> {
  const now = new Date();
  const col = db.collection(COLLECTIONS.notifications);

  if (input.dedupeKey) {
    const existing = await col.findOne({ dedupe_key: input.dedupeKey });
    if (existing) {
      return {
        sent: false,
        deliveryMode: (existing.email_payload?.delivery_mode as EmailDeliveryMode) || "email_test",
        toEmail: String(existing.email_payload?.to_email || ""),
        id: String(existing._id)
      };
    }
  }

  const { businessName, toEmail } = await resolveApprovalRecipientEmail(
    db,
    input.clientId,
    input.recipientRole,
    input.overrideToEmail
  );

  const isActionable =
    input.messageType === "approval_request" ||
    input.messageType === "reminder_3h" ||
    input.messageType === "handler_reminder_30m";

  const baseUrl = config.publicBaseUrl.replace(/\/$/, "");
  const portalUrl =
    input.recipientRole === "handler" || input.recipientRole === "founder"
      ? `${baseUrl}/internal-portal/InternalApprovals.html`
      : `${baseUrl}/client-portal/Approvals.html`;

  let approveUrl: string | undefined;
  let rejectUrl: string | undefined;
  if (isActionable && input.approvalId && !input.approvalId.startsWith("test_")) {
    const approveTok = signEmailActionToken({
      approvalId: input.approvalId,
      clientId: input.clientId,
      actorRole: input.recipientRole,
      decision: "approved"
    });
    const rejectTok = signEmailActionToken({
      approvalId: input.approvalId,
      clientId: input.clientId,
      actorRole: input.recipientRole,
      decision: "rejected"
    });
    approveUrl = `${baseUrl}/api/email/action?token=${encodeURIComponent(approveTok)}`;
    rejectUrl = `${baseUrl}/api/email/action?token=${encodeURIComponent(rejectTok)}`;
  }

  const subject = `[Bizora • ${businessName}] ${input.title}`;
  const html = buildApprovalEmailHtml({
    businessName,
    platform: input.platform || "Approval",
    title: input.title,
    body: input.body,
    approveUrl,
    rejectUrl,
    portalUrl
  });

  let deliveryMode: EmailDeliveryMode = "email_test";
  let providerMessageId: string | null = null;
  let providerError: string | null = null;

  if (config.status.smtpConfigured && toEmail.includes("@")) {
    try {
      const transporter = getSmtpTransporter();
      const info = await transporter.sendMail({
        from: `Bizora Approvals <${config.mailFrom}>`,
        to: toEmail,
        subject,
        text: `${input.title}\n\n${input.body}${approveUrl ? `\n\nApprove: ${approveUrl}\nRequest Changes: ${rejectUrl}` : ""}\n\nPortal: ${portalUrl}`,
        html
      });
      deliveryMode = "gmail_smtp";
      providerMessageId = info.messageId || "smtp_sent";
    } catch (err) {
      providerError = err instanceof Error ? err.message : "SMTP send failed";
    }
  } else if (config.status.resendConfigured && toEmail.includes("@")) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.resendApiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: config.mailFrom.includes("<") ? config.mailFrom : `Bizora Approvals <${config.mailFrom}>`,
          to: [toEmail],
          subject,
          html
        }),
        signal: AbortSignal.timeout(10000)
      });
      const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (res.ok && json.id) {
        deliveryMode = "resend_api";
        providerMessageId = json.id;
      } else {
        providerError = json.message || `Resend HTTP ${res.status}`;
      }
    } catch (err) {
      providerError = err instanceof Error ? err.message : "Resend API unreachable";
    }
  }

  const msgId = `eml_${crypto.randomBytes(6).toString("hex")}`;

  await col.insertOne({
    _id: msgId as never,
    client_id: input.clientId,
    recipient_user_id: null,
    recipient_role: input.recipientRole,
    channel: "email_approval",
    direction: "outbound",
    severity: input.messageType === "reminder_3h" || input.messageType === "held_notice" ? "warn" : "info",
    title: subject,
    body: input.body,
    dedupe_key: input.dedupeKey ?? null,
    email_payload: {
      approval_id: input.approvalId,
      business_name: businessName,
      to_email: toEmail,
      platform: input.platform || "Social",
      message_type: input.messageType,
      delivery_mode: deliveryMode,
      provider_message_id: providerMessageId,
      provider_error: providerError,
      approve_url: approveUrl || null,
      reject_url: rejectUrl || null,
      quick_actions: isActionable ? ["APPROVE", "REJECT"] : []
    },
    read_at: null,
    created_at: now
  });

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: input.clientId,
    event_type: "email.sent",
    entity_id: input.approvalId,
    payload: {
      email_msg_id: msgId,
      message_type: input.messageType,
      recipient_role: input.recipientRole,
      delivery_mode: deliveryMode,
      to_email: toEmail,
      provider_error: providerError
    },
    created_at: now
  });

  return { sent: true, deliveryMode, toEmail, id: msgId, providerError };
}
