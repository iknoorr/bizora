import crypto from "node:crypto";
import { ObjectId, type Db } from "mongodb";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier } from "@bizora/shared";
import { createNotification } from "./notifications.js";

export interface OnlineOrderItemInput {
  sku: string;
  qty: number;
}

export interface CreateOnlineOrderInput {
  slug: string;
  customer: {
    name: string;
    phone: string;
    email?: string;
    address: string;
    city: string;
    pincode: string;
  };
  payment_mode: "prepaid" | "cod";
  items: OnlineOrderItemInput[];
  note?: string;
}

export type TransitionTargetStatus = "packed" | "dispatched" | "delivered" | "cancelled";

export function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function getClientPublicSlug(clientDoc: Record<string, unknown>): string {
  const explicit = typeof clientDoc.slug === "string" ? clientDoc.slug.trim() : "";
  if (explicit) return slugifyName(explicit);
  const display = typeof clientDoc.display_name === "string" ? clientDoc.display_name : String(clientDoc._id || "store");
  return slugifyName(display) || "store";
}

export async function resolveClientBySlug(db: Db, rawSlug: string): Promise<Record<string, unknown> | null> {
  const normalized = slugifyName(rawSlug || "");
  if (!normalized) return null;

  const direct = await db.collection(COLLECTIONS.clients).findOne({
    $or: [{ slug: normalized }, { slug: rawSlug.trim() }, { _id: rawSlug.trim() as never }]
  });
  if (direct) return direct as Record<string, unknown>;

  const allClients = await db.collection(COLLECTIONS.clients).find({}).limit(200).toArray();
  for (const c of allClients) {
    const doc = c as Record<string, unknown>;
    if (getClientPublicSlug(doc) === normalized) return doc;
    if (slugifyName(String(doc.display_name || "")) === normalized) return doc;
  }
  return null;
}

function getReturnPolicyForTier(planTier: PlanTier) {
  if (planTier === "base") {
    return {
      tier: "base",
      summary: "Wrong or damaged items only — handled directly by your Bizora Handler.",
      supports_exchange: false,
      supports_general_return: false
    };
  }
  return {
    tier: planTier,
    summary: "Full return & exchange supported within 7 days of delivery (subject to item verification).",
    supports_exchange: true,
    supports_general_return: true
  };
}

