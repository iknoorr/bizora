import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS, type PlanTier } from "@bizora/shared";
import { createNotification } from "./notifications.js";
import { resolveClientBySlug } from "./online-orders.js";

export type ReturnRequestType = "return" | "exchange";
export type ReturnReasonCategory = "wrong_item" | "damaged" | "size_or_fit" | "changed_mind" | "other";
export type VerificationCondition = "sellable" | "damaged";

interface OrderItemDoc {
  product_id?: string;
  sku: string;
  title: string;
  qty: number;
  unit_price_inr?: number;
  line_total_inr?: number;
}

/**
 * PRD §10 — Lost in transit:
 * "Stock stays reduced once; not a sale."
 * Marks a dispatched order as lost_in_transit, opens a test courier claim,
 * keeps stock untouched (already deducted once at dispatch), and excludes from Analytics sales.
 */
export async function markOrderLostInTransit(
  db: Db,
  params: {
    clientId: string;
    orderIdOrNo: string;
    actorUserId: string;
    actorRole: string;
    note?: string;
  }
) {
  const { clientId, orderIdOrNo, actorUserId, actorRole, note } = params;
  const order = await db.collection(COLLECTIONS.orders).findOne({
    client_id: clientId,
    channel: "online",
    $or: [{ _id: orderIdOrNo as never }, { order_no: orderIdOrNo }]
  });

  if (!order) {
    return { ok: false as const, status: 404, error: `Online order "${orderIdOrNo}" not found.` };
  }
  if (String(order.status) !== "dispatched") {
    return {
      ok: false as const,
      status: 400,
      error: `Only dispatched parcels can be marked Lost in Transit (current status: "${order.status}").`
    };
  }

  const now = new Date();
  const orderId = String(order._id);
  const orderNo = String(order.order_no);
  const claimRef = `CLM-${now.getFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  const courierPartner =
    String((order.courier as Record<string, unknown> | undefined)?.partner || order.courier_partner || "Shiprocket Sandbox (Test Mode)");
  const items = (Array.isArray(order.items) ? order.items : []) as OrderItemDoc[];
  const timelineNote =
    note?.trim() ||
    `Parcel marked Lost in Transit. Stock stays reduced once (not restocked); NOT counted as a sale. Courier claim ${claimRef} filed.`;

  // Record 0-delta audit movement so stock_movements explicitly documents lost_in_transit without double-reducing stock
  for (const item of items) {
    const idemKey = `lost:${orderId}:${item.sku}`;
    try {
      await db.collection(COLLECTIONS.stockMovements).insertOne({
        client_id: clientId,
        product_id: item.product_id || null,
        sku: item.sku,
        order_id: orderId,
        order_no: orderNo,
        movement_type: "lost_in_transit",
        delta_available: 0,
        delta_reserved: 0,
        delta_damaged: 0,
        note: `Lost in transit (${claimRef}) — stock stays reduced once, excluded from sales`,
        source: "returns_engine",
        idempotency_key: idemKey,
        recorded_by: actorUserId,
        created_at: now
      });
    } catch (err: unknown) {
      if ((err as { code?: number })?.code !== 11000) throw err;
    }
  }

  const timelineEntry = {
    status: "lost_in_transit",
    at: now.toISOString(),
    actor: `${actorRole}:${actorUserId}`,
    note: timelineNote
  };

  await Promise.all([
    db.collection(COLLECTIONS.orders).updateOne(
      { _id: orderId as never, client_id: clientId },
      {
        $set: {
          status: "lost_in_transit",
          is_sale_recognized: false,
          courier_partner: courierPartner,
          courier_claim_status: "filed",
          courier_claim_ref: claimRef,
          lost_reported_at: now,
          updated_at: now
        },
        $push: { timeline: timelineEntry } as never
      }
    ),
    db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: "online_order.lost_in_transit",
      order_id: orderId,
      order_no: orderNo,
      courier_claim_ref: claimRef,
      total_inr: Number(order.total_inr || 0),
      created_at: now,
      expires_at: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
    }),
    createNotification(db, {
      clientId,
      recipientRole: "client_owner",
      severity: "warn",
      title: `Lost in Transit — ${orderNo} (Claim ${claimRef})`,
      body: `Order ${orderNo} (₹${Number(order.total_inr || 0).toLocaleString("en-IN")}) was marked Lost in Transit. Stock stays reduced once and it is excluded from sales revenue.`,
      dedupeKey: `lost_in_transit:${orderId}`
    })
  ]);

  return {
    ok: true as const,
    order: {
      id: orderId,
      order_no: orderNo,
      status: "lost_in_transit",
      is_sale_recognized: false,
      courier_claim_status: "filed",
      courier_claim_ref: claimRef,
      courier_partner: courierPartner,
      total_inr: Number(order.total_inr || 0)
    }
  };
}

/**
 * PRD §10 — Unpaid or undelivered cash on delivery (COD RTO):
 * "Treat as return; restock after checking."
 * Creates a pending_verification return record; stock only updates when staff verifies condition (sellable vs damaged).
 */
export async function markOrderCodUndelivered(
  db: Db,
  params: {
    clientId: string;
    orderIdOrNo: string;
    actorUserId: string;
    actorRole: string;
    note?: string;
  }
) {
  const { clientId, orderIdOrNo, actorUserId, actorRole, note } = params;
  const order = await db.collection(COLLECTIONS.orders).findOne({
    client_id: clientId,
    channel: "online",
    $or: [{ _id: orderIdOrNo as never }, { order_no: orderIdOrNo }]
  });

  if (!order) {
    return { ok: false as const, status: 404, error: `Online order "${orderIdOrNo}" not found.` };
  }
  if (String(order.payment_mode || "prepaid") !== "cod") {
    return {
      ok: false as const,
      status: 400,
      error: `Order ${order.order_no} is a prepaid order. COD Undelivered applies only to Cash on Delivery orders.`
    };
  }
  if (String(order.status) !== "dispatched") {
    return {
      ok: false as const,
      status: 400,
      error: `Only dispatched COD orders can be marked Unpaid / Undelivered (current status: "${order.status}").`
    };
  }

  const now = new Date();
  const orderId = String(order._id);
  const orderNo = String(order.order_no);
  const items = (Array.isArray(order.items) ? order.items : []) as OrderItemDoc[];
  const createdReturns: Array<Record<string, unknown>> = [];

  for (const item of items) {
    const retId = `ret_${crypto.randomBytes(6).toString("hex")}`;
    const retDoc = {
      _id: retId as never,
      client_id: clientId,
      order_id: orderId,
      order_no: orderNo,
      sku: item.sku,
      title: item.title,
      qty: Number(item.qty || 1),
      refund_inr: 0,
      type: "cod_undelivered",
      reason_category: "cod_undelivered",
      reason: note?.trim() || "Unpaid / undelivered COD parcel returned to shop (awaiting staff inspection)",
      condition: "pending",
      verification_status: "pending_verification",
      stock_effect: "pending",
      refund_status: "not_applicable_cod",
      status: "pending_inspection",
      requested_by: actorUserId,
      requested_by_role: actorRole,
      is_sample_data: false,
      created_at: now,
      updated_at: now
    };
    await db.collection(COLLECTIONS.returns).insertOne(retDoc);
    createdReturns.push({ id: retId, ...retDoc });
  }

  const timelineEntry = {
    status: "cod_undelivered",
    at: now.toISOString(),
    actor: `${actorRole}:${actorUserId}`,
    note: note?.trim() || "COD parcel unpaid / undelivered. Treated as return — waiting for staff to check item before restocking."
  };

  await Promise.all([
    db.collection(COLLECTIONS.orders).updateOne(
      { _id: orderId as never, client_id: clientId },
      {
        $set: {
          status: "cod_undelivered",
          is_sale_recognized: false,
          payment_status: "cod_unpaid_rto",
          updated_at: now
        },
        $push: { timeline: timelineEntry } as never
      }
    ),
    db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: "online_order.cod_undelivered",
      order_id: orderId,
      order_no: orderNo,
      return_ids: createdReturns.map((r) => String(r._id)),
      created_at: now,
      expires_at: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
    })
  ]);

  return {
    ok: true as const,
    order_no: orderNo,
    status: "cod_undelivered",
    is_sale_recognized: false,
    returns: createdReturns.map((r) => ({
      id: String(r._id),
      order_no: orderNo,
      sku: r.sku,
      qty: r.qty,
      type: r.type,
      verification_status: r.verification_status,
      status: r.status
    }))
  };
}

/**
 * PRD §6 & §10 — Request Return or Exchange (from Storefront Customer OR Staff/Handler):
 * - Base (Essential) plan: wrong or damaged items ONLY, routed via Handler (exchanges blocked with HTTP 403).
 * - Mid (Growth) & High (Elite): full Returns and Exchanges supported.
 */
export async function requestOrderReturnOrExchange(
  db: Db,
  params: {
    clientId: string;
    orderIdOrNo: string;
    type: ReturnRequestType;
    sku?: string;
    qty?: number;
    reasonCategory: ReturnReasonCategory;
    reason: string;
    replacementSku?: string;
    requestedBy: string;
    requestedByRole: string;
  }
) {
  const { clientId, orderIdOrNo, type, reasonCategory, reason, replacementSku, requestedBy, requestedByRole } = params;

  const [clientDoc, order] = await Promise.all([
    db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
    db.collection(COLLECTIONS.orders).findOne({
      client_id: clientId,
      channel: "online",
      $or: [{ _id: orderIdOrNo as never }, { order_no: { $regex: new RegExp(`^${orderIdOrNo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") } }]
    })
  ]);

  if (!clientDoc) {
    return { ok: false as const, status: 404, error: "Client not found." };
  }
  if (!order) {
    return { ok: false as const, status: 404, error: `Online order "${orderIdOrNo}" not found.` };
  }

  const planTier = (String(clientDoc.plan_tier || "base") as PlanTier);
  const currentStatus = String(order.status);
  if (currentStatus !== "delivered") {
    return {
      ok: false as const,
      status: 400,
      error: `Returns and exchanges can only be requested on delivered orders (current status: "${currentStatus}").`
    };
  }

  // PRD §6 Plan Gating!
  if (planTier === "base") {
    if (type === "exchange") {
      return {
        ok: false as const,
        status: 403,
        error: "Exchanges are available on Bizora Growth & Elite plans. Essential plan supports wrong or damaged item returns via your Bizora Handler."
      };
    }
    if (reasonCategory !== "wrong_item" && reasonCategory !== "damaged") {
      return {
        ok: false as const,
        status: 403,
        error: "Bizora Essential plan supports returns for wrong or damaged items only (handled via your Bizora Handler)."
      };
    }
  }

  const items = (Array.isArray(order.items) ? order.items : []) as OrderItemDoc[];
  const targetSku = (params.sku || items[0]?.sku || "").trim();
  const matchedItem = items.find((it) => it.sku.toLowerCase() === targetSku.toLowerCase());
  if (!matchedItem) {
    return { ok: false as const, status: 400, error: `SKU "${targetSku}" was not part of order ${order.order_no}.` };
  }

  const reqQty = Math.max(1, Math.min(Number(params.qty || matchedItem.qty || 1), Number(matchedItem.qty || 1)));
  const orderId = String(order._id);
  const orderNo = String(order.order_no);

  const existingOpen = await db.collection(COLLECTIONS.returns).findOne({
    client_id: clientId,
    order_id: orderId,
    sku: matchedItem.sku,
    status: { $nin: ["cancelled", "rejected"] }
  });
  if (existingOpen) {
    return {
      ok: false as const,
      status: 409,
      error: `A ${existingOpen.type} request (${existingOpen._id}) already exists for ${matchedItem.sku} on order ${orderNo}.`
    };
  }

  let repDoc: Record<string, unknown> | null = null;
  if (type === "exchange") {
    const cleanRepSku = (replacementSku || "").trim();
    if (!cleanRepSku) {
      return { ok: false as const, status: 400, error: "Please select a replacement SKU for the exchange." };
    }
    const foundRep = await db.collection(COLLECTIONS.products).findOne({
      client_id: clientId,
      sku: cleanRepSku,
      active: { $ne: false }
    });
    if (!foundRep) {
      return { ok: false as const, status: 404, error: `Replacement SKU "${cleanRepSku}" not found in catalogue.` };
    }
    if (Number(foundRep.stock_available || 0) < reqQty) {
      return {
        ok: false as const,
        status: 409,
        error: `Replacement SKU "${foundRep.title}" (${cleanRepSku}) only has ${Number(foundRep.stock_available || 0)} unit(s) available.`
      };
    }
    repDoc = foundRep as Record<string, unknown>;
  }

  const now = new Date();
  const retId = `ret_${crypto.randomBytes(6).toString("hex")}`;
  const unitPrice = Number(matchedItem.unit_price_inr || Number(matchedItem.line_total_inr || 0) / Math.max(1, matchedItem.qty));
  const refundInr = type === "return" ? Math.round(unitPrice * reqQty) : 0;
  const routedViaHandler = planTier === "base";

  const returnDoc = {
    _id: retId as never,
    client_id: clientId,
    order_id: orderId,
    order_no: orderNo,
    sku: matchedItem.sku,
    title: matchedItem.title,
    qty: reqQty,
    refund_inr: refundInr,
    type,
    reason_category: reasonCategory,
    reason: reason.trim() || reasonCategory,
    condition: "pending",
    verification_status: "pending_verification",
    stock_effect: "pending",
    refund_status: type === "return" ? "pending_verification" : "exchange_no_refund",
    refund_ref: null as string | null,
    replacement_sku: repDoc ? String(repDoc.sku) : null,
    replacement_title: repDoc ? String(repDoc.title || repDoc.sku) : null,
    replacement_dispatched: false,
    replacement_awb: null as string | null,
    routed_via_handler: routedViaHandler,
    status: "requested",
    requested_by: requestedBy,
    requested_by_role: requestedByRole,
    verified_by: null as string | null,
    verified_at: null as Date | null,
    is_sample_data: false,
    created_at: now,
    updated_at: now
  };

  await db.collection(COLLECTIONS.returns).insertOne(returnDoc);

  const nextOrderStatus = type === "exchange" ? "exchange_requested" : "return_requested";
  const timelineEntry = {
    status: nextOrderStatus,
    at: now.toISOString(),
    actor: `${requestedByRole}:${requestedBy}`,
    note:
      type === "exchange"
        ? `Exchange requested for ${matchedItem.sku} × ${reqQty} → replacement ${String(repDoc?.sku)}. Awaiting staff check of returned item.`
        : `Return requested (${reasonCategory}: ${reason.trim()}). ${routedViaHandler ? "Routed via Bizora Handler (Essential plan)." : "Awaiting client staff verification before refund & restock."}`
  };

  await Promise.all([
    db.collection(COLLECTIONS.orders).updateOne(
      { _id: orderId as never, client_id: clientId },
      {
        $set: { status: nextOrderStatus, updated_at: now },
        $push: { timeline: timelineEntry } as never
      }
    ),
    db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: type === "exchange" ? "exchange.requested" : "return.requested",
      order_id: orderId,
      order_no: orderNo,
      return_id: retId,
      sku: matchedItem.sku,
      qty: reqQty,
      created_at: now,
      expires_at: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
    }),
    createNotification(db, {
      clientId,
      recipientRole: routedViaHandler ? "handler" : "client_owner",
      severity: "info",
      title: `${type === "exchange" ? "Exchange" : "Return"} Request — ${orderNo}`,
      body: `${matchedItem.title} (${matchedItem.sku} × ${reqQty}) requested by ${requestedByRole}. Verify item condition in Shop Billing & Stock.`,
      dedupeKey: `ret_req:${retId}`
    })
  ]);

  return {
    ok: true as const,
    return_record: {
      id: retId,
      order_no: orderNo,
      sku: matchedItem.sku,
      title: matchedItem.title,
      qty: reqQty,
      type,
      reason_category: reasonCategory,
      reason: returnDoc.reason,
      refund_inr: refundInr,
      replacement_sku: returnDoc.replacement_sku,
      replacement_title: returnDoc.replacement_title,
      routed_via_handler: routedViaHandler,
      verification_status: returnDoc.verification_status,
      status: returnDoc.status
    }
  };
}

