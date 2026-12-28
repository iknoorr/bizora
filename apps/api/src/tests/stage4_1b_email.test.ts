import assert from "node:assert/strict";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "../server.js";
import { connectMongo, getDb, seedDemoAccounts } from "../db/index.js";
import { initializeDatabase } from "../db/init-indexes.js";

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader || "";
  return raw.split(";")[0] || "";
}

async function run() {
  const db = await connectMongo();
  if (!db) throw new Error("MongoDB Atlas not connected.");
  await initializeDatabase(db);
  await seedDemoAccounts(db);

  const app = await buildServer();
  const createdApprovalIds: string[] = [];
  const createdDraftIds: string[] = [];

  try {
    // 1. Login as Handler, Aarav Owner, and Urban Threads Owner (for cross-tenant lock test)
    const handlerLogin = await app.inject({
      method: "POST",
      url: "/api/auth/internal/login",
      payload: { email: "meera.iyer@bizora.in", password: "Bizora123" }
    });
    assert.equal(handlerLogin.statusCode, 200);
    const handlerCookie = extractCookie(handlerLogin.headers["set-cookie"]);

    const aaravLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "aarav@aaravtextiles.in", password: "Bizora123" }
    });
    assert.equal(aaravLogin.statusCode, 200);
    const aaravCookie = extractCookie(aaravLogin.headers["set-cookie"]);

    const priyaLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "priya@urbanthreads.in", password: "Bizora123" }
    });
    assert.equal(priyaLogin.statusCode, 200);
    const priyaCookie = extractCookie(priyaLogin.headers["set-cookie"]);

    // 2. Save approval email address for Aarav Textiles
    const saveRes = await app.inject({
      method: "POST",
      url: "/api/email/address",
      headers: { cookie: aaravCookie },
      payload: { approval_email: "aarav@aaravtextiles.in" }
    });
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.json().approval_email, "aarav@aaravtextiles.in");

    // 3. Dispatch a daily_social draft -> triggers automatic Email approval alert with signed 1-click links
    const draftRes = await app.inject({
      method: "POST",
      url: "/api/approvals/drafts",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        deliverable_type: "social_post",
        platform: "Instagram",
        format: "Post",
        title: "Email Approval Test Post",
        caption: "Festive handloom showcase ready for 1-click email approval!"
      }
    });
    assert.equal(draftRes.statusCode, 201);
    const approvalId = draftRes.json().approval._id;
    const draftId = draftRes.json().draft._id;
    createdApprovalIds.push(approvalId);
    createdDraftIds.push(draftId);

    // 4. Verify Email alert appears in GET /api/email/messages with signed approve_url & reject_url
    const listRes = await app.inject({
      method: "GET",
      url: "/api/email/messages",
      headers: { cookie: aaravCookie }
    });
    assert.equal(listRes.statusCode, 200);
    const msgs = listRes.json().messages as Array<Record<string, unknown>>;
    const matched = msgs.find((m) => m.approval_id === approvalId && m.message_type === "approval_request");
    assert.ok(matched, "Expected email approval_request record in notifications");
    assert.equal(matched.to_email, "aarav@aaravtextiles.in");
    assert.ok(typeof matched.approve_url === "string" && matched.approve_url.includes("/api/email/action?token="));

    // 5. Cross-tenant check: Priya cannot act on Aarav's approval email
    const crossTenant = await app.inject({
      method: "POST",
      url: "/api/email/action-reply",
      headers: { cookie: priyaCookie },
      payload: { approval_id: approvalId, decision: "approved" }
    });
    assert.equal(crossTenant.statusCode, 403, "Cross-tenant email action must be blocked with 403");

    // 6. Tampered token check on GET /api/email/action -> 400 HTML page
    const badTokRes = await app.inject({
      method: "GET",
      url: "/api/email/action?token=fake.signature"
    });
    assert.equal(badTokRes.statusCode, 400);

    // 7. Click the REAL signed 1-click Approve link from the email!
    const tokenParam = new URL(String(matched.approve_url)).searchParams.get("token");
    assert.ok(tokenParam);
    const clickApprove = await app.inject({
      method: "GET",
      url: `/api/email/action?token=${encodeURIComponent(tokenParam)}`
    });
    assert.equal(clickApprove.statusCode, 200);
    assert.ok(clickApprove.body.includes("Approval Was Recorded") || clickApprove.body.includes("Approved"));

    // Verify MongoDB approval now has client_decision === "approved" & handler reminded!
    const aprDoc = await db.collection(COLLECTIONS.approvals).findOne({ _id: approvalId as never });
    assert.equal(aprDoc?.client_decision, "approved");

    // Handler approves -> Published + sends published_notice email!
    const handlerApprove = await app.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/decision`,
      headers: { cookie: handlerCookie },
      payload: { decision: "approved" }
    });
    assert.equal(handlerApprove.statusCode, 200);
    assert.equal(handlerApprove.json().approval.final_outcome, "published");

    console.log("ALL FEATURE 4.1b EMAIL APPROVAL TESTS PASSED:", {
      approvalId,
      toEmail: matched.to_email,
      signedApproveLinkVerified: true,
      crossTenantBlocked: 403,
      finalOutcome: handlerApprove.json().approval.final_outcome
    });
  } finally {
    const liveDb = getDb();
    if (liveDb) {
      await liveDb.collection(COLLECTIONS.approvals).deleteMany({ _id: { $in: createdApprovalIds as never[] } });
      await liveDb.collection(COLLECTIONS.drafts).deleteMany({ _id: { $in: createdDraftIds as never[] } });
      await liveDb.collection(COLLECTIONS.notifications).deleteMany({
        $or: [
          { "email_payload.approval_id": { $in: createdApprovalIds } },
          { "whatsapp_payload.approval_id": { $in: createdApprovalIds } }
        ]
      });
    }
    await app.close();
  }
}

run().catch((err) => {
  console.error("EMAIL APPROVAL TEST FAILED:", err);
  process.exit(1);
});