export async function getPublicStorefrontPayload(db: Db, rawSlug: string, draftId?: string, chatMsgId?: string) {
  const clientDoc = await resolveClientBySlug(db, rawSlug);
  if (!clientDoc) {
    return { ok: false as const, status: 404, error: `Storefront "${rawSlug}" was not found.` };
  }

  const clientId = String(clientDoc._id);
  const slug = getClientPublicSlug(clientDoc);
  const businessName = String(clientDoc.display_name || "Bizora Store");
  const industry = String(clientDoc.industry || "Retail & MSME");
  const planTier = (String(clientDoc.plan_tier || "base") as PlanTier);
  const planCfg = PLANS_CONFIG[planTier] || PLANS_CONFIG.base;

  let chatMsgQuery: Record<string, unknown> | null = null;
  if (chatMsgId && chatMsgId.trim()) {
    const raw = chatMsgId.trim();
    chatMsgQuery = ObjectId.isValid(raw)
      ? { _id: new ObjectId(raw), client_id: clientId }
      : { _id: raw as never, client_id: clientId };
  }

  const [products, activeContext, stagedDraftDoc, chatMsgDoc] = await Promise.all([
    db
      .collection(COLLECTIONS.products)
      .find({ client_id: clientId, active: { $ne: false } })
      .sort({ is_sample_data: 1, sku: 1 })
      .limit(120)
      .toArray(),
    db
      .collection(COLLECTIONS.contextVersions)
      .findOne({ client_id: clientId, is_active: true }, { sort: { version_no: -1 } }),
    draftId && draftId.trim()
      ? db.collection(COLLECTIONS.drafts).findOne({ _id: draftId.trim() as never, client_id: clientId })
      : Promise.resolve(null),
    chatMsgQuery
      ? db.collection(COLLECTIONS.agentMessages).findOne(chatMsgQuery)
      : Promise.resolve(null)
  ]);

  const publishedWebsite = (clientDoc.published_website as Record<string, unknown> | undefined) || null;
  const chatStaged = (chatMsgDoc?.staged_draft as Record<string, unknown> | undefined) || null;
  const chatBlueprint = (chatStaged?.website_blueprint as Record<string, unknown> | undefined) || null;
  const draftBlueprint = (stagedDraftDoc?.website_blueprint as Record<string, unknown> | undefined) || null;
  const savedBlueprint = chatBlueprint || draftBlueprint || (publishedWebsite?.blueprint as Record<string, unknown> | undefined) || null;
  const isDraftPreview = Boolean(chatBlueprint || draftBlueprint);

  const fallbackBlueprint = {
    business_name: businessName,
    industry,
    plan_website_scope: planCfg.websiteScope,
    announcement_banner: `${businessName} Online Store • Test Mode Checkout (Nothing is charged)`,
    hero_image_url: null as string | null,
    pages: [
      {
        slug: "home",
        title: "Home",
        headline: `${businessName} — Crafted for Everyday Excellence`,
        subheadline: `Explore our live ${industry} collection powered by Bizora.`,
        body: activeContext?.structured_summary
          ? String(activeContext.structured_summary).slice(0, 420)
          : `Welcome to ${businessName}. Every product below reflects real-time stock straight from our shop inventory.`,
        cta_label: "Shop Live Catalogue",
        highlights: ["Live Shop & Online Stock Sync", "Verified Quality", "Test Mode Checkout"]
      },
      {
        slug: "about",
        title: "About Us",
        headline: `About ${businessName}`,
        subheadline: `${industry} • Built on authentic craft & transparent service`,
        body: `Every order placed on this storefront automatically reserves real inventory from ${businessName}'s shop ledger so you never purchase out-of-stock items.`,
        cta_label: "Explore Products",
        highlights: ["Real-Time Inventory", "Direct Business Support"]
      },
      {
        slug: "shipping-returns",
        title: "Shipping & Returns",
        headline: "Shipping, Courier & Returns",
        subheadline: getReturnPolicyForTier(planTier).summary,
        body: "Orders are packed by our shop team with automated courier tracking. Enter your Order Number in Track Order at any time to follow your parcel status.",
        cta_label: "Track an Order",
        highlights: ["Automated Courier AWB", "Live Order Tracking"]
      }
    ]
  };

  const blueprint = savedBlueprint || fallbackBlueprint;

  const publicProducts = products.map((p) => {
    const avail = Number(p.stock_available || 0);
    const reserved = Number(p.stock_reserved || 0);
    const photos = Array.isArray(p.original_photo_urls)
      ? (p.original_photo_urls as unknown[]).map((u) => String(u)).filter(Boolean)
      : [];
    return {
      product_id: String(p._id),
      sku: String(p.sku),
      title: String(p.title || p.sku),
      price_inr: Number(p.price_inr || 0),
      stock_available: avail,
      stock_reserved: reserved,
      in_stock: avail > 0,
      low_stock: avail > 0 && avail <= Number(p.low_stock_threshold ?? 5),
      original_photo_urls: photos
    };
  });

  return {
    ok: true as const,
    store: {
      client_id: clientId,
      slug,
      business_name: businessName,
      industry,
      plan_tier: planTier,
      plan_label: planCfg.displayName,
      website_published: Boolean(publishedWebsite?.blueprint),
      is_draft_preview: isDraftPreview,
      draft_id: isDraftPreview ? String(stagedDraftDoc?._id) : null,
      draft_round_no: isDraftPreview ? Number(stagedDraftDoc?.round_no || 1) : null,
      published_at: publishedWebsite?.published_at || null,
      return_policy: getReturnPolicyForTier(planTier),
      test_mode_notice: "Test Mode Checkout — Demo order flow only. No real money is charged and no real parcel is booked.",
      hero_image_url: (blueprint as { hero_image_url?: string | null }).hero_image_url || null,
      blueprint,
      products: publicProducts
    }
  };
}

