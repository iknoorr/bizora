import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "./server.js";
import { connectMongo, getDb, initializeDatabase, seedDemoAccounts } from "./db/index.js";

async function loginAs(
  app: Awaited<ReturnType<typeof buildServer>>,
  email: string,
  password: string,
  internal = false
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: internal ? "/api/auth/internal/login" : "/api/auth/login",
    payload: { email, password }
  });
  assert.equal(res.statusCode, 200, `Login failed for ${email}: ${res.body}`);
  const setCookie = res.headers["set-cookie"];
  const raw = Array.isArray(setCookie) ? setCookie[0] : String(setCookie || "");
  return raw.split(";")[0];
}

test("Stage 4 Feature 4.1b: WhatsApp approval dispatch, 3h reminder, APPROVE/REJECT WhatsApp reply parsing, webhook challenge, and tenant lock", async () => {
  const db = await connectMongo();
  assert.ok(db, "MongoDB Atlas must be connected for Stage 4.1b verification");
  await initializeDatabase(db);
  await seedDemoAccounts(db);

  const app = await buildServer();
  const createdApprovalIds: string[] = [];
  const createdDraftIds: string[] = [];

  try {
    const handlerCookie = await loginAs(app, "meera.iyer@bizora.in", "Bizora123", true);
    const aaravCookie = await loginAs(app, "aarav@aaravtextiles.in", "Bizora123", false);
    const priyaCookie = await loginAs(app, "priya@urbanthreads.in", "Bizora123", false);

    // 1. Save Aarav's WhatsApp number
    const numRes = await app.inject({
      method: "POST",
      url: "/api/whatsapp/number",
      headers: { cookie: aaravCookie },
      payload: { whatsapp_number: "+919876543210" }
    });
    assert.equal(numRes.statusCode, 200, numRes.body);
    assert.equal(numRes.json().whatsapp_number, "+919876543210");

    // 2. Handler dispatches a daily social post -> automatically triggers outbound WhatsApp message
    const t0 = new Date("2026-12-28T10:00:00.000Z");
    const post1Res = await app.inject({
      method: "POST",
      url: "/api/approvals/drafts",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        deliverable_type: "social_post",
        platform: "Instagram",
        format: "Instagram Post",
        title: "WhatsApp Test Post — Silk Edit",
        caption: "Pure handloom silk stoles ready to ship.",
        sent_at: t0.toISOString()
      }
    });
    assert.equal(post1Res.statusCode, 201);
    const apr1Id = post1Res.json().approval_id;
    createdApprovalIds.push(apr1Id);
    createdDraftIds.push(post1Res.json().draft_id);

    // Verify Aarav receives the WhatsApp message at +919876543210
    const waListAarav = await app.inject({
      method: "GET",
      url: "/api/whatsapp/messages",
      headers: { cookie: aaravCookie }
    });
    assert.equal(waListAarav.statusCode, 200);
    const waMsg = waListAarav.json().messages.find((m: { approval_id: string }) => m.approval_id === apr1Id);
    assert.ok(waMsg, "Outbound WhatsApp approval request must appear in client's WhatsApp inbox");
    assert.equal(waMsg.to_phone, "+919876543210");
    assert.equal(waMsg.message_type, "approval_request");

    // Cross-tenant isolation: Priya must NOT see Aarav's WhatsApp messages or reply to them!
    const waListPriya = await app.inject({
      method: "GET",
      url: "/api/whatsapp/messages",
      headers: { cookie: priyaCookie }
    });
    assert.equal(
      waListPriya.json().messages.some((m: { approval_id: string }) => m.approval_id === apr1Id),
      false,
      "Client B must NOT see Client A's WhatsApp approval messages"
    );
    const priyaReply = await app.inject({
      method: "POST",
      url: "/api/whatsapp/simulate-reply",
      headers: { cookie: priyaCookie },
      payload: { approval_id: apr1Id, reply_text: "APPROVE" }
    });
    assert.equal(priyaReply.statusCode, 403);

    // 3. Trigger 3-hour timer -> automatically sends WhatsApp 3-hour reminder!
    await app.inject({
      method: "POST",
      url: "/api/approvals/process-timers",
      headers: { cookie: handlerCookie },
      payload: {
        approval_id: apr1Id,
        simulated_now: new Date(t0.getTime() + 3 * 60 * 60 * 1000 + 60_000).toISOString()
      }
    });
    const waAfter3h = await app.inject({
      method: "GET",
      url: "/api/whatsapp/messages",
      headers: { cookie: aaravCookie }
    });
    assert.ok(
      waAfter3h
        .json()
        .messages.some((m: { approval_id: string; message_type: string }) => m.approval_id === apr1Id && m.message_type === "reminder_3h"),
      "3-hour timer must dispatch a WhatsApp reminder_3h message"
    );

    // 4. Handler approves + Client replies "APPROVE" via WhatsApp -> Publishes immediately & sends published WhatsApp notice!
    await app.inject({
      method: "POST",
      url: `/api/approvals/${apr1Id}/decision`,
      headers: { cookie: handlerCookie },
      payload: { decision: "approved" }
    });
    const waApprove = await app.inject({
      method: "POST",
      url: "/api/whatsapp/simulate-reply",
      headers: { cookie: aaravCookie },
      payload: { approval_id: apr1Id, reply_text: "APPROVE" }
    });
    assert.equal(waApprove.statusCode, 200, waApprove.body);
    assert.equal(waApprove.json().parsedDecision, "approved");
    assert.equal(waApprove.json().approval.final_outcome, "published");

    // 5. Second post: Client replies "REJECT Brighten silk texture" -> stops immediately & saves feedback!
    const post2Res = await app.inject({
      method: "POST",
      url: "/api/approvals/drafts",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        deliverable_type: "social_post",
        platform: "Facebook",
        format: "Facebook Post",
        title: "WhatsApp Reject Test Post",
        caption: "Draft caption for reject test."
      }
    });
    const apr2Id = post2Res.json().approval_id;
    createdApprovalIds.push(apr2Id);
    createdDraftIds.push(post2Res.json().draft_id);

    const waReject = await app.inject({
      method: "POST",
      url: "/api/whatsapp/simulate-reply",
      headers: { cookie: aaravCookie },
      payload: { approval_id: apr2Id, reply_text: "REJECT Brighten silk texture" }
    });
    assert.equal(waReject.statusCode, 200, waReject.body);
    assert.equal(waReject.json().parsedDecision, "rejected");
    assert.equal(waReject.json().approval.final_outcome, "stopped");
    assert.match(waReject.json().comment, /Brighten silk texture/i);

    // 6. Verify Meta WhatsApp Webhook verification endpoint
    const hookChallenge = await app.inject({
      method: "GET",
      url: "/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=bizora_wa_verify_2026&hub.challenge=challenge_ok_123"
    });
    assert.equal(hookChallenge.statusCode, 200);
    assert.equal(hookChallenge.body, "challenge_ok_123");
  } finally {
    await app.close();
    const dbRef = getDb();
    if (dbRef && createdApprovalIds.length) {
      await Promise.all([
        dbRef.collection(COLLECTIONS.approvals).deleteMany({ _id: { $in: createdApprovalIds as never[] } }),
        dbRef.collection(COLLECTIONS.drafts).deleteMany({ _id: { $in: createdDraftIds as never[] } }),
        dbRef
          .collection(COLLECTIONS.notifications)
          .deleteMany({ "whatsapp_payload.approval_id": { $in: createdApprovalIds } }),
        dbRef.collection(COLLECTIONS.feedback).deleteMany({ draft_id: { $in: createdDraftIds } })
      ]);
    }
  }
});
