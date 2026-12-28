import crypto from "node:crypto";
import type { Db } from "mongodb";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { createNotification } from "./notifications.js";

export const BillItemSchema = z.object({
  sku: z.string().trim().min(1).max(60),
  qty: z.number().int().positive().max(10000),
  unit_price_inr: z.number().nonnegative().optional(),
  title: z.string().trim().max(160).optional()
});

export const SingleBillSchema = z.object({
  bill_number: z.string().trim().min(1).max(80),
  idempotency_key: z.string().trim().min(1).max(120).optional(),
  payment_mode: z.enum(["cash", "upi", "card", "prepaid", "cod", "test"]).default("cash"),
  customer_label: z.string().trim().max(100).optional().default("Walk-in Customer"),
  source: z.enum(["offline_pwa", "web_billing", "connector"]).default("offline_pwa"),
  software: z.string().trim().max(60).optional(),
  created_offline_at: z.string().optional(),
  items: z.array(BillItemSchema).min(1).max(100)
});

export type SingleBillInput = z.infer<typeof SingleBillSchema>;

export interface BillSyncItemResult {
  bill_number: string;
  status: "synced" | "duplicate_ignored" | "rejected";
  stock_reduced: boolean;
  total_inr?: number;
  items_count?: number;
  error?: string;
}

export interface SyncBillsOutcome {
  client_id: string;
  synced_at: string;
  results: BillSyncItemResult[];
  summary: {
    total: number;
    synced: number;
    duplicate_ignored: number;
    rejected: number;
    synced_total_inr: number;
  };
}

/**
 * Deterministic, idempotent shop-bill ingestion engine shared by:
 * - Stage 2 Offline Billing PWA (/api/billing/sync)
 * - Stage 5 Billing Software File Upload (/api/connectors/billing/import-file)
 * - Stage 5 Cloud POS Webhook & Simulation (/api/connectors/billing/webhook/:clientId)
 *
 * Enforces unique { client_id, bill_number } and { client_id, bill_number, sku }
 * so duplicate files or retried webhooks NEVER double-reduce inventory.
 */