export async function createOnlineOrder(db: Db, input: CreateOnlineOrderInput) {
  const clientDoc = await resolveClientBySlug(db, input.slug);
  if (!clientDoc) {
    return { ok: false as const, status: 404, error: `Storefront "${input.slug}" not found.` };
  }

  const clientId = String(clientDoc._id);
  const slug = getClientPublicSlug(clientDoc);
  const businessName = String(clientDoc.display_name || "Bizora Store");
  const now = new Date();

  // Merge duplicate SKU lines
  const merged = new Map<string, number>();
  for (const item of input.items) {
    const sku = item.sku.trim();
    if (!sku || item.qty <= 0) continue;
    merged.set(sku, (merged.get(sku) || 0) + item.qty);
  }
  const requestedLines = Array.from(merged.entries()).map(([sku, qty]) => ({ sku, qty }));
  if (requestedLines.length === 0) {
    return { ok: false as const, status: 400, error: "Cart is empty. Add at least one product." };
  }

  // Atomically reserve stock per SKU; rollback everything if any SKU lacks stock
  const reservedRecords: Array<{
    product_id: string;
    sku: string;
    title: string;
    qty: number;
    unit_price_inr: number;
    line_total_inr: number;
    remaining_available: number;
    low_stock_threshold: number;
  }> = [];

  for (const line of requestedLines) {
    const updated = await db.collection(COLLECTIONS.products).findOneAndUpdate(
      {
        client_id: clientId,
        sku: line.sku,
        active: { $ne: false },
        stock_available: { $gte: line.qty }
      },
      {
        $inc: { stock_available: -line.qty, stock_reserved: line.qty },
        $set: { updated_at: now }
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      // Rollback all previously reserved SKUs in this checkout
      for (const prev of reservedRecords) {
        await db.collection(COLLECTIONS.products).updateOne(
          { client_id: clientId, sku: prev.sku },
          { $inc: { stock_available: prev.qty, stock_reserved: -prev.qty }, $set: { updated_at: now } }
        );
      }

      const existing = await db.collection(COLLECTIONS.products).findOne({ client_id: clientId, sku: line.sku });
      if (!existing) {
        return { ok: false as const, status: 404, error: `Product SKU "${line.sku}" is not available in this store.` };
      }
      return {
        ok: false as const,
        status: 409,
        error: `Only ${Number(existing.stock_available || 0)} unit(s) left for "${existing.title}" (${line.sku}). Please reduce quantity.`
      };
    }

    const unitPrice = Number(updated.price_inr || 0);
    reservedRecords.push({
      product_id: String(updated._id),
      sku: line.sku,
      title: String(updated.title || line.sku),
      qty: line.qty,
      unit_price_inr: unitPrice,
      line_total_inr: unitPrice * line.qty,
      remaining_available: Number(updated.stock_available || 0),
      low_stock_threshold: Number(updated.low_stock_threshold ?? 5)
    });
  }

  const totalInr = reservedRecords.reduce((sum, r) => sum + r.line_total_inr, 0);
  const orderId = `ord_${crypto.randomBytes(6).toString("hex")}`;
  const orderNo = `ON-${now.getFullYear()}-${crypto.randomInt(1000, 9999)}${crypto.randomBytes(1).toString("hex").toUpperCase()}`;

  const orderDoc = {
    _id: orderId as never,
    client_id: clientId,
    store_slug: slug,
    order_no: orderNo,
    channel: "online",
    status: "confirmed",
    is_sale_recognized: false, // PRD §10: Online sale is ONLY recognized on delivery
    is_sample_data: false,
    is_test_mode: true,
    payment_mode: input.payment_mode,
    payment_status: input.payment_mode === "prepaid" ? "test_paid" : "cod_pending",
    customer_label: input.customer.name.trim(),
    customer: {
      name: input.customer.name.trim(),
      phone: input.customer.phone.trim(),
      email: input.customer.email?.trim() || null,
      address: input.customer.address.trim(),
      city: input.customer.city.trim(),
      pincode: input.customer.pincode.trim()
    },
    note: input.note?.trim() || null,
    items: reservedRecords.map((r) => ({
      product_id: r.product_id,
      sku: r.sku,
      title: r.title,
      qty: r.qty,
      unit_price_inr: r.unit_price_inr,
      line_total_inr: r.line_total_inr
    })),
    total_inr: totalInr,
    courier: null,
    timeline: [
      {
        status: "confirmed",
        at: now.toISOString(),
        actor: "customer_storefront",
        note: `Order confirmed (${input.payment_mode === "prepaid" ? "Test Mode Prepaid — nothing charged" : "Cash on Delivery — Test Mode"}). Stock reserved.`
      }
    ],
    created_at: now,
    updated_at: now
  };

  await db.collection(COLLECTIONS.orders).insertOne(orderDoc);

  // Write immutable stock_movements for reservation + check low-stock alerts
  for (const r of reservedRecords) {
    await db.collection(COLLECTIONS.stockMovements).insertOne({
      client_id: clientId,
      product_id: r.product_id,
      sku: r.sku,
      order_id: orderId,
      order_no: orderNo,
      movement_type: "order_reserve",
      delta_available: -r.qty,
      delta_reserved: r.qty,
      delta_damaged: 0,
      source: "online_storefront",
      idempotency_key: `reserve:${orderId}:${r.sku}`,
      recorded_by: "customer:storefront",
      created_at: now
    });

    if (r.remaining_available <= r.low_stock_threshold) {
      await createNotification(db, {
        clientId,
        recipientRole: "client_owner",
        severity: "warn",
        title: `Low Stock Alert — ${r.sku}`,
        body: `${r.title} (${r.sku}) dropped to ${r.remaining_available} available unit(s) after online order ${orderNo}.`,
        dedupeKey: `low_stock_online:${clientId}:${r.sku}:${r.remaining_available}`
      });
    }
  }

  await Promise.all([
    db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      { $set: { last_inventory_sync_at: now, updated_at: now } }
    ),
    db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: "online_order.confirmed",
      order_id: orderId,
      order_no: orderNo,
      total_inr: totalInr,
      payment_mode: input.payment_mode,
      created_at: now,
      expires_at: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
    }),
    createNotification(db, {
      clientId,
      recipientRole: "client_owner",
      severity: "info",
      title: `New Online Order ${orderNo} (₹${totalInr.toLocaleString("en-IN")})`,
      body: `${input.customer.name} placed a ${input.payment_mode.toUpperCase()} test order on ${businessName}'s storefront. Pack it in Shop Billing & Stock to auto-book courier.`,
      dedupeKey: `new_online_order:${orderId}`
    })
  ]);

  return {
    ok: true as const,
    order: {
      id: orderId,
      order_no: orderNo,
      client_id: clientId,
      store_slug: slug,
      business_name: businessName,
      status: orderDoc.status,
      is_sale_recognized: false,
      is_test_mode: true,
      payment_mode: orderDoc.payment_mode,
      payment_status: orderDoc.payment_status,
      total_inr: totalInr,
      items: orderDoc.items,
      courier: null,
      timeline: orderDoc.timeline,
      created_at: now.toISOString()
    }
  };
}

