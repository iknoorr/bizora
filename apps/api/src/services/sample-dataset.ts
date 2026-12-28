import type { Db } from "mongodb";
import { COLLECTIONS } from "@bizora/shared";
import { createNotification } from "./notifications.js";

export const SAMPLE_BATCH_ID = "stage3_textile_90d";

interface SampleSkuSpec {
  sku: string;
  title: string;
  category: string;
  price_inr: number;
  initial_stock: number;
  low_stock_threshold: number;
  velocity: "best_seller" | "regular" | "slow" | "low_stock" | "return_test";
}

const TEXTILE_SAMPLE_SKUS: readonly SampleSkuSpec[] = [
  {
    sku: "TX-SLK-101",
    title: "Handloom Mulberry Silk Stole — Terracotta",
    category: "Stoles & Scarves",
    price_inr: 2450,
    initial_stock: 68,
    low_stock_threshold: 8,
    velocity: "best_seller"
  },
  {
    sku: "TX-KRT-102",
    title: "Organic Cotton Handblock Kurta — Indigo",
    category: "Kurtas",
    price_inr: 1850,
    initial_stock: 82,
    low_stock_threshold: 10,
    velocity: "best_seller"
  },
  {
    sku: "TX-DUP-103",
    title: "Chanderi Zari Border Dupatta — Ivory",
    category: "Dupattas",
    price_inr: 1650,
    initial_stock: 74,
    low_stock_threshold: 8,
    velocity: "best_seller"
  },
  {
    sku: "TX-SAR-104",
    title: "Maheshwari Handloom Saree — Mustard",
    category: "Sarees",
    price_inr: 4200,
    initial_stock: 36,
    low_stock_threshold: 6,
    velocity: "regular"
  },
  {
    sku: "TX-SHL-105",
    title: "Khadi Cotton Travel Shawl — Rust",
    category: "Shawls",
    price_inr: 1490,
    initial_stock: 45,
    low_stock_threshold: 6,
    velocity: "regular"
  },
  {
    sku: "TX-TBL-106",
    title: "Indigo Block-Print Table Runner (6-Seater)",
    category: "Home Textiles",
    price_inr: 980,
    initial_stock: 28,
    low_stock_threshold: 5,
    velocity: "slow"
  },
  {
    sku: "TX-CSH-107",
    title: "Embroidered Linen Cushion Cover Set (2 pcs)",
    category: "Home Textiles",
    price_inr: 1150,
    initial_stock: 32,
    low_stock_threshold: 5,
    velocity: "slow"
  },
  {
    sku: "TX-KRT-108",
    title: "Festive Silk Blend Kurta Set — Maroon",
    category: "Festive Wear",
    price_inr: 3400,
    initial_stock: 19,
    low_stock_threshold: 8,
    velocity: "low_stock"
  },
  {
    sku: "TX-SAR-109",
    title: "Tussar Silk Festive Saree — Antique Gold",
    category: "Sarees",
    price_inr: 5600,
    initial_stock: 22,
    low_stock_threshold: 5,
    velocity: "return_test"
  },
  {
    sku: "TX-SCF-110",
    title: "Woven Linen Tassel Scarf — Sage",
    category: "Stoles & Scarves",
    price_inr: 890,
    initial_stock: 40,
    low_stock_threshold: 6,
    velocity: "return_test"
  }
];

function daysAgo(now: Date, days: number, hourOffset = 11): Date {
  const d = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  d.setUTCHours(hourOffset, 15, 0, 0);
  return d;
}

export interface SampleDatasetSummary {
  loaded: boolean;
  batchId: string;
  clientId: string;
  counts: {
    sampleProducts: number;
    sampleOrders: number;
    shopOrders: number;
    onlineOrders: number;
    recognizedOrders: number;
    returnsTotal: number;
    returnsSellable: number;
    returnsDamaged: number;
    lostParcels: number;
    lowStockSkus: number;
    stockMovements: number;
  };
  revenueInr: {
    totalRecognized: number;
    shop: number;
    online: number;
    lostExcluded: number;
  };
  bestSellers: Array<{ sku: string; title: string; unitsSold: number; revenueInr: number }>;
  slowMovers: Array<{ sku: string; title: string; unitsSold: number; stockAvailable: number }>;
  lowStockItems: Array<{ sku: string; title: string; stockAvailable: number; threshold: number }>;
  lostParcel: { orderNo: string; sku: string; totalInr: number; courierClaimStatus: string } | null;
}

