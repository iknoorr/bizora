import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "./server.js";
import { connectMongo, getDb, seedDemoAccounts } from "./db/index.js";
import { executeWithRetryAndEscalation, governedInvoke } from "./ai/governor.js";

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader || "";
  return raw.split(";")[0] || "";
}

test("PRD Acceptance Test #8 & Feature 1.3: Model Router, Cost Log, 2-Retry Escalation & Founder Budget Alerts", async (t) => {
  const db = await connectMongo();
  if (!db) {
    t.skip("MongoDB not reachable in this test execution context");
    return;
  }

  await seedDemoAccounts(db);
  const app = await buildServer();
  const suffix = crypto.randomBytes(4).toString("hex");
  const testClientId = `cli_govtest_${suffix}`;

  try {
    // Seed a temporary Base-tier client (text budget cap = ₹900)
    await db.collection(COLLECTIONS.clients).insertOne({
      _id: testClientId as never,
      slug: `gov-test-${suffix}`,
      display_name: `Gov Test Brand ${suffix}`,
      plan_tier: "base",
      status: "active",
      is_sample_data: true,
      created_at: new Date(),
      updated_at: new Date()
    });

    // 1. Login as Founder & Handler
    const founderLogin = await app.inject({
      method: "POST",
      url: "/api/auth/internal/login",
      payload: { email: "founder@bizora.in", password: "Bizora123" }
    });
    assert.equal(founderLogin.statusCode, 200);
    const founderCookie = extractCookie(founderLogin.headers["set-cookie"]);

    const handlerLogin = await app.inject({
      method: "POST",
      url: "/api/auth/internal/login",
      payload: { email: "meera.iyer@bizora.in", password: "Bizora123" }
    });
    assert.equal(handlerLogin.statusCode, 200);
    const handlerCookie = extractCookie(handlerLogin.headers["set-cookie"]);

    // 2. PRD Acceptance Test #8: Trigger 2 governed calls -> EVERY model call appears in usage_ledger
    const call1 = await app.inject({
      method: "POST",
      url: "/api/governance/test-invoke",
      headers: { cookie: founderCookie },
      payload: {
        client_id: testClientId,
        agent_name: "greeting",
        route_key: "fast_check",
        prompt: "Check order status for sample textile order."
      }
    });
    assert.equal(call1.statusCode, 200);
    assert.equal(call1.json().actualCostInr, 0);
    assert.ok(call1.json().shadowTextCostInr > 0);

    const call2 = await app.inject({
      method: "POST",
      url: "/api/governance/test-invoke",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: testClientId,
        agent_name: "instagram",
        route_key: "reasoning",
        prompt: "Draft a 1-sentence winter handloom caption."
      }
    });
    assert.equal(call2.statusCode, 200);

    const ledgerCount = await db
      .collection(COLLECTIONS.usageLedger)
      .countDocuments({ client_id: testClientId });
    assert.equal(ledgerCount, 2, "Every model call MUST appear in usage_ledger");

    // 3. Verify Founder-only Model Route switching (Handler -> 403, Founder -> 200)
    const handlerPatch = await app.inject({
      method: "PATCH",
      url: "/api/governance/model-routes/fast_check",
      headers: { cookie: handlerCookie },
      payload: { active_env: "prototype" }
    });
    assert.equal(handlerPatch.statusCode, 403, "Handler must not modify model routes");

    const founderPatch = await app.inject({
      method: "PATCH",
      url: "/api/governance/model-routes/fast_check",
      headers: { cookie: founderCookie },
      payload: { active_env: "prototype" }
    });
    assert.equal(founderPatch.statusCode, 200, "Founder can switch model route settings");

    // 4. Verify 2-Retry Ceiling -> Handler Escalation (PRD Section 12)
    let runs = 0;
    const escalation = await executeWithRetryAndEscalation(
      db,
      {
        clientId: testClientId,
        agentName: "seo_onpage",
        jobId: `job_fail_${suffix}`,
        taskLabel: "Audit meta tags"
      },
      async () => {
        runs += 1;
        throw new Error("Simulated validation error");
      },
      2
    );
    assert.equal(escalation.ok, false);
    assert.equal(runs, 3, "Must execute initial attempt + exactly 2 retries before escalating");

    const handlerAlert = await db.collection(COLLECTIONS.notifications).findOne({
      client_id: testClientId,
      recipient_role: "handler"
    });
    assert.ok(handlerAlert, "Must create a Handler escalation notification after 2 retries");

    // 5. Verify Founder Budget Alert on crossing >= 75% of Base ₹900 text cap
    const budgetTrigger = await governedInvoke(db, {
      clientId: testClientId,
      agentName: "page_builder",
      routeKey: "reasoning",
      prompt: "Synthetic high-volume generation test",
      overrideShadowTextCostInr: 720 // 80% of Base ₹900 cap
    });
    assert.equal(budgetTrigger.budgetAlertTriggered, "75% Warning Threshold");

    const founderBudgetAlert = await db.collection(COLLECTIONS.notifications).findOne({
      client_id: testClientId,
      recipient_role: "founder"
    });
    assert.ok(founderBudgetAlert, "Founder must receive budget alert near ₹900 Base text cap");

    // 6. Verify Governance Summary API returns live data
    const summaryRes = await app.inject({
      method: "GET",
      url: "/api/governance/summary",
      headers: { cookie: founderCookie }
    });
    assert.equal(summaryRes.statusCode, 200);
    const summary = summaryRes.json();
    assert.ok(summary.routes.length >= 6);
    assert.ok(summary.clientBudgets.some((b: { clientId: string }) => b.clientId === testClientId));
  } finally {
    const activeDb = getDb();
    if (activeDb) {
      await activeDb.collection(COLLECTIONS.clients).deleteMany({ _id: testClientId as never });
      await activeDb.collection(COLLECTIONS.usageLedger).deleteMany({ client_id: testClientId });
      await activeDb.collection(COLLECTIONS.notifications).deleteMany({ client_id: testClientId });
      await activeDb.collection(COLLECTIONS.events).deleteMany({ client_id: testClientId });
    }
    await app.close();
  }
});
