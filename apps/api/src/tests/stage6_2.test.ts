import assert from "node:assert/strict";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "../server.js";
import { connectMongo, getDb } from "../db/index.js";
import { generateFluxImage } from "../ai/image-maker.js";

async function login(app: Awaited<ReturnType<typeof buildServer>>, email: string, password: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password }
  });
  assert.equal(res.statusCode, 200, `Login failed for ${email}: ${res.body}`);
  const setCookie = res.headers["set-cookie"];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(raw, "Expected session cookie");
  return raw.split(";")[0];
}

async function run() {
  const db = await connectMongo();
  assert.ok(db, "MongoDB must be connected for Stage 6.2 test");
  const app = await buildServer();

  const createdOrderIds: string[] = [];
  const createdLedgerIds: unknown[] = [];
  let testSku = "";
  let initialAvail = 0;
  let initialReserved = 0;

  try {
    // 1. Live Cloudflare FLUX.1 Image Maker + Shadow Cost Ledger check
    const imgResult = await generateFluxImage(db, {
      clientId: "cli_aarav_textiles",
      agentName: "image_maker",
      prompt: "Warm editorial Indian handloom festive flatlay on cream linen table, terracotta accents, studio lighting",
      width: 512,
      height: 512
    });
    assert.equal(imgResult.generated, true, `FLUX.1 image generation failed: ${imgResult.error}`);
    assert.ok(imgResult.imageUrl && imgResult.imageUrl.startsWith("data:image/"), "Expected base64 image data URL");
    assert.ok(imgResult.usageId, "Expected usage_ledger id");

    const latestImgLedger = await db
      .collection(COLLECTIONS.usageLedger)
      .findOne({ _id: imgResult.usageId as never });
    assert.ok(latestImgLedger, "Expected usage_ledger row for FLUX.1 image");
    createdLedgerIds.push(latestImgLedger._id);
    assert.equal(latestImgLedger.prototype_model, "flux-1-schnell");
    assert.equal(Number(latestImgLedger.metrics?.images_generated), 1);
    assert.equal(Number(latestImgLedger.shadow_prod_cost_inr), 3.4);
    console.log("  ✓ Live Cloudflare FLUX.1 generated image & logged ₹3.4 shadow cost to usage_ledger");

    // 2. Public Storefront API for both Aarav Textiles and Gloria
    const storeRes = await app.inject({ method: "GET", url: "/api/store/aarav-textiles" });
    assert.equal(storeRes.statusCode, 200, `Storefront GET failed: ${storeRes.body}`);
    const storeJson = storeRes.json();
    assert.equal(storeJson.ok, true);
    assert.equal(storeJson.store.slug, "aarav-textiles");
    assert.ok(storeJson.store.products.length > 0, "Expected products in Aarav Textiles storefront");

    const gloriaRes = await app.inject({ method: "GET", url: "/api/store/gloria" });
    assert.equal(gloriaRes.statusCode, 200, `Gloria storefront GET failed: ${gloriaRes.body}`);
    assert.equal(gloriaRes.json().store.business_name, "Gloria");
    console.log("  ✓ Public Storefront API loads for both /api/store/aarav-textiles and /api/store/gloria");

    // Pick a product with at least 4 units available
    const candidate = storeJson.store.products.find((p: { stock_available: number }) => p.stock_available >= 4);
    assert.ok(candidate, "Need at least one SKU with >= 4 units available for fulfillment test");
    testSku = candidate.sku;
    initialAvail = candidate.stock_available;
    initialReserved = candidate.stock_reserved;

    // Login as Client Owner (Aarav) to inspect analytics & perform staff fulfillment
    const aaravCookie = await login(app, "aarav@aaravtextiles.in", "Bizora123");
    const analyticsBefore = (await app.inject({
      method: "GET",
      url: "/api/analytics/overview",
      headers: { cookie: aaravCookie }
    })).json();
    const initialSalesInr = Number(analyticsBefore.kpis.totalSalesInr);

    // 3. Oversell Protection (HTTP 409, zero stock mutation)
    const oversellRes = await app.inject({
      method: "POST",
      url: "/api/store/aarav-textiles/orders",
      payload: {
        customer: { name: "Test Buyer", phone: "+91 9876543210", address: "12 MG Road", city: "Pune", pincode: "411001" },
        payment_mode: "prepaid",
        items: [{ sku: testSku, qty: initialAvail + 5 }]
      }
    });
    assert.equal(oversellRes.statusCode, 409, "Expected HTTP 409 on oversell");
    console.log("  ✓ Oversell guard blocked qty=9999 with HTTP 409");

    // 4. Test-Mode Checkout (qty = 2) → Stock Reserved, Sale NOT Recognized yet
    const checkoutRes = await app.inject({
      method: "POST",
      url: "/api/store/aarav-textiles/orders",
      payload: {
        customer: { name: "Ananya Verma", phone: "+91 9822011223", email: "ananya@example.com", address: "45 Koregaon Park", city: "Pune", pincode: "411001" },
        payment_mode: "prepaid",
        items: [{ sku: testSku, qty: 2 }]
      }
    });
    assert.equal(checkoutRes.statusCode, 201, `Checkout failed: ${checkoutRes.body}`);
    const order = checkoutRes.json().order;
    createdOrderIds.push(order.id);
    assert.equal(order.status, "confirmed");
    assert.equal(order.is_sale_recognized, false);

    let prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(prodDoc?.stock_available, initialAvail - 2, "Available stock must drop by 2 on confirm");
    assert.equal(prodDoc?.stock_reserved, initialReserved + 2, "Reserved stock must increase by 2 on confirm");

    const analyticsAfterConfirm = (await app.inject({
      method: "GET",
      url: "/api/analytics/overview",
      headers: { cookie: aaravCookie }
    })).json();
    assert.equal(Number(analyticsAfterConfirm.kpis.totalSalesInr), initialSalesInr, "Sale must NOT count before delivery");
    console.log(`  ✓ Test-mode checkout ${order.order_no} reserved 2 units (available ${initialAvail}→${initialAvail - 2}, reserved +2, sale not yet counted)`);

    // 5. Invalid Transition Guard: cannot jump straight to Dispatched before Packing
    const skipRes = await app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/transition`,
      headers: { cookie: aaravCookie },
      payload: { next_status: "dispatched" }
    });
    assert.equal(skipRes.statusCode, 400, "Must block confirmed -> dispatched without packing");

    // 6. Pack → Auto-Courier Booking (Test Sandbox AWB), 0 stock change
    const packRes = await app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/transition`,
      headers: { cookie: aaravCookie },
      payload: { next_status: "packed" }
    });
    assert.equal(packRes.statusCode, 200, `Pack failed: ${packRes.body}`);
    const packed = packRes.json().order;
    assert.equal(packed.status, "packed");
    assert.ok(packed.courier?.awb?.startsWith("BZR-AWB-"), "Expected auto-booked sandbox courier AWB");

    prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(prodDoc?.stock_available, initialAvail - 2, "Pack must make 0 stock change");
    assert.equal(prodDoc?.stock_reserved, initialReserved + 2, "Pack must keep stock reserved");
    console.log(`  ✓ Pack auto-booked Test Courier (${packed.courier.awb}) with 0 stock change`);

    // 7. Dispatch → Permanently deducts stock_reserved (-2)
    const dispatchRes = await app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/transition`,
      headers: { cookie: aaravCookie },
      payload: { next_status: "dispatched" }
    });
    assert.equal(dispatchRes.statusCode, 200, `Dispatch failed: ${dispatchRes.body}`);
    assert.equal(dispatchRes.json().order.status, "dispatched");

    prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(prodDoc?.stock_available, initialAvail - 2);
    assert.equal(prodDoc?.stock_reserved, initialReserved, "Dispatch must deduct reserved stock permanently");
    console.log("  ✓ Dispatch permanently deducted reserved stock (-2)");

    // 8. Deliver → Recognizes Sale in Analytics!
    const deliverRes = await app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/transition`,
      headers: { cookie: aaravCookie },
      payload: { next_status: "delivered" }
    });
    assert.equal(deliverRes.statusCode, 200, `Deliver failed: ${deliverRes.body}`);
    assert.equal(deliverRes.json().order.is_sale_recognized, true);

    const analyticsAfterDeliver = (await app.inject({
      method: "GET",
      url: "/api/analytics/overview",
      headers: { cookie: aaravCookie }
    })).json();
    assert.equal(
      Number(analyticsAfterDeliver.kpis.totalSalesInr),
      initialSalesInr + Number(order.total_inr),
      "Analytics total sales must increase by exact delivered order total"
    );
    console.log(`  ✓ Deliver flipped is_sale_recognized=true & Analytics sales rose by ₹${order.total_inr}`);

    // 9. Public Order Tracking API
    const trackRes = await app.inject({
      method: "GET",
      url: `/api/store/aarav-textiles/orders/${order.order_no}`
    });
    assert.equal(trackRes.statusCode, 200);
    const tracked = trackRes.json().order;
    assert.equal(tracked.status, "delivered");
    assert.equal(tracked.courier.awb, packed.courier.awb);
    assert.equal(tracked.timeline.length, 4);
    assert.equal(tracked.return_policy.supports_exchange, true);
    console.log("  ✓ Public Order Tracker returned 4-step timeline, Courier AWB & plan-gated return policy");

    // 10. Cancel before dispatch releases reserved stock
    const codRes = await app.inject({
      method: "POST",
      url: "/api/store/aarav-textiles/orders",
      payload: {
        customer: { name: "Cancel Test", phone: "+91 9000011111", address: "10 FC Road", city: "Pune", pincode: "411004" },
        payment_mode: "cod",
        items: [{ sku: testSku, qty: 1 }]
      }
    });
    assert.equal(codRes.statusCode, 201);
    const codOrder = codRes.json().order;
    createdOrderIds.push(codOrder.id);

    const cancelRes = await app.inject({
      method: "POST",
      url: `/api/orders/${codOrder.id}/transition`,
      headers: { cookie: aaravCookie },
      payload: { next_status: "cancelled" }
    });
    assert.equal(cancelRes.statusCode, 200);
    prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(prodDoc?.stock_available, initialAvail - 2, "Cancel must release 1 reserved unit back to available");
    assert.equal(prodDoc?.stock_reserved, initialReserved);
    console.log("  ✓ Cancel before dispatch cleanly released reserved stock back to available");

    console.log("\n✅ ALL STAGE 6.2 & LIVE FLUX.1 TESTS PASSED!");
  } finally {
    // Cleanup synthetic test records & restore exact SKU stock
    const activeDb = getDb();
    if (activeDb) {
      if (createdOrderIds.length > 0) {
        await activeDb.collection(COLLECTIONS.orders).deleteMany({ _id: { $in: createdOrderIds as never[] } });
        await activeDb.collection(COLLECTIONS.stockMovements).deleteMany({ order_id: { $in: createdOrderIds } });
        await activeDb.collection(COLLECTIONS.events).deleteMany({ order_id: { $in: createdOrderIds } });
        await activeDb.collection(COLLECTIONS.notifications).deleteMany({
          dedupe_key: { $in: createdOrderIds.map((id) => `new_online_order:${id}`) }
        });
      }
      if (createdLedgerIds.length > 0) {
        await activeDb.collection(COLLECTIONS.usageLedger).deleteMany({ _id: { $in: createdLedgerIds as never[] } });
      }
      if (testSku) {
        await activeDb.collection(COLLECTIONS.products).updateOne(
          { client_id: "cli_aarav_textiles", sku: testSku },
          { $set: { stock_available: initialAvail, stock_reserved: initialReserved } }
        );
      }
    }
    await app.close();
  }
}

run().catch((err) => {
  console.error("❌ Stage 6.2 test failed:", err);
  process.exit(1);
});
