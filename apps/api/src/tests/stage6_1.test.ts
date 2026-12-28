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
  const createdJobIds: string[] = [];

  try {
    // 1. Login as Founder, Handler, and Aarav Owner
    const [founderLogin, handlerLogin, aaravLogin] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/auth/internal/login",
        payload: { email: "founder@bizora.in", password: "Bizora123" }
      }),
      app.inject({
        method: "POST",
        url: "/api/auth/internal/login",
        payload: { email: "meera.iyer@bizora.in", password: "Bizora123" }
      }),
      app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "aarav@aaravtextiles.in", password: "Bizora123" }
      })
    ]);
    assert.equal(founderLogin.statusCode, 200);
    assert.equal(handlerLogin.statusCode, 200);
    assert.equal(aaravLogin.statusCode, 200);

    const founderCookie = extractCookie(founderLogin.headers["set-cookie"]);
    const handlerCookie = extractCookie(handlerLogin.headers["set-cookie"]);
    const aaravCookie = extractCookie(aaravLogin.headers["set-cookie"]);

    // 2. Run 6-step Website AI Agent Chain (Full Website Build) with auto_dispatch: true
    const runRes = await app.inject({
      method: "POST",
      url: "/api/agents/website/run",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        mode: "full_website",
        request_notes: "Heritage handloom silk storefront with festive lookbook",
        auto_dispatch: true
      }
    });
    assert.equal(runRes.statusCode, 201, `Website chain failed: ${runRes.body}`);
    const runData = runRes.json();
    assert.equal(runData.ok, true);
    assert.equal(runData.trace.length, 6, "Expected all 6 governed Website agent steps");
    assert.ok(runData.blueprint.pages.length >= 5, "Expected at least 5 website pages");
    assert.ok(runData.approval?._id, "Expected website approval created");

    const webApprovalId = String(runData.approval._id);
    const webDraftId = String(runData.draft._id);
    createdApprovalIds.push(webApprovalId);
    createdDraftIds.push(webDraftId);
    createdJobIds.push(String(runData.job_id));

    // Verify all 6 agent calls logged in usage_ledger (PRD Test #8)
    const usageCount = await db.collection(COLLECTIONS.usageLedger).countDocuments({
      job_id: runData.job_id
    });
    assert.equal(usageCount, 6, "All 6 website agent invocations must be logged in usage_ledger");

    // Verify original product photo preservation & exact MongoDB catalogue
    for (const item of runData.blueprint.catalogue || []) {
      assert.equal(item.photo_preserved_original, true);
    }

    // 3. Enforce Founder Website Review Gate (PRD §5, §7 & Test #2 Website)
    // 3a. Handler CANNOT approve a full website -> 403
    const handlerTry = await app.inject({
      method: "POST",
      url: `/api/approvals/${webApprovalId}/decision`,
      headers: { cookie: handlerCookie },
      payload: { decision: "approved" }
    });
    assert.equal(handlerTry.statusCode, 403, "Handler MUST NOT bypass Founder Website Review Gate");

    // 3b. Client Owner CANNOT approve BEFORE Founder -> 403
    const clientEarlyTry = await app.inject({
      method: "POST",
      url: `/api/approvals/${webApprovalId}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "approved" }
    });
    assert.equal(clientEarlyTry.statusCode, 403, "Client MUST NOT approve full website before Founder");

    // 3c. Founder approves -> advances to awaiting Client Owner final approval!
    const founderApprove = await app.inject({
      method: "POST",
      url: `/api/approvals/${webApprovalId}/decision`,
      headers: { cookie: founderCookie },
      payload: { decision: "approved" }
    });
    assert.equal(founderApprove.statusCode, 200);
    assert.equal(founderApprove.json().approval.founder_decision, "approved");
    assert.equal(founderApprove.json().approval.final_outcome, "pending");

    // 3d. Client Owner now gives final whole-site approval -> Published!
    const clientFinalApprove = await app.inject({
      method: "POST",
      url: `/api/approvals/${webApprovalId}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "approved" }
    });
    assert.equal(clientFinalApprove.statusCode, 200);
    assert.equal(clientFinalApprove.json().approval.final_outcome, "published");
    assert.equal(clientFinalApprove.json().approval.resolution_case, "founder_and_client_approved");

    // Verify client doc now holds published_website snapshot
    const statusRes = await app.inject({
      method: "GET",
      url: "/api/website/status?client_id=cli_aarav_textiles",
      headers: { cookie: aaravCookie }
    });
    assert.equal(statusRes.statusCode, 200);
    assert.ok(statusRes.json().published_website?.blueprint?.pages?.length >= 5);

    // 4. Test Website Update mode (goes to Handler & Client together; Client approves!)
    const updRes = await app.inject({
      method: "POST",
      url: "/api/agents/website/run",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        mode: "website_update",
        request_notes: "Add New Year Festive Handloom Banner to Home page",
        auto_dispatch: true
      }
    });
    assert.equal(updRes.statusCode, 201);
    const updData = updRes.json();
    const updApprovalId = String(updData.approval._id);
    createdApprovalIds.push(updApprovalId);
    createdDraftIds.push(String(updData.draft._id));
    createdJobIds.push(String(updData.job_id));

    // Client approves website_update directly -> Published!
    const updClientApprove = await app.inject({
      method: "POST",
      url: `/api/approvals/${updApprovalId}/decision`,
      headers: { cookie: aaravCookie },
      payload: { decision: "approved" }
    });
    assert.equal(updClientApprove.statusCode, 200);
    assert.equal(updClientApprove.json().approval.final_outcome, "published");
    assert.equal(updClientApprove.json().approval.resolution_case, "client_approved");

    console.log("ALL STAGE 6.1 WEBSITE AGENTS & FOUNDER GATE TESTS PASSED:", {
      executionMode: runData.execution_mode,
      pagesGenerated: runData.blueprint.pages.length,
      exactCatalogueItems: (runData.blueprint.catalogue || []).length,
      usageLedgerEntries: usageCount,
      handlerBlocked403: handlerTry.statusCode,
      clientEarlyBlocked403: clientEarlyTry.statusCode,
      fullSiteOutcome: clientFinalApprove.json().approval.resolution_case,
      updateOutcome: updClientApprove.json().approval.resolution_case
    });
  } finally {
    const liveDb = getDb();
    if (liveDb) {
      await liveDb.collection(COLLECTIONS.approvals).deleteMany({ _id: { $in: createdApprovalIds as never[] } });
      await liveDb.collection(COLLECTIONS.drafts).deleteMany({ _id: { $in: createdDraftIds as never[] } });
      await liveDb.collection(COLLECTIONS.jobs).deleteMany({ _id: { $in: createdJobIds as never[] } });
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
  console.error("STAGE 6.1 TEST FAILED:", err);
  process.exit(1);
});