/**
 * Public storefront wrapper for customer return/exchange requests by store slug + order number.
 */
export async function requestPublicStoreReturnOrExchange(
  db: Db,
  params: {
    slug: string;
    orderNo: string;
    type: ReturnRequestType;
    sku?: string;
    qty?: number;
    reasonCategory: ReturnReasonCategory;
    reason: string;
    replacementSku?: string;
  }
) {
  const clientDoc = await resolveClientBySlug(db, params.slug);
  if (!clientDoc) {
    return { ok: false as const, status: 404, error: `Storefront "${params.slug}" not found.` };
  }
  return requestOrderReturnOrExchange(db, {
    clientId: String(clientDoc._id),
    orderIdOrNo: params.orderNo,
    type: params.type,
    sku: params.sku,
    qty: params.qty,
    reasonCategory: params.reasonCategory,
    reason: params.reason,
    replacementSku: params.replacementSku,
    requestedBy: "customer_storefront",
    requestedByRole: "end_customer"
  });
}

/**
 * PRD §10 — Staff / Handler Item Verification:
 * - condition = "sellable" → restock into stock_available (+qty)
 * - condition = "damaged"  → quarantine ONLY into stock_damaged (+qty); NEVER sellable!
 * - For Returns: initiates test-mode refund, updates order to returned / returned_damaged, sets is_sale_recognized: false.
 * - For COD Undelivered: restocks (or quarantines if damaged) after checking; stays is_sale_recognized: false.
 * - For Exchanges: restocks verified original item (or quarantines if damaged); replacement stock reduces on dispatch!
 */
