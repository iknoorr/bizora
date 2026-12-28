import test from "node:test";
import assert from "node:assert/strict";
import { ALL_COLLECTION_NAMES, PLANS_CONFIG } from "@bizora/shared";
import { buildServer } from "./server.js";

test("PRD Section 11: exact 23 MongoDB collections are defined", () => {
  assert.equal(ALL_COLLECTION_NAMES.length, 23);
  assert.equal(new Set(ALL_COLLECTION_NAMES).size, 23);
  assert.ok(ALL_COLLECTION_NAMES.includes("stock_movements"));
  assert.ok(ALL_COLLECTION_NAMES.includes("usage_ledger"));
  assert.ok(ALL_COLLECTION_NAMES.includes("model_routes"));
});

test("PRD Section 6 & 12: plan fees and shadow text budgets match spec", () => {
  assert.equal(PLANS_CONFIG.base.setupFeeInr, 29999);
  assert.equal(PLANS_CONFIG.base.monthlyFeeInr, 12999);
  assert.equal(PLANS_CONFIG.base.textBudgetCapInr, 900);

  assert.equal(PLANS_CONFIG.mid.setupFeeInr, 70000);
  assert.equal(PLANS_CONFIG.mid.monthlyFeeInr, 27999);
  assert.equal(PLANS_CONFIG.mid.textBudgetCapInr, 1800);

  assert.equal(PLANS_CONFIG.high.setupFeeInr, 199999);
  assert.equal(PLANS_CONFIG.high.monthlyFeeInr, 74999);
  assert.equal(PLANS_CONFIG.high.textBudgetCapInr, 4200);
});

test("Feature 1.1 API: /api/health, /api/public/plans, and static prototype screens work", async () => {
  const app = await buildServer();
  try {
    const healthRes = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(healthRes.statusCode, 200);
    const health = healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.database.expectedCollectionsCount, 23);

    const plansRes = await app.inject({ method: "GET", url: "/api/public/plans" });
    assert.equal(plansRes.statusCode, 200);
    const plansBody = plansRes.json();
    assert.equal(plansBody.plans.length, 3);
    assert.equal(plansBody.byTier.base.setupFeeInr, 29999);

    const landingRes = await app.inject({
      method: "GET",
      url: "/landing-page/PublicLandingPage.html"
    });
    assert.equal(landingRes.statusCode, 200);
    assert.match(landingRes.body, /BIZORA/);

    // Verify MCP Layer status endpoint & auth protection on /api/mcp/rpc
    const mcpStatusRes = await app.inject({ method: "GET", url: "/api/mcp/status" });
    assert.equal(mcpStatusRes.statusCode, 200);
    const mcpStatus = mcpStatusRes.json();
    assert.equal(mcpStatus.ok, true);
    assert.equal(mcpStatus.toolCount, 8);

    const unauthedRpc = await app.inject({
      method: "POST",
      url: "/api/mcp/rpc",
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" }
    });
    assert.equal(unauthedRpc.statusCode, 401);

    // Verify protected client dashboard rejects unauthenticated requests
    const unauthedDash = await app.inject({ method: "GET", url: "/api/client/dashboard" });
    assert.equal(unauthedDash.statusCode, 401);

    // Verify server files and .env are NEVER served statically
    const envRes = await app.inject({ method: "GET", url: "/.env" });
    assert.notEqual(envRes.statusCode, 200);
    const srcRes = await app.inject({ method: "GET", url: "/apps/api/src/server.ts" });
    assert.notEqual(srcRes.statusCode, 200);
  } finally {
    await app.close();
  }
});
