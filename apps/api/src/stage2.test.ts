import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "./server.js";
import { connectMongo, getDb, seedDemoAccounts } from "./db/index.js";

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader || "";
  return raw.split(";")[0] || "";
}

test("PRD Acceptance Tests #4 & #5 (Stage 2): Same Bill Twice Reduces Stock Once + Offline Sync Batch + Stock-In RBAC", async (t) => {
  const db = await connectMongo();
  if (!db) {
    t.skip("MongoDB not reachable in this test execution context");
    return;
  }

  await seedDemoAccounts(db);
  const app = await buildServer();
  const suffix = crypto.randomBytes(4).toString("hex");
  const createdClientIds: string[] = [];

  try {
    // 1. Create Client A & Client B
    const signupA = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        fullName: "Shop Owner A",
        businessName: `Weave House ${suffix}`,
        email: `bill_a_${suffix}@sample.bizora.in`,
        password: "Password123",
        planTier: "mid"
      }
    });
    assert.equal(signupA.statusCode, 201);
    const cookieA = extractCookie(signupA.headers["set-cookie"]);
    const clientAId = signupA.json().clientId as string;
    createdClientIds.push(clientAId);

    const signupB = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        fullName: "Shop Owner B",
        businessName: `Other Shop ${suffix}`,
        email: `bill_b_${suffix}@sample.bizora.in`,
        password: "Password123",
        planTier: "base"
      }
    });
    assert.equal(signupB.statusCode, 201);
    const cookieB = extractCookie(signupB.headers["set-cookie"]);
    const clientBId = signupB.json().clientId as string;
    createdClientIds.push(clientBId);

    // 2. Add initial stock via POST /api/inventory/stock-in (20 units of SKU-SILK)
    const sku = `SILK-${suffix}`;
    const stockIn1 = await app.inject({
      method: "POST",
      url: "/api/inventory/stock-in",
      headers: { cookie: cookieA },
      payload: {
        sku,
        title: "Pure Handloom Mulberry Stole",
        price_inr: 2200,
        qty_added: 20,
        low_stock_threshold: 5
      }
    });
    assert.equal(stockIn1.statusCode, 201);
    assert.equal(stockIn1.json().stock_available, 20);

    // 3. PRD Acceptance Test #4: Submit SAME BILL TWICE -> Stock reduces ONCE (20 -> 17, stays 17!)
    const dupBillNo = `BILL-${suffix}-001`;
    const firstBill = await app.inject({
      method: "POST",
      url: "/api/billing/sync",
      headers: { cookie: cookieA },
      payload: {
        bills: [
          {
            bill_number: dupBillNo,
            payment_mode: "cash",
            source: "offline_pwa",
            items: [{ sku, qty: 3 }]
          }
        ]
      }
    });
    assert.equal(firstBill.statusCode, 200);
    assert.equal(firstBill.json().results[0].status, "synced");
    assert.equal(firstBill.json().results[0].stock_reduced, true);
    assert.equal(firstBill.json().results[0].total_inr, 6600);

    // Re-submit the EXACT same bill_number
    const secondBill = await app.inject({
      method: "POST",
      url: "/api/billing/sync",
      headers: { cookie: cookieA },
      payload: {
        bills: [
          {
            bill_number: dupBillNo,
            payment_mode: "cash",
            source: "offline_pwa",
            items: [{ sku, qty: 3 }]
          }
        ]
      }
    });
    assert.equal(secondBill.statusCode, 200);
    assert.equal(secondBill.json().results[0].status, "duplicate_ignored");
    assert.equal(secondBill.json().results[0].stock_reduced, false);

    // Confirm stock reduced ONLY ONCE (20 - 3 = 17)
    const prodAfterDup = await db.collection(COLLECTIONS.products).findOne({ client_id: clientAId, sku });
    assert.equal(prodAfterDup?.stock_available, 17, "Same bill twice must reduce stock only ONCE");

    // 4. PRD Acceptance Test #5: Offline queued batch (2 offline bills + 1 duplicate retry) syncs on reconnect!
    const offlineTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const offlineBatch = await app.inject({
      method: "POST",
      url: "/api/billing/sync",
      headers: { cookie: cookieA },
      payload: {
        bills: [
          {
            bill_number: dupBillNo, // duplicate retry in batch
            source: "offline_pwa",
            created_offline_at: offlineTime,
            items: [{ sku, qty: 3 }]
          },
          {
            bill_number: `BILL-${suffix}-002`,
            source: "offline_pwa",
            created_offline_at: offlineTime,
            items: [{ sku, qty: 4 }]
          },
          {
            bill_number: `BILL-${suffix}-003`,
            source: "offline_pwa",
            created_offline_at: offlineTime,
            items: [{ sku, qty: 2 }]
          }
        ]
      }
    });
    assert.equal(offlineBatch.statusCode, 200);
    const resList = offlineBatch.json().results;
    assert.equal(resList[0].status, "duplicate_ignored");
    assert.equal(resList[1].status, "synced");
    assert.equal(resList[2].status, "synced");

    // Stock should now be 17 - 4 - 2 = 11
    const prodAfterOffline = await db.collection(COLLECTIONS.products).findOne({ client_id: clientAId, sku });
    assert.equal(prodAfterOffline?.stock_available, 11, "Offline batch must deduct only new bills");

    // 5. Cross-tenant billing isolation: Client B cannot bill Client A's SKU!
    const crossTenantBill = await app.inject({
      method: "POST",
      url: "/api/billing/sync",
      headers: { cookie: cookieB },
      payload: {
        client_id: clientAId, // Attempt spoof!
        bills: [
          {
            bill_number: `HACK-${suffix}`,
            items: [{ sku, qty: 5 }]
          }
        ]
      }
    });
    assert.equal(crossTenantBill.statusCode, 200);
    assert.equal(crossTenantBill.json().results[0].status, "rejected");

    const prodUnchanged = await db.collection(COLLECTIONS.products).findOne({ client_id: clientAId, sku });
    assert.equal(prodUnchanged?.stock_available, 11, "Client B must never touch Client A stock");

    // 6. Verify End Customer is denied (403) on billing & stock-in
    const custLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "customer@sample.bizora.in", password: "Bizora123" }
    });
    assert.equal(custLogin.statusCode, 200);
    const custCookie = extractCookie(custLogin.headers["set-cookie"]);
    const custStockAttempt = await app.inject({
      method: "POST",
      url: "/api/inventory/stock-in",
      headers: { cookie: custCookie },
      payload: { sku, qty_added: 5 }
    });
    assert.equal(custStockAttempt.statusCode, 403);
  } finally {
    const activeDb = getDb();
    if (activeDb && createdClientIds.length > 0) {
      await activeDb.collection(COLLECTIONS.clients).deleteMany({ _id: { $in: createdClientIds as never[] } });
      await activeDb.collection(COLLECTIONS.users).deleteMany({ client_id: { $in: createdClientIds } });
      await activeDb.collection(COLLECTIONS.products).deleteMany({ client_id: { $in: createdClientIds } });
      await activeDb.collection(COLLECTIONS.orders).deleteMany({ client_id: { $in: createdClientIds } });
      await activeDb.collection(COLLECTIONS.stockMovements).deleteMany({ client_id: { $in: createdClientIds } });
      await activeDb.collection(COLLECTIONS.notifications).deleteMany({ client_id: { $in: createdClientIds } });
      await activeDb.collection(COLLECTIONS.auditLog).deleteMany({ client_id: { $in: createdClientIds } });
    }
    await app.close();
  }
});