export async function verifyReturnItem(
  db: Db,
  params: {
    clientId: string;
    returnId: string;
    condition: VerificationCondition;
    actorUserId: string;
    actorRole: string;
    note?: string;
  }
) {
  const { clientId, returnId, condition, actorUserId, actorRole, note } = params;
  const retDoc = await db.collection(COLLECTIONS.returns).findOne({
    _id: returnId as never,
    client_id: clientId
  });

  if (!retDoc) {
    return { ok: false as const, status: 404, error: `Return record "${returnId}" not found.` };
  }
  if (String(retDoc.verification_status) === "verified") {
    return { ok: false as const, status: 409, error: `Return ${returnId} was already verified (${retDoc.condition}).` };
  }

  const now = new Date();
  const sku = String(retDoc.sku);
  const qty = Number(retDoc.qty || 1);
  const retType = String(retDoc.type || "return");
  const orderId = String(retDoc.order_id);
  const orderNo = String(retDoc.order_no);

  const prod = await db.collection(COLLECTIONS.products).findOne({ client_id: clientId, sku });
  const idemKey = `ret_verify:${returnId}`;

  // Apply exact PRD §10 stock movement (idempotent via unique idempotency_key)
  const deltaAvail = condition === "sellable" ? qty : 0;
  const deltaDamaged = condition === "damaged" ? qty : 0;
  const movementType = condition === "sellable" ? "return_sellable" : "return_damaged";
  const stockEffect = condition === "sellable" ? "restocked_available" : "moved_to_damaged";

  try {
    await db.collection(COLLECTIONS.stockMovements).insertOne({
      client_id: clientId,
      product_id: prod ? String(prod._id) : null,
      sku,
      order_id: orderId,
      order_no: orderNo,
      return_id: returnId,
      movement_type: movementType,
      delta_available: deltaAvail,
      delta_reserved: 0,
      delta_damaged: deltaDamaged,
      note:
        condition === "sellable"
          ? `Verified sellable by ${actorRole} — restocked +${qty} to available stock`
          : `Verified DAMAGED by ${actorRole} — moved +${qty} to damaged quarantine (not sellable)`,
      source: "returns_verification",
      idempotency_key: idemKey,
      recorded_by: actorUserId,
      created_at: now
    });

    if (prod) {
      await db.collection(COLLECTIONS.products).updateOne(
        { _id: prod._id, client_id: clientId },
        {
          $inc: condition === "sellable" ? { stock_available: qty } : { stock_damaged: qty },
          $set: { updated_at: now }
        }
      );
    }
  } catch (err: unknown) {
    if ((err as { code?: number })?.code !== 11000) throw err;
  }

  let refundStatus = String(retDoc.refund_status || "not_applicable");
  let refundRef: string | null = null;
  let nextReturnStatus = "completed";
  let nextOrderStatus = condition === "damaged" ? "returned_damaged" : "returned";
  let nextSaleRecognized = false;

  if (retType === "return") {
    refundRef = `RFD-${now.getFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    refundStatus = "refund_initiated_test_mode";
    nextReturnStatus = "completed";
    nextOrderStatus = condition === "damaged" ? "returned_damaged" : "returned";
    nextSaleRecognized = false;
  } else if (retType === "cod_undelivered") {
    refundStatus = "not_applicable_cod";
    nextReturnStatus = "completed";
    nextOrderStatus = condition === "damaged" ? "cod_rto_damaged" : "cod_rto_restocked";
    nextSaleRecognized = false;
  } else if (retType === "exchange") {
    refundStatus = "exchange_verified";
    nextReturnStatus = "verified_awaiting_dispatch";
    nextOrderStatus = "exchange_verified";
    nextSaleRecognized = true; // customer receives replacement on dispatch
  }

  const timelineNote =
    note?.trim() ||
    (retType === "exchange"
      ? `Original item (${sku} × ${qty}) verified ${condition} (${condition === "sellable" ? "restocked to available" : "quarantined in damaged stock"}). Ready to dispatch replacement ${String(retDoc.replacement_sku || "")}.`
      : retType === "cod_undelivered"
        ? `COD returned parcel verified ${condition}: ${condition === "sellable" ? `+${qty} restocked to available inventory.` : `+${qty} quarantined in damaged stock (not sellable).`}`
        : `Return verified ${condition}. Test refund ${refundRef} initiated (₹${Number(retDoc.refund_inr || 0).toLocaleString("en-IN")}); ${condition === "sellable" ? `+${qty} restocked to available inventory.` : `+${qty} moved to damaged stock (not sellable).`}`);

  await Promise.all([
    db.collection(COLLECTIONS.returns).updateOne(
      { _id: returnId as never, client_id: clientId },
      {
        $set: {
          condition,
          verification_status: "verified",
          stock_effect: stockEffect,
          refund_status: refundStatus,
          refund_ref: refundRef,
          status: nextReturnStatus,
          verified_by: actorUserId,
          verified_by_role: actorRole,
          verified_at: now,
          verification_note: note?.trim() || null,
          updated_at: now
        }
      }
    ),
    db.collection(COLLECTIONS.orders).updateOne(
      { _id: orderId as never, client_id: clientId },
      {
        $set: {
          status: nextOrderStatus,
          is_sale_recognized: nextSaleRecognized,
          updated_at: now
        },
        $push: {
          timeline: {
            status: nextOrderStatus,
            at: now.toISOString(),
            actor: `${actorRole}:${actorUserId}`,
            note: timelineNote
          }
        } as never
      }
    ),
    db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      { $set: { last_inventory_sync_at: now, updated_at: now } }
    ),
    db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: `return.verified_${condition}`,
      return_id: returnId,
      order_id: orderId,
      order_no: orderNo,
      sku,
      qty,
      condition,
      stock_effect: stockEffect,
      refund_ref: refundRef,
      created_at: now,
      expires_at: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
    })
  ]);

  const updatedProduct = await db.collection(COLLECTIONS.products).findOne({ client_id: clientId, sku });
  return {
    ok: true as const,
    return_record: {
      id: returnId,
      order_no: orderNo,
      type: retType,
      sku,
      qty,
      condition,
      verification_status: "verified",
      stock_effect: stockEffect,
      refund_status: refundStatus,
      refund_ref: refundRef,
      status: nextReturnStatus,
      replacement_sku: retDoc.replacement_sku || null
    },
    stock_snapshot: updatedProduct
      ? {
          sku,
          stock_available: Number(updatedProduct.stock_available || 0),
          stock_reserved: Number(updatedProduct.stock_reserved || 0),
          stock_damaged: Number(updatedProduct.stock_damaged || 0)
        }
      : null
  };
}

/**
 * PRD §10 — Exchange Replacement Dispatch:
 * "Restock verified item; reduce replacement at dispatch."
 * Atomically reduces replacement_sku stock_available at dispatch time & books a test courier AWB.
 */
export async function dispatchExchangeReplacement(
  db: Db,
  params: {
    clientId: string;
    returnId: string;
    actorUserId: string;
    actorRole: string;
    note?: string;
  }
) {
  const { clientId, returnId, actorUserId, actorRole, note } = params;
  const retDoc = await db.collection(COLLECTIONS.returns).findOne({
    _id: returnId as never,
    client_id: clientId
  });

  if (!retDoc) {
    return { ok: false as const, status: 404, error: `Exchange record "${returnId}" not found.` };
  }
  if (String(retDoc.type) !== "exchange") {
    return { ok: false as const, status: 400, error: `Record ${returnId} is a "${retDoc.type}", not an exchange.` };
  }
  if (String(retDoc.verification_status) !== "verified") {
    return {
      ok: false as const,
      status: 400,
      error: "Please verify the returned original item first (sellable or damaged) before dispatching the replacement."
    };
  }
  if (retDoc.replacement_dispatched) {
    return { ok: false as const, status: 409, error: `Replacement for exchange ${returnId} was already dispatched (AWB: ${retDoc.replacement_awb}).` };
  }

  const replacementSku = String(retDoc.replacement_sku || "");
  const qty = Number(retDoc.qty || 1);
  const now = new Date();
  const orderId = String(retDoc.order_id);
  const orderNo = String(retDoc.order_no);

  // Atomically reduce replacement stock AT DISPATCH (PRD §10!)
  const updatedRep = await db.collection(COLLECTIONS.products).findOneAndUpdate(
    {
      client_id: clientId,
      sku: replacementSku,
      active: { $ne: false },
      stock_available: { $gte: qty }
    },
    {
      $inc: { stock_available: -qty },
      $set: { updated_at: now }
    },
    { returnDocument: "after" }
  );

  if (!updatedRep) {
    return {
      ok: false as const,
      status: 409,
      error: `Replacement SKU "${replacementSku}" does not have ${qty} available unit(s) to dispatch.`
    };
  }

  const replacementAwb = `BZR-EXC-${now.getFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

  try {
    await db.collection(COLLECTIONS.stockMovements).insertOne({
      client_id: clientId,
      product_id: String(updatedRep._id),
      sku: replacementSku,
      order_id: orderId,
      order_no: orderNo,
      return_id: returnId,
      movement_type: "exchange_replacement_dispatch",
      delta_available: -qty,
      delta_reserved: 0,
      delta_damaged: 0,
      note: `Exchange replacement dispatched (${replacementAwb}) — reduced ${replacementSku} by ${qty}`,
      source: "returns_engine",
      idempotency_key: `exc_dispatch:${returnId}`,
      recorded_by: actorUserId,
      created_at: now
    });
  } catch (err: unknown) {
    if ((err as { code?: number })?.code !== 11000) throw err;
  }

  const timelineNote =
    note?.trim() ||
    `Exchange replacement ${replacementSku} × ${qty} dispatched via Shiprocket Sandbox (AWB: ${replacementAwb}). Replacement stock reduced at dispatch.`;

  await Promise.all([
    db.collection(COLLECTIONS.returns).updateOne(
      { _id: returnId as never, client_id: clientId },
      {
        $set: {
          replacement_dispatched: true,
          replacement_awb: replacementAwb,
          replacement_dispatched_at: now,
          status: "completed",
          updated_at: now
        }
      }
    ),
    db.collection(COLLECTIONS.orders).updateOne(
      { _id: orderId as never, client_id: clientId },
      {
        $set: {
          status: "exchanged",
          is_sale_recognized: true,
          updated_at: now
        },
        $push: {
          timeline: {
            status: "exchanged",
            at: now.toISOString(),
            actor: `${actorRole}:${actorUserId}`,
            note: timelineNote
          }
        } as never
      }
    ),
    db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      { $set: { last_inventory_sync_at: now, updated_at: now } }
    ),
    db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: "exchange.replacement_dispatched",
      return_id: returnId,
      order_id: orderId,
      order_no: orderNo,
      replacement_sku: replacementSku,
      replacement_awb: replacementAwb,
      qty,
      created_at: now,
      expires_at: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
    })
  ]);

  return {
    ok: true as const,
    exchange: {
      id: returnId,
      order_no: orderNo,
      status: "completed",
      replacement_sku: replacementSku,
      replacement_awb: replacementAwb,
      replacement_stock_available: Number(updatedRep.stock_available || 0)
    }
  };
}