export async function syncBillsToMongo(
  db: Db,
  params: {
    clientId: string;
    actorUserId: string;
    bills: SingleBillInput[];
    autoRegisterMissingSkus?: boolean;
  }
): Promise<SyncBillsOutcome> {
  const { clientId, actorUserId, bills, autoRegisterMissingSkus = false } = params;
  const now = new Date();
  const results: BillSyncItemResult[] = [];
  let syncedTotalInr = 0;

  for (const bill of bills) {
    const billNo = bill.bill_number.trim();

    // 1. Fast-path duplicate check
    const existingOrder = await db
      .collection(COLLECTIONS.orders)
      .findOne({ client_id: clientId, bill_number: billNo });

    if (existingOrder) {
      results.push({
        bill_number: billNo,
        status: "duplicate_ignored",
        stock_reduced: false,
        total_inr: Number(existingOrder.total_inr || 0),
        items_count: Array.isArray(existingOrder.items) ? existingOrder.items.length : bill.items.length
      });
      continue;
    }

    // 2. Validate SKUs belong strictly to THIS client_id
    const skus = [...new Set(bill.items.map((it) => it.sku.trim()))];
    const productDocs = await db
      .collection(COLLECTIONS.products)
      .find({ client_id: clientId, sku: { $in: skus } })
      .toArray();
    const prodBySku = new Map(productDocs.map((p) => [String(p.sku), p]));

    // Optionally auto-register unknown SKUs from billing software exports when requested
    if (autoRegisterMissingSkus) {
      for (const it of bill.items) {
        const sku = it.sku.trim();
        if (!prodBySku.has(sku)) {
          const newProd = {
            client_id: clientId,
            sku,
            title: it.title?.trim() || sku,
            price_inr: typeof it.unit_price_inr === "number" ? it.unit_price_inr : 0,
            stock_available: 0,
            stock_reserved: 0,
            stock_damaged: 0,
            low_stock_threshold: 5,
            active: true,
            source: "connector_auto_registered",
            created_at: now,
            updated_at: now
          };
          const ins = await db.collection(COLLECTIONS.products).insertOne(newProd);
          prodBySku.set(sku, { _id: ins.insertedId, ...newProd });
        }
      }
    }

    const missingSku = skus.find((s) => !prodBySku.has(s));
    if (missingSku) {
      results.push({
        bill_number: billNo,
        status: "rejected",
        stock_reduced: false,
        error: `SKU "${missingSku}" does not exist in this client's inventory.`
      });
      continue;
    }

    // 3. Merge duplicate SKU lines inside the same bill deterministically
    const mergedBySku = new Map<string, { sku: string; qty: number; unit_price_inr?: number }>();
    for (const it of bill.items) {
      const sku = it.sku.trim();
      const prev = mergedBySku.get(sku);
      if (prev) {
        prev.qty += it.qty;
      } else {
        mergedBySku.set(sku, { sku, qty: it.qty, unit_price_inr: it.unit_price_inr });
      }
    }

    const enrichedItems = Array.from(mergedBySku.values()).map((it) => {
      const prod = prodBySku.get(it.sku)!;
      const unitPrice =
        typeof it.unit_price_inr === "number" && it.unit_price_inr > 0
          ? it.unit_price_inr
          : Number(prod.price_inr || 0);
      return {
        product_id: String(prod._id),
        sku: it.sku,
        title: String(prod.title || it.sku),
        qty: it.qty,
        unit_price_inr: unitPrice,
        line_total_inr: unitPrice * it.qty
      };
    });

    const totalInr = enrichedItems.reduce((sum, it) => sum + it.line_total_inr, 0);
    const orderId = `ord_${crypto.randomBytes(6).toString("hex")}`;
    const orderNo = `SHOP-${billNo}`;
    const billTimestamp = bill.created_offline_at ? new Date(bill.created_offline_at) : now;

    // 4. Atomic duplicate protection via unique partial index { client_id, bill_number }
    try {
      await db.collection(COLLECTIONS.orders).insertOne({
        _id: orderId as never,
        client_id: clientId,
        order_no: orderNo,
        bill_number: billNo,
        channel: "shop",
        customer_label: bill.customer_label || "Walk-in Customer",
        items: enrichedItems,
        total_inr: totalInr,
        payment_mode: bill.payment_mode,
        status: "delivered",
        is_sale_recognized: true,
        is_sample_data: false,
        source: bill.source,
        connector_software: bill.software || null,
        recorded_by: actorUserId,
        created_offline_at: bill.created_offline_at || null,
        synced_at: now,
        created_at: isNaN(billTimestamp.getTime()) ? now : billTimestamp,
        updated_at: now
      });
    } catch (err: unknown) {
      const code = (err as { code?: number })?.code;
      if (code === 11000) {
        results.push({ bill_number: billNo, status: "duplicate_ignored", stock_reduced: false });
        continue;
      }
      throw err;
    }

    // 5. Record immutable stock_movements & deduct stock ONCE per { client_id, bill_number, sku }
    let anyStockReduced = false;
    for (const item of enrichedItems) {
      const idemKey = bill.idempotency_key
        ? `${bill.idempotency_key}:${item.sku}`
        : `bill:${billNo}:${item.sku}`;
      try {
        await db.collection(COLLECTIONS.stockMovements).insertOne({
          client_id: clientId,
          product_id: item.product_id,
          sku: item.sku,
          bill_number: billNo,
          order_id: orderId,
          movement_type: "sale_shop",
          delta_available: -item.qty,
          delta_reserved: 0,
          delta_damaged: 0,
          source: bill.source,
          connector_software: bill.software || null,
          idempotency_key: idemKey,
          recorded_by: actorUserId,
          created_at: now
        });

        const updatedProd = await db.collection(COLLECTIONS.products).findOneAndUpdate(
          { client_id: clientId, sku: item.sku },
          { $inc: { stock_available: -item.qty }, $set: { updated_at: now } },
          { returnDocument: "after" }
        );
        anyStockReduced = true;

        if (
          updatedProd &&
          Number(updatedProd.stock_available) <= Number(updatedProd.low_stock_threshold ?? 5)
        ) {
          await createNotification(db, {
            clientId,
            recipientRole: "client_owner",
            severity: "warn",
            title: `Low Stock Alert — ${item.sku}`,
            body: `${item.title} (${item.sku}) dropped to ${updatedProd.stock_available} unit(s) after bill ${billNo}.`,
            dedupeKey: `low_stock:${clientId}:${item.sku}:${updatedProd.stock_available}`
          });
        }
      } catch (err: unknown) {
        const code = (err as { code?: number })?.code;
        if (code !== 11000) throw err;
      }
    }

    syncedTotalInr += totalInr;
    results.push({
      bill_number: billNo,
      status: "synced",
      stock_reduced: anyStockReduced,
      total_inr: totalInr,
      items_count: enrichedItems.length
    });
  }

  // Update client's last sync timestamp
  await db.collection(COLLECTIONS.clients).updateOne(
    { _id: clientId as never },
    { $set: { last_inventory_sync_at: now, updated_at: now } }
  );

  const synced = results.filter((r) => r.status === "synced").length;
  const duplicateIgnored = results.filter((r) => r.status === "duplicate_ignored").length;
  const rejected = results.filter((r) => r.status === "rejected").length;

  return {
    client_id: clientId,
    synced_at: now.toISOString(),
    results,
    summary: {
      total: results.length,
      synced,
      duplicate_ignored: duplicateIgnored,
      rejected,
      synced_total_inr: syncedTotalInr
    }
  };
}
