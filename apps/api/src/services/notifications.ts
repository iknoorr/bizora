import type { Db } from "mongodb";
import { COLLECTIONS, type Role } from "@bizora/shared";

export interface NotificationInput {
  clientId: string | null;
  recipientUserId?: string | null;
  recipientRole: Role;
  channel?: "in_app" | "whatsapp_test" | "email_test";
  severity: "info" | "warn" | "critical";
  title: string;
  body: string;
  dedupeKey?: string;
}

export async function createNotification(db: Db, input: NotificationInput): Promise<{ created: boolean; id?: unknown }> {
  const now = new Date();
  const col = db.collection(COLLECTIONS.notifications);

  if (input.dedupeKey) {
    const existing = await col.findOne({ dedupe_key: input.dedupeKey });
    if (existing) {
      return { created: false, id: existing._id };
    }
  }

  const res = await col.insertOne({
    client_id: input.clientId,
    recipient_user_id: input.recipientUserId ?? null,
    recipient_role: input.recipientRole,
    channel: input.channel || "in_app",
    severity: input.severity,
    title: input.title,
    body: input.body,
    dedupe_key: input.dedupeKey ?? null,
    read_at: null,
    created_at: now
  });

  return { created: true, id: res.insertedId };
}

export async function listNotificationsForRole(
  db: Db,
  role: Role,
  clientId?: string,
  limit = 30
) {
  const filter: Record<string, unknown> = { recipient_role: role };
  if (role !== "founder" && role !== "handler" && clientId) {
    filter.client_id = clientId;
  }
  return db
    .collection(COLLECTIONS.notifications)
    .find(filter)
    .sort({ created_at: -1 })
    .limit(Math.min(limit, 100))
    .toArray();
}