export async function getPublicOrderStatus(db: Db, rawSlug: string, orderNo: string) {
  const clientDoc = await resolveClientBySlug(db, rawSlug);
  if (!clientDoc) {
    return { ok: false as const, status: 404, error: `Storefront "${rawSlug}" not found.` };
  }
  const clientId = String(clientDoc._id);
  const cleanOrderNo = orderNo.trim().toUpperCase();
  const order = await db.collection(COLLECTIONS.orders).findOne({
    client_id: clientId,
    order_no: { $regex: new RegExp(`^${cleanOrderNo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }
  });

  if (!order) {
    return { ok: false as const, status: 404, error: `Order "${orderNo}" was not found for ${clientDoc.display_name}.` };
  }

  const planTier = (String(clientDoc.plan_tier || "base") as PlanTier);
  const cust = (order.customer as Record<string, unknown> | undefined) || {};
  const linkedReturns = await db
    .collection(COLLECTIONS.returns)
    .find({ client_id: clientId, order_id: String(order._id) })
    .sort({ created_at: -1 })
    .limit(10)
    .toArray();

  return {
    ok: true as const,
    order: {
      order_no: String(order.order_no),
      business_name: String(clientDoc.display_name || "Bizora Store"),
      status: String(order.status),
      is_sale_recognized: Boolean(order.is_sale_recognized),
      is_test_mode: Boolean(order.is_test_mode ?? true),
      payment_mode: String(order.payment_mode || "prepaid"),
      payment_status: String(order.payment_status || "test_paid"),
      customer_name: String(cust.name || order.customer_label || "Customer"),
      city: String(cust.city || ""),
      items: Array.isArray(order.items) ? order.items : [],
      total_inr: Number(order.total_inr || 0),
      courier: order.courier || null,
      courier_claim_status: order.courier_claim_status ? String(order.courier_claim_status) : null,
      courier_claim_ref: order.courier_claim_ref ? String(order.courier_claim_ref) : null,
      timeline: Array.isArray(order.timeline) ? order.timeline : [],
      returns: linkedReturns.map((r) => ({
        id: String(r._id),
        type: String(r.type || "return"),
        sku: String(r.sku || ""),
        qty: Number(r.qty || 1),
        reason: String(r.reason || ""),
        condition: String(r.condition || "pending"),
        verification_status: String(r.verification_status || "pending_verification"),
        stock_effect: String(r.stock_effect || "pending"),
        refund_inr: Number(r.refund_inr || 0),
        refund_status: String(r.refund_status || ""),
        refund_ref: r.refund_ref ? String(r.refund_ref) : null,
        replacement_sku: r.replacement_sku ? String(r.replacement_sku) : null,
        replacement_title: r.replacement_title ? String(r.replacement_title) : null,
        replacement_dispatched: Boolean(r.replacement_dispatched),
        replacement_awb: r.replacement_awb ? String(r.replacement_awb) : null,
        routed_via_handler: Boolean(r.routed_via_handler),
        status: String(r.status || "requested")
      })),
      return_policy: getReturnPolicyForTier(planTier),
      created_at: order.created_at,
      delivered_at: order.delivered_at || null
    }
  };
}

export async function listOnlineOrdersForClient(db: Db, clientId: string) {
  const [clientDoc, orders] = await Promise.all([
    db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
    db
      .collection(COLLECTIONS.orders)
      .find({ client_id: clientId, channel: "online" })
      .sort({ is_sample_data: 1, created_at: -1 })
      .limit(60)
      .toArray()
  ]);

  const slug = clientDoc ? getClientPublicSlug(clientDoc as Record<string, unknown>) : slugifyName(clientId);

  return {
    ok: true as const,
    client_id: clientId,
    store_slug: slug,
    store_url: `/store/${slug}`,
    business_name: String(clientDoc?.display_name || clientId),
    orders: orders.map((o) => ({
      id: String(o._id),
      order_no: String(o.order_no),
      status: String(o.status),
      is_sale_recognized: Boolean(o.is_sale_recognized),
      is_sample_data: Boolean(o.is_sample_data),
      is_test_mode: Boolean(o.is_test_mode ?? true),
      payment_mode: String(o.payment_mode || "prepaid"),
      payment_status: String(o.payment_status || ""),
      customer_name: String((o.customer as Record<string, unknown> | undefined)?.name || o.customer_label || "Customer"),
      customer_city: String((o.customer as Record<string, unknown> | undefined)?.city || ""),
      customer_phone: String((o.customer as Record<string, unknown> | undefined)?.phone || ""),
      items: Array.isArray(o.items) ? o.items : [],
      total_inr: Number(o.total_inr || 0),
      courier: o.courier || null,
      timeline: Array.isArray(o.timeline) ? o.timeline : [],
      created_at: o.created_at,
      dispatched_at: o.dispatched_at || null,
      delivered_at: o.delivered_at || null
    }))
  };
}

export async function transitionOnlineOrder(
  db: Db,
  params: {
    clientId: string;
    orderIdOrNo: string;
    nextStatus: TransitionTargetStatus;
    actorUserId: string;
    actorRole: string;
    note?: string;
  }
) {
  const { clientId, orderIdOrNo, nextStatus, actorUserId, actorRole, note } = params;
  const order = await db.collection(COLLECTIONS.orders).findOne({
    client_id: clientId,
    channel: "online",
    $or: [{ _id: orderIdOrNo as never }, { order_no: orderIdOrNo }]
  });

  if (!order) {
    return { ok: false as const, status: 404, error: `Online order "${orderIdOrNo}" not found for this client.` };
  }

  const orderId = String(order._id);
  const orderNo = String(order.order_no);
  const currentStatus = String(order.status);
  const items = (Array.isArray(order.items) ? order.items : []) as Array<{
    product_id: string;
    sku: string;
    title: string;
    qty: number;
  }>;
  const now = new Date();

  const allowedTransitions: Record<string, TransitionTargetStatus[]> = {
    confirmed: ["packed", "cancelled"],
    packed: ["dispatched", "cancelled"],
    dispatched: ["delivered"],
    delivered: [],
    cancelled: []
  };

  if (!(allowedTransitions[currentStatus] || []).includes(nextStatus)) {
    return {
      ok: false as const,
      status: 400,
      error: `Cannot move order ${orderNo} from "${currentStatus}" to "${nextStatus}". Expected next step: ${(allowedTransitions[currentStatus] || []).join(" or ") || "none (order completed)"}.`
    };
  }

  const updateFields: Record<string, unknown> = {
    status: nextStatus,
    updated_at: now
  };
  let timelineNote = note?.trim() || "";
  let eventType = `online_order.${nextStatus}`;
  let courierInfo = order.courier || null;

  if (nextStatus === "packed") {
    // PRD §10: Pack → Auto-Courier Booking in Test Mode, 0 stock change (stays reserved)
    const awb = `BZR-AWB-${now.getFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    courierInfo = {
      mode: "test_sandbox",
      partner: "Shiprocket Sandbox (Test Mode)",
      awb,
      booked_at: now.toISOString(),
      pickup_status: "Scheduled (Test Sandbox)"
    };
    updateFields.courier = courierInfo;
    updateFields.packed_at = now;
    timelineNote = timelineNote || `Packed by staff. Auto-booked Test Courier (${courierInfo.partner}, AWB: ${awb}). Stock stays reserved.`;
    eventType = "online_order.packed_courier_booked";
  } else if (nextStatus === "dispatched") {
    // PRD §10: Dispatch → Deduct reserved stock permanently
    for (const item of items) {
      const idemKey = `dispatch:${orderId}:${item.sku}`;
      try {
        await db.collection(COLLECTIONS.stockMovements).insertOne({
          client_id: clientId,
          product_id: item.product_id,
          sku: item.sku,
          order_id: orderId,
          order_no: orderNo,
          movement_type: "order_dispatch",
          delta_available: 0,
          delta_reserved: -item.qty,
          delta_damaged: 0,
          source: "staff_fulfillment",
          idempotency_key: idemKey,
          recorded_by: actorUserId,
          created_at: now
        });

        await db.collection(COLLECTIONS.products).updateOne(
          { client_id: clientId, sku: item.sku },
          { $inc: { stock_reserved: -item.qty }, $set: { updated_at: now } }
        );
      } catch (err: unknown) {
        if ((err as { code?: number })?.code !== 11000) throw err;
      }
    }
    updateFields.dispatched_at = now;
    timelineNote = timelineNote || "Dispatched with courier. Reserved stock permanently deducted.";
    eventType = "online_order.dispatched";
  } else if (nextStatus === "delivered") {
    // PRD §10: Deliver → Recognize sale in analytics!
    updateFields.is_sale_recognized = true;
    updateFields.delivered_at = now;
    if (order.payment_mode === "cod") {
      updateFields.payment_status = "cod_collected_test";
    }
    timelineNote = timelineNote || "Delivered to customer. Sale officially recognized in Bizora Analytics.";
    eventType = "online_order.delivered_sale_recognized";
  } else if (nextStatus === "cancelled") {
    // Release reserved stock back to stock_available
    for (const item of items) {
      const idemKey = `cancel:${orderId}:${item.sku}`;
      try {
        await db.collection(COLLECTIONS.stockMovements).insertOne({
          client_id: clientId,
          product_id: item.product_id,
          sku: item.sku,
          order_id: orderId,
          order_no: orderNo,
          movement_type: "order_cancel_release",
          delta_available: item.qty,
          delta_reserved: -item.qty,
          delta_damaged: 0,
          source: "staff_fulfillment",
          idempotency_key: idemKey,
          recorded_by: actorUserId,
          created_at: now
        });

        await db.collection(COLLECTIONS.products).updateOne(
          { client_id: clientId, sku: item.sku },
          { $inc: { stock_available: item.qty, stock_reserved: -item.qty }, $set: { updated_at: now } }
        );
      } catch (err: unknown) {
        if ((err as { code?: number })?.code !== 11000) throw err;
      }
    }
    updateFields.is_sale_recognized = false;
    updateFields.cancelled_at = now;
    timelineNote = timelineNote || "Order cancelled before dispatch. Reserved stock released back to available inventory.";
    eventType = "online_order.cancelled";
  }

  const timelineEntry = {
    status: nextStatus,
    at: now.toISOString(),
    actor: `${actorRole}:${actorUserId}`,
    note: timelineNote
  };

  await Promise.all([
    db.collection(COLLECTIONS.orders).updateOne(
      { _id: orderId as never, client_id: clientId },
      {
        $set: updateFields,
        $push: { timeline: timelineEntry } as never
      }
    ),
    db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      { $set: { last_inventory_sync_at: now, updated_at: now } }
    ),
    db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: eventType,
      order_id: orderId,
      order_no: orderNo,
      actor_user_id: actorUserId,
      created_at: now,
      expires_at: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
    })
  ]);

  const updatedOrder = await db.collection(COLLECTIONS.orders).findOne({ _id: orderId as never });
  return {
    ok: true as const,
    order: {
      id: orderId,
      order_no: orderNo,
      status: String(updatedOrder?.status || nextStatus),
      is_sale_recognized: Boolean(updatedOrder?.is_sale_recognized),
      payment_mode: String(updatedOrder?.payment_mode || "prepaid"),
      payment_status: String(updatedOrder?.payment_status || ""),
      total_inr: Number(updatedOrder?.total_inr || 0),
      courier: courierInfo,
      timeline: Array.isArray(updatedOrder?.timeline) ? updatedOrder.timeline : [timelineEntry]
    }
  };
}
