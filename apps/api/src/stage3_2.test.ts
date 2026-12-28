import assert from "node:assert/strict";
import test from "node:test";
import { buildServer } from "./server.js";
import { connectMongo, getDb, initializeDatabase, seedDemoAccounts } from "./db/index.js";
import { clearSampleDataset } from "./services/sample-dataset.js";

async function loginAs(
  app: Awaited<ReturnType<typeof buildServer>>,
  email: string,
  password: string
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password }
  });
  assert.equal(res.statusCode, 200, `Login failed: ${res.body}`);
  const setCookie = res.headers["set-cookie"];
  const raw = Array.isArray(setCookie) ? setCookie[0] : String(setCookie || "");
  return raw.split(";")[0];
}

test("Stage 3 Feature 3.2: Analytics overview & AI Assistant report best sellers, slow movers, returns (sellable vs damaged), low stock, lost parcel, and Sample Data flags", async () => {
  const db = await connectMongo();
  assert.ok(db, "MongoDB Atlas must be connected for Stage 3.2 verification");
  await initializeDatabase(db);
  await seedDemoAccounts(db);

  const app = await buildServer();
  try {
    const aaravCookie = await loginAs(app, "aarav@aaravtextiles.in", "Bizora123");

    // 1. Load 90-day sample textile dataset
    const loadRes = await app.inject({
      method: "POST",
      url: "/api/sample-data/load",
      headers: { cookie: aaravCookie },
      payload: {}
    });
    assert.equal(loadRes.statusCode, 201);

    // 2. Verify /api/analytics/overview exposes Stage 3.2 rich merchandising & exceptions arrays
    const ovRes = await app.inject({
      method: "GET",
      url: "/api/analytics/overview",
      headers: { cookie: aaravCookie }
    });
    assert.equal(ovRes.statusCode, 200);
    const ov = ovRes.json();
    assert.equal(ov.meta.is_sample_data, true, "meta.is_sample_data must be true");
    assert.equal(ov.bestSellers.length, 3, "Must return top 3 best sellers");
    assert.equal(ov.bestSellers[0].sku, "TX-KRT-102", "TX-KRT-102 should be #1 best seller (31 units)");
    assert.equal(ov.slowMovers.length, 3, "Must return 3 slow movers");
    assert.ok(
      ov.slowMovers.some((s: { sku: string }) => s.sku === "TX-TBL-106" || s.sku === "TX-CSH-107"),
      "Slow movers must include TX-TBL-106 / TX-CSH-107"
    );
    assert.ok(ov.monthlyTrend.length >= 3, `Expected >=3 monthly trend buckets across 90 days, got ${ov.monthlyTrend.length}`);
    assert.equal(ov.returnsDetail.sellableCount, 2);
    assert.equal(ov.returnsDetail.damagedCount, 1);
    assert.equal(ov.lostParcels.length, 1);
    assert.equal(ov.lostParcels[0].sku, "TX-SAR-109");
    assert.equal(ov.kpis.lostParcelsCount, 1);
    assert.equal(ov.kpis.returnsDamagedCount, 1);

    // 3. Verify /api/ai/chat answers merchandising & exceptions query accurately with [Sample Data] label
    const aiRes = await app.inject({
      method: "POST",
      url: "/api/ai/chat",
      headers: { cookie: aaravCookie },
      payload: {
        message: "What are my best sellers, slow items, low stock, returns, and lost parcels?",
        agent_name: "inventory",
        route_key: "reasoning"
      }
    });
    assert.equal(aiRes.statusCode, 200, aiRes.body);
    const ai = aiRes.json();
    assert.equal(ai.ok, true);
    assert.equal(ai.meta.is_sample_data, true, "Backend metadata tracks sample data silently");
    assert.match(ai.reply, /TX-KRT-102/, "AI reply must cite top best seller TX-KRT-102");
    assert.match(ai.reply, /TX-KRT-108/, "AI reply must cite low-stock SKU TX-KRT-108");
    assert.match(ai.reply, /2 sellable/i, "AI reply must cite 2 sellable returns");
    assert.match(ai.reply, /1 damaged/i, "AI reply must cite 1 damaged return");
    assert.match(ai.reply, /NOT counted as sale/i, "AI reply must note lost parcel excluded from sales");

    // 4. Clear sample dataset -> verify meta.is_sample_data flips back to false
    const clearRes = await app.inject({
      method: "DELETE",
      url: "/api/sample-data/clear",
      headers: { cookie: aaravCookie }
    });
    assert.equal(clearRes.statusCode, 200);
    const ovClean = await app.inject({
      method: "GET",
      url: "/api/analytics/overview",
      headers: { cookie: aaravCookie }
    });
    assert.equal(ovClean.json().meta.is_sample_data, false);
    assert.equal(ovClean.json().lostParcels.length, 0);
  } finally {
    await app.close();
    const dbRef = getDb();
    if (dbRef) await clearSampleDataset(dbRef, "cli_aarav_textiles");
  }
});