export async function clearSampleDataset(db: Db, clientId: string): Promise<{ deletedCount: number }> {
  const filter = { client_id: clientId, sample_batch_id: SAMPLE_BATCH_ID };
  const [p, o, r, m, n, e] = await Promise.all([
    db.collection(COLLECTIONS.products).deleteMany(filter),
    db.collection(COLLECTIONS.orders).deleteMany(filter),
    db.collection(COLLECTIONS.returns).deleteMany(filter),
    db.collection(COLLECTIONS.stockMovements).deleteMany(filter),
    db.collection(COLLECTIONS.notifications).deleteMany(filter),
    db.collection(COLLECTIONS.events).deleteMany(filter)
  ]);

  // Check if any other sample batch docs still exist for this client
  const remainingSample = await db
    .collection(COLLECTIONS.orders)
    .countDocuments({ client_id: clientId, sample_batch_id: { $exists: true, $ne: null } });

  await db.collection(COLLECTIONS.clients).updateOne(
    { _id: clientId as never },
    {
      $set: {
        is_sample_data: remainingSample > 0,
        sample_dataset_loaded: false,
        updated_at: new Date()
      }
    }
  );

  return {
    deletedCount:
      p.deletedCount + o.deletedCount + r.deletedCount + m.deletedCount + n.deletedCount + e.deletedCount
  };
}

