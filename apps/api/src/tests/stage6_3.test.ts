import assert from "node:assert/strict";
import { COLLECTIONS } from "@bizora/shared";
import { closeMongo, connectMongo } from "../db/index.js";
import { createOnlineOrder, transitionOnlineOrder } from "../services/online-orders.js";
import {
  dispatchExchangeReplacement,
  markOrderCodUndelivered,
  markOrderLostInTransit,
  requestPublicStoreReturnOrExchange,
  verifyReturnItem
} from "../services/returns-engine.js";

async function runStage63Tests() {
  const db = await connectMongo();
  assert.ok(db, "MongoDB Atlas must be connected for Stage 6.3 tests");

  const growthClientId = "cli_aarav_textiles";
  const growthSlug = "aarav-textiles";
  const baseClientId = "cli_urban_threads";
  const baseSlug = "urban-threads";

  const growthProducts = await db
    .collection(COLLECTIONS.products)
    .find({ client_id: growthClientId, stock_available: { $gte: 5 } })
    .limit(2)
    .toArray();
  assert.ok(growthProducts.length >= 2, "Need at least 2 in-stock SKUs on Aarav Textiles for Stage 6.3 tests");

  const skuA = String(growthProducts[0].sku);
  const skuB = String(growthProducts[1].sku);
  const origA = {
    avail: Number(growthProducts[0].stock_available),
    res: Number(growthProducts[0].stock_reserved || 0),
    dmg: Number(growthProducts[0].stock_damaged || 0)
  };
  const origB = {
    avail: Number(growthProducts[1].stock_available),
    res: Number(growthProducts[1].stock_reserved || 0),
    dmg: Number(growthProducts[1].stock_damaged || 0)
  };

  const createdOrderIds: string[] = [];
  const createdReturnIds: string[] = [];
  let createdBaseSku: string | null = null;

  const getStock = async (cid: string, sku: string) => {
    const p = await db.collection(COLLECTIONS.products).findOne({ client_id: cid, sku });
    return {
      avail: Number(p?.stock_available || 0),
      res: Number(p?.stock_reserved || 0),
      dmg: Number(p?.stock_damaged || 0)
    };
  };

  const placeAndFulfill = async (slug: string, cid: string, sku: string, paymentMode: "prepaid" | "cod", deliver: boolean) => {
    const oRes = await createOnlineOrder(db, {
      slug,
      customer: { name: "QA Buyer", phone: "9000000000", address: "12 MG Road", city: "Pune", pincode: "411001" },
      payment_mode: paymentMode,
      items: [{ sku, qty: 1 }]
    });
    assert.equal(oRes.ok, true, `Order creation failed: ${JSON.stringify(oRes)}`);
    if (!oRes.ok) throw new Error("unreachable");
    createdOrderIds.push(oRes.order.id);

    const p1 = await transitionOnlineOrder(db, { clientId: cid, orderIdOrNo: oRes.order.id, nextStatus: "packed", actorUserId: "usr_qa", actorRole: "client_staff" });
    assert.equal(p1.ok, true);
    const p2 = await transitionOnlineOrder(db, { clientId: cid, orderIdOrNo: oRes.order.id, nextStatus: "dispatched", actorUserId: "usr_qa", actorRole: "client_staff" });
    assert.equal(p2.ok, true);
    if (deliver) {
      const p3 = await transitionOnlineOrder(db, { clientId: cid, orderIdOrNo: oRes.order.id, nextStatus: "delivered", actorUserId: "usr_qa", actorRole: "client_staff" });
      assert.equal(p3.ok, true);
    }
    return oRes.order;
  };

  try {
    // 1. SELLABLE RETURN (Mid/High): Verify sellable -> refund initiated + restocked to stock_available + not counted as sale
    const ord1 = await placeAndFulfill(growthSlug, growthClientId, skuA, "prepaid", true);
    assert.equal((await getStock(growthClientId, skuA)).avail, origA.avail - 1);

    const req1 = await requestPublicStoreReturnOrExchange(db, {
      slug: growthSlug,
      orderNo: ord1.order_no,
      type: "return",
      sku: skuA,
      qty: 1,
      reasonCategory: "changed_mind",
      reason: "Color looks slightly different in daylight"
    });
    assert.equal(req1.ok, true, "Growth customer return should succeed");
    if (!req1.ok) throw new Error("unreachable");
    createdReturnIds.push(req1.return_record.id);

    const ver1 = await verifyReturnItem(db, {
      clientId: growthClientId,
      returnId: req1.return_record.id,
      condition: "sellable",
      actorUserId: "usr_qa_staff",
      actorRole: "client_staff"
    });
    assert.equal(ver1.ok, true);
    if (ver1.ok) {
      assert.ok(ver1.return_record.refund_ref?.startsWith("RFD-"), "Refund reference must be initiated");
    }
    const stAfterSellable = await getStock(growthClientId, skuA);
    assert.equal(stAfterSellable.avail, origA.avail, "Sellable return must restock stock_available back to original");
    assert.equal(stAfterSellable.dmg, origA.dmg, "Sellable return must NOT touch stock_damaged");
    const ord1Db = await db.collection(COLLECTIONS.orders).findOne({ _id: ord1.id as never });
    assert.equal(ord1Db?.is_sale_recognized, false, "Returned order must no longer be recognized as sale");
    console.log("PASS 1/6: Sellable return verified, refund initiated, stock_available restocked.");

    // 2. DAMAGED RETURN (PRD §10): Damaged -> stock_damaged ONLY (NEVER sellable!)
    const ord2 = await placeAndFulfill(growthSlug, growthClientId, skuA, "prepaid", true);
    const req2 = await requestPublicStoreReturnOrExchange(db, {
      slug: growthSlug,
      orderNo: ord2.order_no,
      type: "return",
      sku: skuA,
      qty: 1,
      reasonCategory: "damaged",
      reason: "Torn corner in transit"
    });
    assert.equal(req2.ok, true);
    if (!req2.ok) throw new Error("unreachable");
    createdReturnIds.push(req2.return_record.id);

    const ver2 = await verifyReturnItem(db, {
      clientId: growthClientId,
      returnId: req2.return_record.id,
      condition: "damaged",
      actorUserId: "usr_qa_staff",
      actorRole: "client_staff"
    });
    assert.equal(ver2.ok, true);
    const stAfterDamaged = await getStock(growthClientId, skuA);
    assert.equal(stAfterDamaged.avail, origA.avail - 1, "Damaged return MUST NOT add back to stock_available");
    assert.equal(stAfterDamaged.dmg, origA.dmg + 1, "Damaged return MUST increment stock_damaged");
    console.log("PASS 2/6: Damaged return quarantined in stock_damaged ONLY (never sellable).");

    // 3. EXCHANGE (Mid/High): Restock verified original item; reduce replacement AT DISPATCH
    const ord3 = await placeAndFulfill(growthSlug, growthClientId, skuA, "prepaid", true);
    const stBeforeExcA = await getStock(growthClientId, skuA);
    const stBeforeExcB = await getStock(growthClientId, skuB);

    const req3 = await requestPublicStoreReturnOrExchange(db, {
      slug: growthSlug,
      orderNo: ord3.order_no,
      type: "exchange",
      sku: skuA,
      qty: 1,
      reasonCategory: "size_or_fit",
      reason: "Swap for alternative weave",
      replacementSku: skuB
    });
    assert.equal(req3.ok, true);
    if (!req3.ok) throw new Error("unreachable");
    createdReturnIds.push(req3.return_record.id);

    // Replacement SKU B must NOT be reduced yet before dispatch!
    assert.equal((await getStock(growthClientId, skuB)).avail, stBeforeExcB.avail, "Replacement stock must NOT reduce before dispatch");

    const ver3 = await verifyReturnItem(db, {
      clientId: growthClientId,
      returnId: req3.return_record.id,
      condition: "sellable",
      actorUserId: "usr_qa_staff",
      actorRole: "client_staff"
    });
    assert.equal(ver3.ok, true);
    assert.equal((await getStock(growthClientId, skuA)).avail, stBeforeExcA.avail + 1, "Original SKU A must restock on verification");
    assert.equal((await getStock(growthClientId, skuB)).avail, stBeforeExcB.avail, "Replacement SKU B still untouched until dispatch");

    const disp3 = await dispatchExchangeReplacement(db, {
      clientId: growthClientId,
      returnId: req3.return_record.id,
      actorUserId: "usr_qa_staff",
      actorRole: "client_staff"
    });
    assert.equal(disp3.ok, true);
    if (disp3.ok) {
      assert.ok(disp3.exchange.replacement_awb.startsWith("BZR-EXC-"), "Exchange dispatch must book replacement AWB");
    }
    assert.equal((await getStock(growthClientId, skuB)).avail, stBeforeExcB.avail - 1, "Replacement SKU B must reduce by 1 AT DISPATCH");
    console.log("PASS 3/6: Exchange restocked verified item & reduced replacement SKU at dispatch.");

    // 4. COD UNDELIVERED (RTO): Treat as return; restock ONLY AFTER checking
    const stBeforeCod = await getStock(growthClientId, skuA);
    const ord4 = await placeAndFulfill(growthSlug, growthClientId, skuA, "cod", false);
    assert.equal((await getStock(growthClientId, skuA)).avail, stBeforeCod.avail - 1);

    const rto4 = await markOrderCodUndelivered(db, {
      clientId: growthClientId,
      orderIdOrNo: ord4.id,
      actorUserId: "usr_qa_staff",
      actorRole: "client_staff"
    });
    assert.equal(rto4.ok, true);
    if (!rto4.ok) throw new Error("unreachable");
    for (const r of rto4.returns) createdReturnIds.push(r.id);

    // Must NOT restock before checking!
    assert.equal((await getStock(growthClientId, skuA)).avail, stBeforeCod.avail - 1, "COD RTO must wait for staff check before restocking");
    const ver4 = await verifyReturnItem(db, {
      clientId: growthClientId,
      returnId: rto4.returns[0].id,
      condition: "sellable",
      actorUserId: "usr_qa_staff",
      actorRole: "client_staff"
    });
    assert.equal(ver4.ok, true);
    assert.equal((await getStock(growthClientId, skuA)).avail, stBeforeCod.avail, "COD RTO must restock after staff verifies sellable");
    const ord4Db = await db.collection(COLLECTIONS.orders).findOne({ _id: ord4.id as never });
    assert.equal(ord4Db?.is_sale_recognized, false, "COD undelivered must NEVER count as a sale");
    console.log("PASS 4/6: COD Undelivered waited for staff check, then restocked; not a sale.");

    // 5. LOST IN TRANSIT (PRD Acceptance Test #6): Stock stays reduced ONCE; NOT a sale; courier claim filed
    const stBeforeLost = await getStock(growthClientId, skuA);
    const ord5 = await placeAndFulfill(growthSlug, growthClientId, skuA, "prepaid", false);
    assert.equal((await getStock(growthClientId, skuA)).avail, stBeforeLost.avail - 1);

    const lost5 = await markOrderLostInTransit(db, {
      clientId: growthClientId,
      orderIdOrNo: ord5.id,
      actorUserId: "usr_qa_handler",
      actorRole: "handler"
    });
    assert.equal(lost5.ok, true);
    if (lost5.ok) {
      assert.equal(lost5.order.status, "lost_in_transit");
      assert.equal(lost5.order.is_sale_recognized, false);
      assert.ok(lost5.order.courier_claim_ref.startsWith("CLM-"));
    }
    const stAfterLost = await getStock(growthClientId, skuA);
    assert.equal(stAfterLost.avail, stBeforeLost.avail - 1, "Lost-in-transit stock must stay reduced ONCE (neither restocked nor double-reduced)");
    assert.equal(stAfterLost.res, stBeforeLost.res, "Lost-in-transit reserved stock must be 0");
    assert.equal(stAfterLost.dmg, stBeforeLost.dmg, "Lost-in-transit must NOT touch damaged stock");
    console.log("PASS 5/6: Lost-in-transit kept stock reduced once, filed courier claim, excluded from sales.");

    // 6. BASE (ESSENTIAL) PLAN GATING (PRD §6): Wrong/damaged via Handler ONLY; exchange & changed_mind rejected 403
    const baseClient = await db.collection(COLLECTIONS.clients).findOne({ _id: baseClientId as never });
    if (baseClient) {
      createdBaseSku = `QA-BASE-${Date.now().toString().slice(-4)}`;
      await db.collection(COLLECTIONS.products).insertOne({
        _id: `prd_${createdBaseSku}` as never,
        client_id: baseClientId,
        sku: createdBaseSku,
        title: "QA Essential Shirt",
        price_inr: 999,
        stock_available: 10,
        stock_reserved: 0,
        stock_damaged: 0,
        low_stock_threshold: 2,
        active: true,
        original_photo_urls: [],
        created_at: new Date(),
        updated_at: new Date()
      });
      const baseOrd = await placeAndFulfill(baseSlug, baseClientId, createdBaseSku, "prepaid", true);

      const excBlocked = await requestPublicStoreReturnOrExchange(db, {
        slug: baseSlug,
        orderNo: baseOrd.order_no,
        type: "exchange",
        sku: createdBaseSku,
        qty: 1,
        reasonCategory: "size_or_fit",
        reason: "Want another size",
        replacementSku: createdBaseSku
      });
      assert.equal(excBlocked.ok, false);
      if (!excBlocked.ok) assert.equal(excBlocked.status, 403, "Base plan MUST reject exchange with HTTP 403");

      const mindBlocked = await requestPublicStoreReturnOrExchange(db, {
        slug: baseSlug,
        orderNo: baseOrd.order_no,
        type: "return",
        sku: createdBaseSku,
        qty: 1,
        reasonCategory: "changed_mind",
        reason: "Changed my mind"
      });
      assert.equal(mindBlocked.ok, false);
      if (!mindBlocked.ok) assert.equal(mindBlocked.status, 403, "Base plan MUST reject non-wrong/damaged return with HTTP 403");

      const dmgAllowed = await requestPublicStoreReturnOrExchange(db, {
        slug: baseSlug,
        orderNo: baseOrd.order_no,
        type: "return",
        sku: createdBaseSku,
        qty: 1,
        reasonCategory: "damaged",
        reason: "Broken button on arrival"
      });
      assert.equal(dmgAllowed.ok, true, "Base plan MUST allow damaged item return via Handler");
      if (dmgAllowed.ok) {
        assert.equal(dmgAllowed.return_record.routed_via_handler, true);
        createdReturnIds.push(dmgAllowed.return_record.id);
      }
      console.log("PASS 6/6: Essential (Base) plan gated exchanges & general returns (403) and routed damaged return via Handler.");
    }

    console.log("\n✅ ALL 6 STAGE 6.3 / PRD ACCEPTANCE TEST #6 ASSERTIONS PASSED!");
  } finally {
    // Clean up all synthetic QA test artifacts and restore exact original stock snapshots
    if (createdOrderIds.length) {
      await db.collection(COLLECTIONS.orders).deleteMany({ _id: { $in: createdOrderIds as never[] } });
      await db.collection(COLLECTIONS.stockMovements).deleteMany({ order_id: { $in: createdOrderIds } });
      await db.collection(COLLECTIONS.events).deleteMany({ order_id: { $in: createdOrderIds } });
    }
    if (createdReturnIds.length) {
      await db.collection(COLLECTIONS.returns).deleteMany({ _id: { $in: createdReturnIds as never[] } });
      await db.collection(COLLECTIONS.stockMovements).deleteMany({ return_id: { $in: createdReturnIds } });
    }
    if (createdBaseSku) {
      await db.collection(COLLECTIONS.products).deleteOne({ client_id: baseClientId, sku: createdBaseSku });
    }
    await db.collection(COLLECTIONS.products).updateOne(
      { client_id: growthClientId, sku: skuA },
      { $set: { stock_available: origA.avail, stock_reserved: origA.res, stock_damaged: origA.dmg } }
    );
    await db.collection(COLLECTIONS.products).updateOne(
      { client_id: growthClientId, sku: skuB },
      { $set: { stock_available: origB.avail, stock_reserved: origB.res, stock_damaged: origB.dmg } }
    );
    await closeMongo();
  }
}

runStage63Tests().catch((err) => {
  console.error("Stage 6.3 Test FAILED:", err);
  process.exit(1);
});
