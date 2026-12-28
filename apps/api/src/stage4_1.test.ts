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

test("PRD Acceptance Test #7 (Stage 4 Feature 4.1): All 5 daily social approval timing outcomes + tenant lock & Founder website gate", async () => {
  const db = await connectMongo();
  assert.ok(db, "MongoDB Atlas must be connected for PRD Acceptance Test #7");
  await initializeDatabase(db);
  await seedDemoAccounts(db);

  const app = await buildServer();
  const createdApprovalIds: string[] = [];
  const createdDraftIds: string[] = [];

  async function createDailyPost(cookie: string, title: string, sentAt: Date) {
    const res = await app.inject({
      method: "POST",
      url: "/api/approvals/drafts",
      headers: { cookie },
      payload: {
        client_id: "cli_aarav_textiles",
        deliverable_type: "social_post",
        platform: "Instagram",
        format: "Instagram Carousel",
        title,
        caption: `Test caption for ${title}`,
        sent_at: sentAt.toISOString()
      }
    });
    assert.equal(res.statusCode, 201, res.body);
    const data = res.json();
    createdApprovalIds.push(data.approval_id);
    createdDraftIds.push(data.draft_id);
    return data as { approval_id: string; draft_id: string };
  }

  try {
    const handlerCookie = await loginAs(app, "meera.iyer@bizora.in", "Bizora123", true);
    const founderCookie = await loginAs(app, "founder@bizora.in", "Bizora123", true);
    const aaravCookie = await loginAs(app, "aarav@aaravtextiles.in", "Bizora123", false);
    const priyaCookie = await loginAs(app, "priya@urbanthreads.in", "Bizora123", false);

    const t0 = new Date("2026-12-28T09:00:00.000Z");

    // -------------------------------------------------------------------------
    // CASE 1: Both Handler and Client say Yes -> Published immediately
    // -------------------------------------------------------------------------
    const c1 = await createDailyPost(handlerCookie, "Case 1 — Dual Approved Post", t0);

    // Cross-tenant security check: Priya (Client B) must get 403 on Aarav's approval!
    const priyaForbidden = await app.inject({
      method: "POST",
      url: `/api/approvals/${c1.approval_id}/decision`,
      headers: { cookie: priyaCookie },
      payload: { decision: "approved" }
    });
    assert.equal(priyaForbidden.statusCode, 403, "Client B must NOT decide on Client A's approval");

    const h1 = await app.inject({
      method: "POST",
      url: `/api/approvals/${c1.approval_id}/decision`,
      headers: { cookie: handlerCookie },
      payload: { decision: "approved" }
    });
    assert.equal(h1.statusCode, 200);
    assert.equal(h1.json().approval.final_outcome, "pending", "Single approval must stay pending");

    const cl1 = await app.inject({
      method: "POST",
      url: `/api/approvals/${c1.approval_id}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "approved" }
    });
    assert.equal(cl1.statusCode, 200);
    assert.equal(cl1.json().approval.final_outcome, "published");
    assert.equal(cl1.json().approval.resolution_case, "case_1_both_approved");
    assert.equal(cl1.json().draft.status, "published");
    assert.equal(cl1.json().draft.expires_at, null, "Posted content must clear TTL (kept permanently)");

    // -------------------------------------------------------------------------
    // CASE 2: Handler says Yes, Client silent -> Remind at 3h, Auto-Publish at 4h
    // -------------------------------------------------------------------------
    const c2 = await createDailyPost(handlerCookie, "Case 2 — Handler Approved, Client Silent", t0);
    await app.inject({
      method: "POST",
      url: `/api/approvals/${c2.approval_id}/decision`,
      headers: { cookie: handlerCookie },
      payload: { decision: "approved" }
    });

    // At t = 3h -> client reminded, still pending
    const c2At3h = await app.inject({
      method: "POST",
      url: "/api/approvals/process-timers",
      headers: { cookie: handlerCookie },
      payload: {
        approval_id: c2.approval_id,
        simulated_now: new Date(t0.getTime() + 3 * 60 * 60 * 1000).toISOString()
      }
    });
    assert.equal(c2At3h.statusCode, 200);
    assert.ok(c2At3h.json().remindedClient.includes(c2.approval_id), "Client must be reminded at t=3h");
    assert.equal(c2At3h.json().publishedCase2.length, 0, "Must NOT auto-publish yet at t=3h");

    // At t = 4h (1h after reminder) -> Auto-Published!
    const c2At4h = await app.inject({
      method: "POST",
      url: "/api/approvals/process-timers",
      headers: { cookie: handlerCookie },
      payload: {
        approval_id: c2.approval_id,
        simulated_now: new Date(t0.getTime() + 4 * 60 * 60 * 1000 + 60_000).toISOString()
      }
    });
    assert.equal(c2At4h.statusCode, 200);
    assert.ok(c2At4h.json().publishedCase2.includes(c2.approval_id), "Case 2 must auto-publish at t=4h");
    const c2Doc = await db.collection(COLLECTIONS.approvals).findOne({ _id: c2.approval_id as never });
    assert.equal(c2Doc?.final_outcome, "published");
    assert.equal(c2Doc?.resolution_case, "case_2_handler_approved_client_timeout");

    // -------------------------------------------------------------------------
    // CASE 3: Client says Yes, Handler silent -> Remind Handler immediately, Auto-Publish after +30m
    // -------------------------------------------------------------------------
    const c3 = await createDailyPost(handlerCookie, "Case 3 — Client Approved, Handler Silent", t0);
    const cl3 = await app.inject({
      method: "POST",
      url: `/api/approvals/${c3.approval_id}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "approved" }
    });
    assert.equal(cl3.statusCode, 200);
    assert.ok(cl3.json().approval.handler_reminded_at, "Handler must be reminded immediately when Client approves first");
    const handlerRemMs = new Date(cl3.json().approval.handler_reminded_at).getTime();

    // At +31m after handler reminder -> Auto-Published!
    const c3At31m = await app.inject({
      method: "POST",
      url: "/api/approvals/process-timers",
      headers: { cookie: handlerCookie },
      payload: {
        approval_id: c3.approval_id,
        simulated_now: new Date(handlerRemMs + 31 * 60 * 1000).toISOString()
      }
    });
    assert.equal(c3At31m.statusCode, 200);
    assert.ok(c3At31m.json().publishedCase3.includes(c3.approval_id), "Case 3 must auto-publish after 30m handler silence");
    const c3Doc = await db.collection(COLLECTIONS.approvals).findOne({ _id: c3.approval_id as never });
    assert.equal(c3Doc?.final_outcome, "published");
    assert.equal(c3Doc?.resolution_case, "case_3_client_approved_handler_timeout");

    // -------------------------------------------------------------------------
    // CASE 4: Neither Handler nor Client replies -> Remind at 3h, HOLD at 4h (NEVER auto-publish!)
    // -------------------------------------------------------------------------
    const c4 = await createDailyPost(handlerCookie, "Case 4 — Both Silent Held", t0);
    const c4At4h = await app.inject({
      method: "POST",
      url: "/api/approvals/process-timers",
      headers: { cookie: handlerCookie },
      payload: {
        approval_id: c4.approval_id,
        simulated_now: new Date(t0.getTime() + 4 * 60 * 60 * 1000 + 60_000).toISOString()
      }
    });
    assert.equal(c4At4h.statusCode, 200);
    assert.ok(c4At4h.json().heldCase4.includes(c4.approval_id), "Case 4 must HOLD when neither party approves");
    const c4Doc = await db.collection(COLLECTIONS.approvals).findOne({ _id: c4.approval_id as never });
    assert.equal(c4Doc?.final_outcome, "held");
    assert.equal(c4Doc?.resolution_case, "case_4_both_silent_held");

    // -------------------------------------------------------------------------
    // CASE 5: Either Handler or Client says No -> Stopped immediately + feedback saved
    // -------------------------------------------------------------------------
    const c5 = await createDailyPost(handlerCookie, "Case 5 — Client Rejected Post", t0);
    await app.inject({
      method: "POST",
      url: `/api/approvals/${c5.approval_id}/decision`,
      headers: { cookie: handlerCookie },
      payload: { decision: "approved" }
    });
    const cl5 = await app.inject({
      method: "POST",
      url: `/api/approvals/${c5.approval_id}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "rejected", comment: "Use warm terracotta tone and mention pure mulberry silk." }
    });
    assert.equal(cl5.statusCode, 200);
    assert.equal(cl5.json().approval.final_outcome, "stopped");
    assert.equal(cl5.json().approval.resolution_case, "case_5_rejected_stopped");

    const fbDoc = await db
      .collection(COLLECTIONS.feedback)
      .findOne({ client_id: "cli_aarav_textiles", draft_id: c5.draft_id });
    assert.ok(fbDoc, "Rejection feedback must be persisted in feedback collection");
    assert.match(String(fbDoc.lesson_text), /terracotta/i);

    // -------------------------------------------------------------------------
    // BONUS PRD §7 CHECK: Full Website Build requires Founder review BEFORE Client Owner
    // -------------------------------------------------------------------------
    const webRes = await app.inject({
      method: "POST",
      url: "/api/approvals/drafts",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        deliverable_type: "website",
        platform: "Storefront",
        format: "Full Website Build",
        title: "Aarav Textiles Online Storefront v1",
        caption: "Complete 5-page storefront ready for review."
      }
    });
    assert.equal(webRes.statusCode, 201);
    const webIds = webRes.json();
    createdApprovalIds.push(webIds.approval_id);
    createdDraftIds.push(webIds.draft_id);

    const clientTooEarly = await app.inject({
      method: "POST",
      url: `/api/approvals/${webIds.approval_id}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "approved" }
    });
    assert.equal(clientTooEarly.statusCode, 403, "Client cannot approve full website before Founder review");

    const founderOk = await app.inject({
      method: "POST",
      url: `/api/approvals/${webIds.approval_id}/decision`,
      headers: { cookie: founderCookie },
      payload: { decision: "approved" }
    });
    assert.equal(founderOk.statusCode, 200);
    assert.equal(founderOk.json().approval.founder_decision, "approved");
    assert.equal(founderOk.json().approval.final_outcome, "pending", "Still needs Client Owner after Founder review");

    const clientAfterFounder = await app.inject({
      method: "POST",
      url: `/api/approvals/${webIds.approval_id}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "approved" }
    });
    assert.equal(clientAfterFounder.statusCode, 200);
    assert.equal(clientAfterFounder.json().approval.final_outcome, "published");
  } finally {
    await app.close();
    const dbRef = getDb();
    if (dbRef && createdApprovalIds.length) {
      await Promise.all([
        dbRef.collection(COLLECTIONS.approvals).deleteMany({ _id: { $in: createdApprovalIds as never[] } }),
        dbRef.collection(COLLECTIONS.drafts).deleteMany({ _id: { $in: createdDraftIds as never[] } }),
        dbRef.collection(COLLECTIONS.feedback).deleteMany({ draft_id: { $in: createdDraftIds } })
      ]);
    }
  }
});