/**
 * List returns, exchanges, COD RTOs & lost-in-transit orders for a client (Staff PWA + Client Owner + Handler).
 */
export async function listReturnsForClient(db: Db, clientId: string) {
  const [returns, lostOrders] = await Promise.all([
    db
      .collection(COLLECTIONS.returns)
      .find({ client_id: clientId })
      .sort({ is_sample_data: 1, created_at: -1 })
      .limit(80)
      .toArray(),
    db
      .collection(COLLECTIONS.orders)
      .find({ client_id: clientId, status: "lost_in_transit" })
      .sort({ is_sample_data: 1, updated_at: -1 })
      .limit(40)
      .toArray()
  ]);

  return {
    ok: true as const,
    client_id: clientId,
    returns: returns.map((r) => ({
      id: String(r._id),
      order_id: String(r.order_id || ""),
      order_no: String(r.order_no || ""),
      sku: String(r.sku || ""),
      title: String(r.title || r.sku || ""),
      qty: Number(r.qty || 1),
      type: String(r.type || "return"),
      reason_category: String(r.reason_category || ""),
      reason: String(r.reason || ""),
      condition: String(r.condition || "pending"),
      verification_status: String(r.verification_status || (r.status === "completed" ? "verified" : "pending_verification")),
      stock_effect: String(r.stock_effect || "pending"),
      refund_inr: Number(r.refund_inr || 0),
      refund_status: String(r.refund_status || ""),
      refund_ref: r.refund_ref ? String(r.refund_ref) : null,
      replacement_sku: r.replacement_sku ? String(r.replacement_sku) : null,
      replacement_title: r.replacement_title ? String(r.replacement_title) : null,
      replacement_dispatched: Boolean(r.replacement_dispatched),
      replacement_awb: r.replacement_awb ? String(r.replacement_awb) : null,
      routed_via_handler: Boolean(r.routed_via_handler),
      status: String(r.status || "requested"),
      is_sample_data: Boolean(r.is_sample_data),
      created_at: r.created_at,
      verified_at: r.verified_at || null
    })),
    lost_in_transit: lostOrders.map((o) => ({
      id: String(o._id),
      order_no: String(o.order_no || ""),
      total_inr: Number(o.total_inr || 0),
      items: Array.isArray(o.items) ? o.items : [],
      courier_partner: String(o.courier_partner || (o.courier as Record<string, unknown> | undefined)?.partner || "Courier Partner"),
      courier_claim_status: String(o.courier_claim_status || "filed"),
      courier_claim_ref: o.courier_claim_ref ? String(o.courier_claim_ref) : null,
      is_sale_recognized: Boolean(o.is_sale_recognized),
      is_sample_data: Boolean(o.is_sample_data),
      lost_reported_at: o.lost_reported_at || o.updated_at || o.created_at
    }))
  };
}