export async function load90DayTextileSampleDataset(
  db: Db,
  clientId: string,
  actorUserId: string
): Promise<SampleDatasetSummary> {
  // Idempotent: clear any previous stage3 sample batch for this client ONLY (never touches real user records!)
  await clearSampleDataset(db, clientId);

  const now = new Date();
  const stockAvailableMap = new Map<string, number>();
  const stockDamagedMap = new Map<string, number>();
  const productIdMap = new Map<string, string>();
  const skuMetaMap = new Map<string, SampleSkuSpec>();

  // 1. Insert 10 anonymized textile SKUs with opening stock
  const productDocs = TEXTILE_SAMPLE_SKUS.map((spec) => {
    const prodId = `prod_${SAMPLE_BATCH_ID}_${clientId}_${spec.sku.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
    productIdMap.set(spec.sku, prodId);
    stockAvailableMap.set(spec.sku, spec.initial_stock);
    stockDamagedMap.set(spec.sku, 0);
    skuMetaMap.set(spec.sku, spec);

    return {
      _id: prodId as never,
      client_id: clientId,
      sku: spec.sku,
      title: spec.title,
      category: spec.category,
      price_inr: spec.price_inr,
      stock_available: spec.initial_stock,
      stock_reserved: 0,
      stock_damaged: 0,
      low_stock_threshold: spec.low_stock_threshold,
      active: true,
      is_sample_data: true,
      sample_batch_id: SAMPLE_BATCH_ID,
      sample_velocity_tag: spec.velocity,
      created_at: daysAgo(now, 90, 9),
      updated_at: now
    };
  });

  await db.collection(COLLECTIONS.products).insertMany(productDocs);

  const movements: Array<Record<string, unknown>> = [];
  const orders: Array<Record<string, unknown>> = [];
  const returns: Array<Record<string, unknown>> = [];

  // Record opening stock_in movements
  for (const spec of TEXTILE_SAMPLE_SKUS) {
    movements.push({
      client_id: clientId,
      product_id: productIdMap.get(spec.sku),
      sku: spec.sku,
      movement_type: "stock_in",
      delta_available: spec.initial_stock,
      delta_reserved: 0,
      delta_damaged: 0,
      note: "90-day anonymized textile sample opening stock",
      source: "sample_loader",
      idempotency_key: `${SAMPLE_BATCH_ID}:${clientId}:open:${spec.sku}`,
      recorded_by: actorUserId,
      is_sample_data: true,
      sample_batch_id: SAMPLE_BATCH_ID,
      created_at: daysAgo(now, 90, 9)
    });
  }

  // Deterministic 90-day sales schedule:
  // - Best sellers sell frequently across all 90 days (both shop & online)
  // - Regular movers sell moderately
  // - Slow movers only have 1-2 sales > 55 days ago (zero recent velocity)
  // - Low-stock SKU TX-KRT-108 starts at 19 and sells 16 units -> ends at 3 (<= threshold 8!)
  interface PlannedOrder {
    daysBack: number;
    channel: "shop" | "online";
    sku: string;
    qty: number;
    paymentMode: "cash" | "upi" | "card" | "prepaid" | "cod";
    special?: "return_sellable" | "return_damaged" | "lost_in_transit";
  }

  const planned: PlannedOrder[] = [
    // Best Seller 1: TX-SLK-101 (total 26 units sold across 16 orders)
    { daysBack: 86, channel: "shop", sku: "TX-SLK-101", qty: 2, paymentMode: "upi" },
    { daysBack: 79, channel: "online", sku: "TX-SLK-101", qty: 1, paymentMode: "prepaid" },
    { daysBack: 73, channel: "shop", sku: "TX-SLK-101", qty: 2, paymentMode: "cash" },
    { daysBack: 65, channel: "online", sku: "TX-SLK-101", qty: 2, paymentMode: "prepaid" },
    { daysBack: 58, channel: "shop", sku: "TX-SLK-101", qty: 1, paymentMode: "card" },
    { daysBack: 51, channel: "online", sku: "TX-SLK-101", qty: 2, paymentMode: "prepaid" },
    { daysBack: 44, channel: "shop", sku: "TX-SLK-101", qty: 2, paymentMode: "upi" },
    { daysBack: 38, channel: "online", sku: "TX-SLK-101", qty: 1, paymentMode: "cod" },
    { daysBack: 31, channel: "shop", sku: "TX-SLK-101", qty: 2, paymentMode: "cash" },
    { daysBack: 25, channel: "online", sku: "TX-SLK-101", qty: 2, paymentMode: "prepaid" },
    { daysBack: 19, channel: "shop", sku: "TX-SLK-101", qty: 2, paymentMode: "upi" },
    { daysBack: 14, channel: "online", sku: "TX-SLK-101", qty: 2, paymentMode: "prepaid" },
    { daysBack: 10, channel: "shop", sku: "TX-SLK-101", qty: 2, paymentMode: "card" },
    { daysBack: 6, channel: "online", sku: "TX-SLK-101", qty: 1, paymentMode: "prepaid" },
    { daysBack: 3, channel: "shop", sku: "TX-SLK-101", qty: 1, paymentMode: "upi" },
    { daysBack: 1, channel: "online", sku: "TX-SLK-101", qty: 1, paymentMode: "prepaid" },

    // Best Seller 2: TX-KRT-102 (total 31 units sold across 16 orders)
    { daysBack: 88, channel: "shop", sku: "TX-KRT-102", qty: 2, paymentMode: "cash" },
    { daysBack: 81, channel: "online", sku: "TX-KRT-102", qty: 2, paymentMode: "prepaid" },
    { daysBack: 74, channel: "shop", sku: "TX-KRT-102", qty: 2, paymentMode: "upi" },
    { daysBack: 67, channel: "shop", sku: "TX-KRT-102", qty: 3, paymentMode: "card" },
    { daysBack: 60, channel: "online", sku: "TX-KRT-102", qty: 2, paymentMode: "prepaid" },
    { daysBack: 53, channel: "shop", sku: "TX-KRT-102", qty: 2, paymentMode: "upi" },
    { daysBack: 46, channel: "online", sku: "TX-KRT-102", qty: 2, paymentMode: "cod" },
    { daysBack: 40, channel: "shop", sku: "TX-KRT-102", qty: 2, paymentMode: "cash" },
    { daysBack: 33, channel: "online", sku: "TX-KRT-102", qty: 2, paymentMode: "prepaid" },
    { daysBack: 27, channel: "shop", sku: "TX-KRT-102", qty: 2, paymentMode: "upi" },
    { daysBack: 21, channel: "online", sku: "TX-KRT-102", qty: 2, paymentMode: "prepaid" },
    { daysBack: 16, channel: "shop", sku: "TX-KRT-102", qty: 2, paymentMode: "cash" },
    { daysBack: 11, channel: "online", sku: "TX-KRT-102", qty: 2, paymentMode: "prepaid" },
    { daysBack: 7, channel: "shop", sku: "TX-KRT-102", qty: 2, paymentMode: "upi" },
    { daysBack: 4, channel: "online", sku: "TX-KRT-102", qty: 1, paymentMode: "prepaid" },
    { daysBack: 2, channel: "shop", sku: "TX-KRT-102", qty: 1, paymentMode: "upi" },

    // Best Seller 3: TX-DUP-103 (total 22 units sold across 11 orders)
    { daysBack: 84, channel: "shop", sku: "TX-DUP-103", qty: 2, paymentMode: "cash" },
    { daysBack: 72, channel: "online", sku: "TX-DUP-103", qty: 2, paymentMode: "prepaid" },
    { daysBack: 63, channel: "shop", sku: "TX-DUP-103", qty: 2, paymentMode: "upi" },
    { daysBack: 54, channel: "online", sku: "TX-DUP-103", qty: 2, paymentMode: "prepaid" },
    { daysBack: 45, channel: "shop", sku: "TX-DUP-103", qty: 2, paymentMode: "card" },
    { daysBack: 36, channel: "online", sku: "TX-DUP-103", qty: 2, paymentMode: "prepaid" },
    { daysBack: 28, channel: "shop", sku: "TX-DUP-103", qty: 2, paymentMode: "upi" },
    { daysBack: 20, channel: "online", sku: "TX-DUP-103", qty: 2, paymentMode: "cod" },
    { daysBack: 13, channel: "shop", sku: "TX-DUP-103", qty: 2, paymentMode: "cash" },
    { daysBack: 8, channel: "online", sku: "TX-DUP-103", qty: 2, paymentMode: "prepaid" },
    { daysBack: 2, channel: "shop", sku: "TX-DUP-103", qty: 2, paymentMode: "upi" },

    // Regular Movers: TX-SAR-104 & TX-SHL-105
    { daysBack: 76, channel: "shop", sku: "TX-SAR-104", qty: 1, paymentMode: "card" },
    { daysBack: 56, channel: "online", sku: "TX-SAR-104", qty: 1, paymentMode: "prepaid" },
    { daysBack: 37, channel: "shop", sku: "TX-SAR-104", qty: 2, paymentMode: "upi" },
    { daysBack: 18, channel: "online", sku: "TX-SAR-104", qty: 1, paymentMode: "prepaid" },
    { daysBack: 5, channel: "shop", sku: "TX-SAR-104", qty: 1, paymentMode: "card" },
    { daysBack: 70, channel: "shop", sku: "TX-SHL-105", qty: 2, paymentMode: "cash" },
    { daysBack: 48, channel: "online", sku: "TX-SHL-105", qty: 1, paymentMode: "prepaid" },
    { daysBack: 26, channel: "shop", sku: "TX-SHL-105", qty: 2, paymentMode: "upi" },
    { daysBack: 9, channel: "online", sku: "TX-SHL-105", qty: 1, paymentMode: "cod" },

    // Slow-Moving Items: TX-TBL-106 (1 unit sold 78 days ago), TX-CSH-107 (1 unit sold 69 days ago)
    { daysBack: 78, channel: "shop", sku: "TX-TBL-106", qty: 1, paymentMode: "cash" },
    { daysBack: 69, channel: "online", sku: "TX-CSH-107", qty: 1, paymentMode: "prepaid" },

    // Low-Stock Trigger SKU: TX-KRT-108 (initial 19, sells 16 -> ends at 3 <= threshold 8!)
    { daysBack: 62, channel: "shop", sku: "TX-KRT-108", qty: 3, paymentMode: "card" },
    { daysBack: 47, channel: "online", sku: "TX-KRT-108", qty: 3, paymentMode: "prepaid" },
    { daysBack: 32, channel: "shop", sku: "TX-KRT-108", qty: 3, paymentMode: "upi" },
    { daysBack: 22, channel: "online", sku: "TX-KRT-108", qty: 3, paymentMode: "prepaid" },
    { daysBack: 12, channel: "shop", sku: "TX-KRT-108", qty: 2, paymentMode: "card" },
    { daysBack: 4, channel: "online", sku: "TX-KRT-108", qty: 2, paymentMode: "prepaid" },

    // Return & Lost-in-Transit Scenarios (Strictly matching PRD §10 & §14 Stage 3!)
    // 1. Sellable Return (restocked to stock_available)
    { daysBack: 29, channel: "online", sku: "TX-SCF-110", qty: 1, paymentMode: "prepaid", special: "return_sellable" },
    // 2. Second Sellable Return (restocked to stock_available)
    { daysBack: 17, channel: "online", sku: "TX-SAR-109", qty: 1, paymentMode: "prepaid", special: "return_sellable" },
    // 3. Damaged Return (goes to stock_damaged, NOT stock_available!)
    { daysBack: 15, channel: "online", sku: "TX-SAR-109", qty: 1, paymentMode: "prepaid", special: "return_damaged" },
    // 4. Exactly 1 Lost-in-Transit Parcel (NOT counted as sale, stock NOT restored!)
    { daysBack: 11, channel: "online", sku: "TX-SAR-109", qty: 1, paymentMode: "prepaid", special: "lost_in_transit" },
    // Plus 2 normal delivered sales of return_test SKUs
    { daysBack: 42, channel: "shop", sku: "TX-SAR-109", qty: 1, paymentMode: "card" },
    { daysBack: 24, channel: "shop", sku: "TX-SCF-110", qty: 2, paymentMode: "upi" }
  ];

  let shopSeq = 0;
  let onlineSeq = 0;
  let returnSeq = 0;

  for (let i = 0; i < planned.length; i++) {
    const p = planned[i];
    const spec = skuMetaMap.get(p.sku)!;
    const prodId = productIdMap.get(p.sku)!;
    const orderDate = daysAgo(now, p.daysBack, 10 + (i % 9));
    const lineTotal = spec.price_inr * p.qty;

    let orderNo: string;
    let billNumber: string | null = null;
    if (p.channel === "shop") {
      shopSeq += 1;
      billNumber = `SMP-SH-${String(shopSeq).padStart(3, "0")}`;
      orderNo = `SHOP-${billNumber}`;
    } else {
      onlineSeq += 1;
      orderNo = `SMP-ON-${String(onlineSeq).padStart(3, "0")}`;
    }

    const orderId = `ord_${SAMPLE_BATCH_ID}_${clientId}_${String(i + 1).padStart(3, "0")}`;

    let status = "delivered";
    let isSaleRecognized = true;
    let courierClaimStatus: string | null = null;

    if (p.special === "lost_in_transit") {
      status = "lost_in_transit";
      isSaleRecognized = false; // PRD §10: Lost parcel is NOT counted as a sale!
      courierClaimStatus = "filed";
    } else if (p.special === "return_sellable" || p.special === "return_damaged") {
      status = "returned";
      isSaleRecognized = false; // Returned & refunded order is not counted as net recognized sale
    }

    orders.push({
      _id: orderId as never,
      client_id: clientId,
      order_no: orderNo,
      ...(billNumber ? { bill_number: billNumber } : {}),
      channel: p.channel,
      customer_label: p.channel === "shop" ? `Walk-in #${String(shopSeq).padStart(3, "0")}` : `Online Customer #${String(onlineSeq).padStart(3, "0")}`,
      items: [
        {
          product_id: prodId,
          sku: spec.sku,
          title: spec.title,
          qty: p.qty,
          unit_price_inr: spec.price_inr,
          line_total_inr: lineTotal
        }
      ],
      total_inr: lineTotal,
      payment_mode: p.paymentMode,
      status,
      is_sale_recognized: isSaleRecognized,
      ...(courierClaimStatus
        ? { courier_partner: "Test Courier (Sample)", courier_claim_status: courierClaimStatus }
        : {}),
      source: "sample_loader",
      recorded_by: actorUserId,
      is_sample_data: true,
      sample_batch_id: SAMPLE_BATCH_ID,
      created_at: orderDate,
      updated_at: orderDate
    });

    // Deduct stock on sale/dispatch
    stockAvailableMap.set(spec.sku, (stockAvailableMap.get(spec.sku) ?? 0) - p.qty);
    movements.push({
      client_id: clientId,
      product_id: prodId,
      sku: spec.sku,
      ...(billNumber ? { bill_number: billNumber } : {}),
      order_id: orderId,
      movement_type: p.channel === "shop" ? "sale_shop" : "sale_online",
      delta_available: -p.qty,
      delta_reserved: 0,
      delta_damaged: 0,
      source: "sample_loader",
      idempotency_key: `${SAMPLE_BATCH_ID}:${clientId}:sale:${orderNo}:${spec.sku}`,
      recorded_by: actorUserId,
      is_sample_data: true,
      sample_batch_id: SAMPLE_BATCH_ID,
      created_at: orderDate
    });

    // Handle returns and lost-in-transit stock effects per PRD §10
    if (p.special === "return_sellable") {
      returnSeq += 1;
      const retDate = daysAgo(now, Math.max(1, p.daysBack - 3), 15);
      stockAvailableMap.set(spec.sku, (stockAvailableMap.get(spec.sku) ?? 0) + p.qty);

      returns.push({
        _id: `ret_${SAMPLE_BATCH_ID}_${clientId}_${returnSeq}` as never,
        client_id: clientId,
        order_id: orderId,
        order_no: orderNo,
        sku: spec.sku,
        title: spec.title,
        qty: p.qty,
        refund_inr: lineTotal,
        type: "return",
        condition: "sellable",
        reason: "Size / drape preference (sample anonymized)",
        stock_effect: "restocked_available",
        status: "completed",
        verified_by: actorUserId,
        is_sample_data: true,
        sample_batch_id: SAMPLE_BATCH_ID,
        created_at: retDate,
        updated_at: retDate
      });

      movements.push({
        client_id: clientId,
        product_id: prodId,
        sku: spec.sku,
        order_id: orderId,
        movement_type: "return_sellable",
        delta_available: +p.qty,
        delta_reserved: 0,
        delta_damaged: 0,
        note: "Return verified sellable — added back to available stock",
        source: "sample_loader",
        idempotency_key: `${SAMPLE_BATCH_ID}:${clientId}:ret_sell:${orderNo}`,
        recorded_by: actorUserId,
        is_sample_data: true,
        sample_batch_id: SAMPLE_BATCH_ID,
        created_at: retDate
      });
    } else if (p.special === "return_damaged") {
      returnSeq += 1;
      const retDate = daysAgo(now, Math.max(1, p.daysBack - 3), 16);
      // Damaged return: NEVER adds back to stock_available; increments stock_damaged!
      stockDamagedMap.set(spec.sku, (stockDamagedMap.get(spec.sku) ?? 0) + p.qty);

      returns.push({
        _id: `ret_${SAMPLE_BATCH_ID}_${clientId}_${returnSeq}` as never,
        client_id: clientId,
        order_id: orderId,
        order_no: orderNo,
        sku: spec.sku,
        title: spec.title,
        qty: p.qty,
        refund_inr: lineTotal,
        type: "return",
        condition: "damaged",
        reason: "Transit fabric snag — verified damaged",
        stock_effect: "moved_to_damaged",
        status: "completed",
        verified_by: actorUserId,
        is_sample_data: true,
        sample_batch_id: SAMPLE_BATCH_ID,
        created_at: retDate,
        updated_at: retDate
      });

      movements.push({
        client_id: clientId,
        product_id: prodId,
        sku: spec.sku,
        order_id: orderId,
        movement_type: "return_damaged",
        delta_available: 0,
        delta_reserved: 0,
        delta_damaged: +p.qty,
        note: "Damaged return — quarantined in damaged stock (not available for sale)",
        source: "sample_loader",
        idempotency_key: `${SAMPLE_BATCH_ID}:${clientId}:ret_dmg:${orderNo}`,
        recorded_by: actorUserId,
        is_sample_data: true,
        sample_batch_id: SAMPLE_BATCH_ID,
        created_at: retDate
      });
    } else if (p.special === "lost_in_transit") {
      const lostDate = daysAgo(now, Math.max(1, p.daysBack - 4), 17);
      // Lost parcel: stock is NOT returned to available; courier claim logged!
      movements.push({
        client_id: clientId,
        product_id: prodId,
        sku: spec.sku,
        order_id: orderId,
        movement_type: "lost_in_transit",
        delta_available: 0,
        delta_reserved: 0,
        delta_damaged: 0,
        note: "Parcel confirmed lost in transit — NOT counted as sale; courier claim filed",
        source: "sample_loader",
        idempotency_key: `${SAMPLE_BATCH_ID}:${clientId}:lost:${orderNo}`,
        recorded_by: actorUserId,
        is_sample_data: true,
        sample_batch_id: SAMPLE_BATCH_ID,
        created_at: lostDate
      });
    }
  }

  await Promise.all([
    db.collection(COLLECTIONS.orders).insertMany(orders),
    db.collection(COLLECTIONS.returns).insertMany(returns),
    db.collection(COLLECTIONS.stockMovements).insertMany(movements)
  ]);

  // Update final stock_available & stock_damaged on each sample product
  await Promise.all(
    TEXTILE_SAMPLE_SKUS.map((spec) =>
      db.collection(COLLECTIONS.products).updateOne(
        { _id: productIdMap.get(spec.sku) as never },
        {
          $set: {
            stock_available: stockAvailableMap.get(spec.sku) ?? 0,
            stock_damaged: stockDamagedMap.get(spec.sku) ?? 0,
            updated_at: now
          }
        }
      )
    )
  );

  // Trigger real low-stock notification for TX-KRT-108 (stock 3 <= threshold 8)
  const lowStockQty = stockAvailableMap.get("TX-KRT-108") ?? 3;
  await createNotification(db, {
    clientId,
    recipientRole: "client_owner",
    severity: "warn",
    title: "Low Stock Alert (Sample Data) — TX-KRT-108",
    body: `Festive Silk Blend Kurta Set — Maroon (TX-KRT-108) has only ${lowStockQty} unit(s) left (reorder threshold: 8).`,
    dedupeKey: `${SAMPLE_BATCH_ID}:low_stock:${clientId}:TX-KRT-108`
  });
  await db.collection(COLLECTIONS.notifications).updateMany(
    { dedupe_key: `${SAMPLE_BATCH_ID}:low_stock:${clientId}:TX-KRT-108` },
    { $set: { is_sample_data: true, sample_batch_id: SAMPLE_BATCH_ID } }
  );

  // Log audit event
  await db.collection(COLLECTIONS.events).insertOne({
    client_id: clientId,
    event_type: "sample_data.loaded",
    actor_id: actorUserId,
    payload: {
      batch_id: SAMPLE_BATCH_ID,
      products: productDocs.length,
      orders: orders.length,
      returns: returns.length,
      lost_parcels: 1,
      low_stock_skus: 1
    },
    is_sample_data: true,
    sample_batch_id: SAMPLE_BATCH_ID,
    created_at: now
  });

  await db.collection(COLLECTIONS.clients).updateOne(
    { _id: clientId as never },
    {
      $set: {
        is_sample_data: true,
        sample_dataset_loaded: true,
        last_inventory_sync_at: now,
        updated_at: now
      }
    }
  );

  return getSampleDatasetStatus(db, clientId);
}

