import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "./server.js";
import { connectMongo, getDb, initializeDatabase, seedDemoAccounts } from "./db/index.js";
import { clearSampleDataset, SAMPLE_BATCH_ID } from "./services/sample-dataset.js";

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

test("Stage 3 Feature 3.1: 90-day anonymized textile sample dataset loads idempotently, obeys stock/return/lost rules, isolates tenants, and clears without touching real data", async () => {
  const db = await connectMongo();
  assert.ok(db, "MongoDB Atlas must be connected for Stage 3.1 verification");
  await initializeDatabase(db);
  await seedDemoAccounts(db);

  const app = await buildServer();
  try {
    const aaravCookie = await loginAs(app, "aarav@aaravtextiles.in", "Bizora123");
    const priyaCookie = await loginAs(app, "priya@urbanthreads.in", "Bizora123");

    // Ensure clean starting state for Aarav & Priya sample batches
    await clearSampleDataset(db, "cli_aarav_textiles");
    await clearSampleDataset(db, "cli_urban_threads");

    // Snapshot Aarav's real non-sample SKUs & bills BEFORE loading sample data
    const realProductsBefore = await db
      .collection(COLLECTIONS.products)
      .countDocuments({ client_id: "cli_aarav_textiles", sample_batch_id: { $ne: SAMPLE_BATCH_ID } });
    const realOrdersBefore = await db
      .collection(COLLECTIONS.orders)
      .countDocuments({ client_id: "cli_aarav_textiles", sample_batch_id: { $ne: SAMPLE_BATCH_ID } });

    // 1. Load 90-day textile sample dataset for Aarav
    const loadRes = await app.inject({
      method: "POST",
      url: "/api/sample-data/load",
      headers: { cookie: aaravCookie },
      payload: {}
    });
    assert.equal(loadRes.statusCode, 201, loadRes.body);
    const loaded = loadRes.json();
    assert.equal(loaded.ok, true);
    assert.equal(loaded.meta.is_sample_data, true);
    assert.equal(loaded.loaded, true);

    // Check PRD §14 Stage 3 mandatory ingredients:
    assert.equal(loaded.counts.sampleProducts, 10, "Must insert 10 anonymized textile SKUs");
    assert.ok(loaded.counts.sampleOrders >= 60, `Expected >=60 90-day orders, got ${loaded.counts.sampleOrders}`);
    assert.ok(loaded.counts.shopOrders >= 25, "Must include shop orders");
    assert.ok(loaded.counts.onlineOrders >= 25, "Must include online orders");
    assert.equal(loaded.counts.returnsSellable, 2, "Must include 2 sellable returns");
    assert.equal(loaded.counts.returnsDamaged, 1, "Must include 1 damaged return");
    assert.equal(loaded.counts.lostParcels, 1, "Must include exactly 1 lost-in-transit parcel");
    assert.ok(loaded.counts.lowStockSkus >= 1, "Must include at least 1 low-stock SKU");
    assert.ok(loaded.revenueInr.lostExcluded > 0, "Lost parcel value must be excluded from recognized revenue");
    assert.ok(loaded.bestSellers.length === 3, "Must report top 3 best sellers");
    assert.ok(loaded.slowMovers.length === 3, "Must report slow movers");
    assert.equal(loaded.lowStockItems[0].sku, "TX-KRT-108", "TX-KRT-108 must be flagged low stock");
    assert.equal(loaded.lowStockItems[0].stockAvailable, 3, "TX-KRT-108 must end at 3 units (<= threshold 8)");

    // Check damaged return stock rule: TX-SAR-109 started 22, sold 4 (1 shop + 1 sellable ret + 1 damaged ret + 1 lost),
    // sellable return added +1 back -> stock_available = 19, stock_damaged = 1!
    const sar109 = await db
      .collection(COLLECTIONS.products)
      .findOne({ client_id: "cli_aarav_textiles", sku: "TX-SAR-109" });
    assert.ok(sar109, "TX-SAR-109 must exist");
    assert.equal(sar109.stock_available, 19, "Damaged return & lost parcel must NOT restore stock_available");
    assert.equal(sar109.stock_damaged, 1, "Damaged return must increment stock_damaged");

    // 2. Verify idempotent reload (no duplicate records)
    const reloadRes = await app.inject({
      method: "POST",
      url: "/api/sample-data/load",
      headers: { cookie: aaravCookie },
      payload: {}
    });
    assert.equal(reloadRes.statusCode, 201);
    assert.equal(reloadRes.json().counts.sampleOrders, loaded.counts.sampleOrders);

    // 3. Verify analytics overview propagates meta.is_sample_data = true for Aarav
    const ovAarav = await app.inject({
      method: "GET",
      url: "/api/analytics/overview",
      headers: { cookie: aaravCookie }
    });
    assert.equal(ovAarav.statusCode, 200);
    assert.equal(ovAarav.json().meta.is_sample_data, true);
    assert.equal(ovAarav.json().kpis.lostParcelsCount, 1);
    assert.equal(ovAarav.json().kpis.returnsDamagedCount, 1);

    // 4. Verify strict cross-tenant isolation: Priya must NOT see Aarav's sample data
    const statusPriya = await app.inject({
      method: "GET",
      url: "/api/sample-data/status",
      headers: { cookie: priyaCookie }
    });
    assert.equal(statusPriya.statusCode, 200);
    assert.equal(statusPriya.json().loaded, false, "Priya must NOT inherit Aarav's sample dataset");

    // 5. Clear sample dataset and verify real user SKUs/bills are 100% preserved
    const clearRes = await app.inject({
      method: "DELETE",
      url: "/api/sample-data/clear",
      headers: { cookie: aaravCookie }
    });
    assert.equal(clearRes.statusCode, 200);
    assert.equal(clearRes.json().loaded, false);
    assert.ok(clearRes.json().deletedCount > 80);

    const realProductsAfter = await db
      .collection(COLLECTIONS.products)
      .countDocuments({ client_id: "cli_aarav_textiles", sample_batch_id: { $ne: SAMPLE_BATCH_ID } });
    const realOrdersAfter = await db
      .collection(COLLECTIONS.orders)
      .countDocuments({ client_id: "cli_aarav_textiles", sample_batch_id: { $ne: SAMPLE_BATCH_ID } });
    assert.equal(realProductsAfter, realProductsBefore, "Real SKUs must remain intact after clearing sample data");
    assert.equal(realOrdersAfter, realOrdersBefore, "Real shop bills must remain intact after clearing sample data");

    const ovAfterClear = await app.inject({
      method: "GET",
      url: "/api/analytics/overview",
      headers: { cookie: aaravCookie }
    });
    assert.equal(ovAfterClear.json().meta.is_sample_data, false, "meta.is_sample_data must flip back to false on clean slate");
  } finally {
    await app.close();
    const dbRef = getDb();
    if (dbRef) {
      // Leave clean slate or load fresh sample data? Keep clean slate so user tests Load button themselves!
      await clearSampleDataset(dbRef, "cli_aarav_textiles");
    }
  }
});
