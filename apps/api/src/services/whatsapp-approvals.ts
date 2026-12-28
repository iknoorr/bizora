import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS, type Role } from "@bizora/shared";
import { config } from "../config.js";

export type WhatsAppMessageType =
  | "approval_request"
  | "reminder_3h"
  | "handler_reminder_30m"
  | "published_notice"
  | "stopped_notice"
  | "held_notice"
  | "inbound_reply";

export interface SendWhatsAppApprovalInput {
  clientId: string;
  approvalId: string;
  recipientRole: Role;
  messageType: WhatsAppMessageType;
  title: string;
  body: string;
  platform?: string;
  dedupeKey?: string;
}

export function normalizePhoneDigits(phone: string): string {
  return phone.replace(/[^0-9]/g, "");
}

async function resolveClientWhatsAppPhone(db: Db, clientId: string, recipientRole: Role): Promise<{
  businessName: string;
  toPhone: string;
}> {
  const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
  const businessName = String(clientDoc?.display_name || clientId);
  if (recipientRole === "handler" || recipientRole === "founder") {
    return {
      businessName,
      toPhone: String(process.env.BIZORA_HANDLER_WHATSAPP || "+91-90000-00099")
    };
  }
  const saved = clientDoc?.whatsapp_number ? String(clientDoc.whatsapp_number).trim() : "";
  return {
    businessName,
    toPhone: saved || "+91-90000-00001 (Test Mode)"
  };
}

/**
 * Send an approval alert, reminder, or status notice over WhatsApp.
 * - Uses Meta WhatsApp Cloud API automatically if WHATSAPP_PHONE_NUMBER_ID & WHATSAPP_ACCESS_TOKEN are set.
 * - Otherwise operates cleanly in PRD §2 WhatsApp Test Mode and stores the exact message in `notifications` (channel: "whatsapp_test").
 */
export async function sendWhatsAppApprovalMessage(
  db: Db,
  input: SendWhatsAppApprovalInput
): Promise<{ sent: boolean; deliveryMode: "meta_cloud_api" | "whatsapp_test"; id?: string }> {
  const now = new Date();
  const col = db.collection(COLLECTIONS.notifications);

  if (input.dedupeKey) {
    const existing = await col.findOne({ dedupe_key: input.dedupeKey });
    if (existing) {
      return {
        sent: false,
        deliveryMode: (existing.whatsapp_payload?.delivery_mode as "meta_cloud_api" | "whatsapp_test") || "whatsapp_test",
        id: String(existing._id)
      };
    }
  }

  const { businessName, toPhone } = await resolveClientWhatsAppPhone(db, input.clientId, input.recipientRole);
  const digits = normalizePhoneDigits(toPhone);

  let deliveryMode: "meta_cloud_api" | "whatsapp_test" = "whatsapp_test";
  let providerMessageId: string | null = null;
  let providerError: string | null = null;

  // Live Meta WhatsApp Cloud API delivery when credentials & valid digits are configured
  if (config.status.whatsappConfigured && digits.length >= 10) {
    try {
      const endpoint = `https://graph.facebook.com/v21.0/${config.whatsappPhoneNumberId}/messages`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.whatsappAccessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: digits,
          type: "text",
          text: {
            body: `*Bizora (${businessName})*\n${input.title}\n\n${input.body}`
          }
        })
      });
      const json = (await res.json().catch(() => ({}))) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string };
      };
      if (res.ok && json.messages?.[0]?.id) {
        deliveryMode = "meta_cloud_api";
        providerMessageId = json.messages[0].id;
      } else {
        providerError = json.error?.message || `HTTP ${res.status}`;
      }
    } catch (err) {
      providerError = err instanceof Error ? err.message : "Meta Cloud API unreachable";
    }
  }

  const msgId = `wa_${crypto.randomBytes(6).toString("hex")}`;
  const isActionable = input.messageType === "approval_request" || input.messageType === "reminder_3h";

  await col.insertOne({
    _id: msgId as never,
    client_id: input.clientId,
    recipient_user_id: null,
    recipient_role: input.recipientRole,
    channel: "whatsapp_test",
    direction: "outbound",
    severity: input.messageType === "reminder_3h" || input.messageType === "held_notice" ? "warn" : "info",
    title: input.title,
    body: input.body,
    dedupe_key: input.dedupeKey ?? null,
    whatsapp_payload: {
      approval_id: input.approvalId,
      business_name: businessName,
      to_phone: toPhone,
      platform: input.platform || "Social",
      message_type: input.messageType,
      delivery_mode: deliveryMode,
      provider_message_id: providerMessageId,
      provider_error: providerError,
      quick_actions: isActionable ? ["APPROVE", "REJECT"] : []
    },
    read_at: null,
    created_at: now
  });

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: input.clientId,
    event_type: "whatsapp.sent",
    entity_id: input.approvalId,
    payload: {
      whatsapp_msg_id: msgId,
      message_type: input.messageType,
      recipient_role: input.recipientRole,
      delivery_mode: deliveryMode,
      to_phone: toPhone
    },
    created_at: now
  });

  return { sent: true, deliveryMode, id: msgId };
}

/**
 * Parse a client or handler WhatsApp reply ("APPROVE", "YES", "NO <feedback>", "REJECT <feedback>").
 */
export function parseWhatsAppApprovalReply(rawText: string): {
  decision: "approved" | "rejected" | null;
  comment: string | null;
} {
  const trimmed = rawText.trim();
  if (!trimmed) return { decision: null, comment: null };
  const lower = trimmed.toLowerCase();

  if (/^(yes|approve|approved|ok|publish|go ahead|looks good)\b/.test(lower)) {
    return { decision: "approved", comment: null };
  }
  if (/^(no|reject|rejected|stop|changes|revise|edit|change)\b/.test(lower)) {
    const rest = trimmed.replace(/^(no|reject|rejected|stop|changes|revise|edit|change)[:\-\s]*/i, "").trim();
    return {
      decision: "rejected",
      comment: rest || "Changes requested via WhatsApp reply."
    };
  }
  return { decision: null, comment: null };
}