export async function getSampleDatasetStatus(db: Db, clientId: string): Promise<SampleDatasetSummary> {
  const filter = { client_id: clientId, sample_batch_id: SAMPLE_BATCH_ID };
  const [products, orders, returns, movementsCount] = await Promise.all([
    db.collection(COLLECTIONS.products).find(filter).toArray(),
    db.collection(COLLECTIONS.orders).find(filter).toArray(),
    db.collection(COLLECTIONS.returns).find(filter).toArray(),
    db.collection(COLLECTIONS.stockMovements).countDocuments(filter)
  ]);

  const recognized = orders.filter((o) => o.is_sale_recognized !== false && o.status !== "lost_in_transit");
  const shopOrders = orders.filter((o) => o.channel === "shop");
  const onlineOrders = orders.filter((o) => o.channel !== "shop");
  const lostOrders = orders.filter((o) => o.status === "lost_in_transit");

  const returnsSellable = returns.filter((r) => r.condition === "sellable").length;
  const returnsDamaged = returns.filter((r) => r.condition === "damaged").length;

  const totalRecognized = recognized.reduce((s, o) => s + Number(o.total_inr || 0), 0);
  const shopRev = recognized
    .filter((o) => o.channel === "shop")
    .reduce((s, o) => s + Number(o.total_inr || 0), 0);
  const onlineRev = recognized
    .filter((o) => o.channel !== "shop")
    .reduce((s, o) => s + Number(o.total_inr || 0), 0);
  const lostExcluded = lostOrders.reduce((s, o) => s + Number(o.total_inr || 0), 0);

  // Aggregate units sold per SKU across recognized orders
  const soldBySku = new Map<string, { units: number; revenue: number }>();
  for (const ord of recognized) {
    const items = Array.isArray(ord.items) ? ord.items : [];
    for (const it of items) {
      const sku = String(it.sku || "");
      const prev = soldBySku.get(sku) || { units: 0, revenue: 0 };
      prev.units += Number(it.qty || 0);
      prev.revenue += Number(it.line_total_inr || 0);
      soldBySku.set(sku, prev);
    }
  }

  const ranked = products.map((p) => {
    const sku = String(p.sku || "");
    const agg = soldBySku.get(sku) || { units: 0, revenue: 0 };
    return {
      sku,
      title: String(p.title || sku),
      unitsSold: agg.units,
      revenueInr: agg.revenue,
      stockAvailable: Number(p.stock_available || 0),
      threshold: Number(p.low_stock_threshold ?? 5)
    };
  });

  const bestSellers = [...ranked]
    .sort((a, b) => b.unitsSold - a.unitsSold)
    .slice(0, 3)
    .map(({ sku, title, unitsSold, revenueInr }) => ({ sku, title, unitsSold, revenueInr }));

  const slowMovers = [...ranked]
    .sort((a, b) => a.unitsSold - b.unitsSold)
    .slice(0, 3)
    .map(({ sku, title, unitsSold, stockAvailable }) => ({ sku, title, unitsSold, stockAvailable }));

  const lowStockItems = ranked
    .filter((p) => p.stockAvailable <= p.threshold)
    .map(({ sku, title, stockAvailable, threshold }) => ({ sku, title, stockAvailable, threshold }));

  const firstLost = lostOrders[0];
  const lostParcel = firstLost
    ? {
        orderNo: String(firstLost.order_no || ""),
        sku: String((Array.isArray(firstLost.items) && firstLost.items[0]?.sku) || ""),
        totalInr: Number(firstLost.total_inr || 0),
        courierClaimStatus: String(firstLost.courier_claim_status || "filed")
      }
    : null;

  return {
    loaded: products.length > 0 && orders.length > 0,
    batchId: SAMPLE_BATCH_ID,
    clientId,
    counts: {
      sampleProducts: products.length,
      sampleOrders: orders.length,
      shopOrders: shopOrders.length,
      onlineOrders: onlineOrders.length,
      recognizedOrders: recognized.length,
      returnsTotal: returns.length,
      returnsSellable,
      returnsDamaged,
      lostParcels: lostOrders.length,
      lowStockSkus: lowStockItems.length,
      stockMovements: movementsCount
    },
    revenueInr: {
      totalRecognized,
      shop: shopRev,
      online: onlineRev,
      lostExcluded
    },
    bestSellers,
    slowMovers,
    lowStockItems,
    lostParcel
  };
}
