import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb, TenantRepository } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { SingleBillSchema, syncBillsToMongo } from "../services/billing-sync-engine.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const SyncBillsBatchSchema = z.object({
  client_id: z.string().optional(),
  bills: z.array(SingleBillSchema).min(1).max(50)
});

const StockInSchema = z.object({
  client_id: z.string().optional(),
  sku: z.string().trim().min(1).max(60),
  title: z.string().trim().min(2).max(160).optional(),
  price_inr: z.number().nonnegative().optional(),
  low_stock_threshold: z.number().int().nonnegative().optional(),
  qty_added: z.number().int().positive().max(100000),
  note: z.string().trim().max(300).optional().default("Manual stock entry")
});

function resolveClientScope(user: SessionUser, bodyClientId?: string): string | null {
  if (user.role === "founder" || user.role === "handler") {
    return (bodyClientId && bodyClientId.trim()) || user.clientId || "cli_aarav_textiles";
  }
  return user.clientId || null;
}

export async function registerBillingRoutes(app: FastifyInstance): Promise<void> {
  // 1. Live Inventory & Billing Ledger (Products + Recent Movements + Recent Bills + Last Sync)
  app.get(
    "/api/inventory/ledger",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const repo = TenantRepository.forClient(db, clientId);
      const [clientDoc, products, movements, bills] = await Promise.all([
        db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
        repo.find(COLLECTIONS.products, { active: { $ne: false } }, { sort: { sku: 1 }, limit: 200 }),
        repo.find(COLLECTIONS.stockMovements, {}, { sort: { created_at: -1 }, limit: 40 }),
        repo.find(COLLECTIONS.orders, { channel: "shop" }, { sort: { created_at: -1 }, limit: 30 })
      ]);

      const hasSampleData =
        products.some((p) => Boolean(p.sample_batch_id)) || bills.some((b) => Boolean(b.sample_batch_id));

      return {
        ok: true,
        meta: { is_sample_data: hasSampleData },
        client_id: clientId,
        business_name: String(clientDoc?.display_name || clientId),
        last_inventory_sync_at: clientDoc?.last_inventory_sync_at || null,
        billing_connector: clientDoc?.billing_connector || null,
        products,
        movements,
        bills
      };
    }
  );

  // 2. Idempotent Offline/Online Shop Bill Sync (PRD Acceptance Tests #4 & #5)
  // Unique index { client_id, bill_number } + { client_id, bill_number, sku } stops double counting!
  app.post(
    "/api/billing/sync",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = SyncBillsBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid billing payload",
          issues: parsed.error.issues
        });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const outcome = await syncBillsToMongo(db, {
        clientId,
        actorUserId: user.sub,
        bills: parsed.data.bills
      });

      return {
        ok: true,
        ...outcome
      };
    }
  );

  // 3. Staff & Handler Stock Entry (adds stock to existing SKU or creates new SKU)
  app.post(
    "/api/inventory/stock-in",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = StockInSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid stock entry",
          issues: parsed.error.issues
        });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const now = new Date();
      const { sku, qty_added, title, price_inr, low_stock_threshold, note } = parsed.data;
      const existing = await db.collection(COLLECTIONS.products).findOne({ client_id: clientId, sku });

      let productId: string;
      let newStock: number;

      if (existing) {
        productId = String(existing._id);
        const updated = await db.collection(COLLECTIONS.products).findOneAndUpdate(
          { client_id: clientId, sku },
          { $inc: { stock_available: qty_added }, $set: { updated_at: now } },
          { returnDocument: "after" }
        );
        newStock = Number(updated?.stock_available ?? Number(existing.stock_available) + qty_added);
      } else {
        if (!title || typeof price_inr !== "number") {
          return reply.status(400).send({
            ok: false,
            error: `SKU "${sku}" is new — provide a product title and price_inr to add it.`
          });
        }
        const inserted = await db.collection(COLLECTIONS.products).insertOne({
          client_id: clientId,
          sku,
          title,
          price_inr,
          stock_available: qty_added,
          stock_reserved: 0,
          stock_damaged: 0,
          low_stock_threshold: low_stock_threshold ?? 5,
          original_photo_urls: [],
          is_sample_data: true,
          active: true,
          created_at: now,
          updated_at: now
        });
        productId = String(inserted.insertedId);
        newStock = qty_added;
      }

      await db.collection(COLLECTIONS.stockMovements).insertOne({
        client_id: clientId,
        product_id: productId,
        sku,
        movement_type: "stock_in",
        delta_available: qty_added,
        delta_reserved: 0,
        delta_damaged: 0,
        note,
        source: user.role === "handler" || user.role === "founder" ? "handler" : "offline_pwa",
        idempotency_key: `stockin:${crypto.randomBytes(8).toString("hex")}`,
        recorded_by: user.sub,
        created_at: now
      });

      await db.collection(COLLECTIONS.clients).updateOne(
        { _id: clientId as never },
        { $set: { last_inventory_sync_at: now, updated_at: now } }
      );

      return reply.status(201).send({
        ok: true,
        client_id: clientId,
        sku,
        qty_added,
        stock_available: newStock,
        synced_at: now.toISOString()
      });
    }
  );

  // 4. Live Client Analytics Overview (100% real MongoDB aggregations — zero fake Stitch numbers!)
  app.get(
    "/api/analytics/overview",
    { preHandler: requireAuth(["client_owner", "client_staff", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const repo = TenantRepository.forClient(db, clientId);
      const [clientDoc, products, orders, returns, approvals, briefs, activeContext, recentEvents] = await Promise.all([
        db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
        repo.find(COLLECTIONS.products, { active: { $ne: false } }, { limit: 500 }),
        repo.find(COLLECTIONS.orders, {}, { sort: { created_at: -1 }, limit: 500 }),
        repo.find(COLLECTIONS.returns, {}, { sort: { created_at: -1 }, limit: 200 }),
        repo.find(COLLECTIONS.approvals, {}, { sort: { sent_at: -1 }, limit: 100 }),
        repo.count(COLLECTIONS.briefs),
        repo.findOne(COLLECTIONS.contextVersions, { is_active: true }),
        repo.find(COLLECTIONS.events, {}, { sort: { created_at: -1 }, limit: 10 })
      ]);

      const recognized = orders.filter((o) => o.is_sale_recognized !== false && o.status !== "lost_in_transit");
      const shopOrders = orders.filter((o) => o.channel === "shop");
      const onlineOrders = orders.filter((o) => o.channel !== "shop");
      const lostOrders = orders.filter((o) => o.status === "lost_in_transit");
      const deliveredOrdersCount = orders.filter(
        (o) =>
          (o.status === "delivered" ||
            o.status === "completed" ||
            o.status === "exchanged" ||
            (o.channel === "shop" && o.is_sale_recognized !== false)) &&
          o.status !== "lost_in_transit" &&
          o.status !== "returned" &&
          o.status !== "returned_damaged" &&
          o.status !== "cancelled" &&
          o.status !== "cod_undelivered"
      ).length;
      const recognizedShop = recognized.filter((o) => o.channel === "shop");
      const recognizedOnline = recognized.filter((o) => o.channel !== "shop");

      const totalSalesInr = recognized.reduce((s, o) => s + Number(o.total_inr || 0), 0);
      const shopSalesInr = recognizedShop.reduce((s, o) => s + Number(o.total_inr || 0), 0);
      const onlineSalesInr = recognizedOnline.reduce((s, o) => s + Number(o.total_inr || 0), 0);
      const lostSalesExcludedInr = lostOrders.reduce((s, o) => s + Number(o.total_inr || 0), 0);
      const totalStockUnits = products.reduce((s, p) => s + Number(p.stock_available || 0), 0);
      const totalDamagedUnits = products.reduce((s, p) => s + Number(p.stock_damaged || 0), 0);
      const lowStockItems = products.filter(
        (p) => Number(p.stock_available || 0) <= Number(p.low_stock_threshold ?? 5)
      );
      const pendingApprovals = approvals.filter((a) => a.final_outcome === "pending").length;
      const hasSampleData =
        products.some((p) => Boolean(p.sample_batch_id)) || orders.some((o) => Boolean(o.sample_batch_id));

      // Compute Best Sellers, Slow Movers, and Monthly Revenue Trend directly from live MongoDB orders
      const nowMs = Date.now();
      const soldBySku = new Map<string, { units: number; revenue: number; lastSaleMs: number }>();
      const monthlyMap = new Map<string, { monthKey: string; label: string; revenueInr: number; ordersCount: number }>();

      for (const ord of recognized) {
        const dt = ord.created_at ? new Date(String(ord.created_at)) : new Date();
        const ts = isNaN(dt.getTime()) ? nowMs : dt.getTime();
        const mk = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
        const mLabel = dt.toLocaleString("en-IN", { month: "short", year: "2-digit", timeZone: "UTC" });
        const bucket = monthlyMap.get(mk) || { monthKey: mk, label: mLabel, revenueInr: 0, ordersCount: 0 };
        bucket.revenueInr += Number(ord.total_inr || 0);
        bucket.ordersCount += 1;
        monthlyMap.set(mk, bucket);

        const items = Array.isArray(ord.items) ? ord.items : [];
        for (const it of items) {
          const sku = String(it.sku || "");
          if (!sku) continue;
          const prev = soldBySku.get(sku) || { units: 0, revenue: 0, lastSaleMs: 0 };
          prev.units += Number(it.qty || 0);
          prev.revenue += Number(it.line_total_inr || 0);
          if (ts > prev.lastSaleMs) prev.lastSaleMs = ts;
          soldBySku.set(sku, prev);
        }
      }

      const rankedSkus = products.map((p) => {
        const sku = String(p.sku || "");
        const agg = soldBySku.get(sku) || { units: 0, revenue: 0, lastSaleMs: 0 };
        const daysSinceLastSale = agg.lastSaleMs > 0 ? Math.max(0, Math.floor((nowMs - agg.lastSaleMs) / 86400000)) : null;
        return {
          sku,
          title: String(p.title || sku),
          unitsSold: agg.units,
          revenueInr: agg.revenue,
          stockAvailable: Number(p.stock_available || 0),
          stockDamaged: Number(p.stock_damaged || 0),
          threshold: Number(p.low_stock_threshold ?? 5),
          daysSinceLastSale,
          isSample: Boolean(p.sample_batch_id)
        };
      });

      const bestSellers = [...rankedSkus]
        .filter((s) => s.unitsSold > 0)
        .sort((a, b) => b.unitsSold - a.unitsSold || b.revenueInr - a.revenueInr)
        .slice(0, 3);

      const slowMovers = [...rankedSkus]
        .sort((a, b) => a.unitsSold - b.unitsSold || (b.daysSinceLastSale ?? 999) - (a.daysSinceLastSale ?? 999))
        .slice(0, 3);

      const monthlyTrend = Array.from(monthlyMap.values())
        .sort((a, b) => a.monthKey.localeCompare(b.monthKey))
        .slice(-6);

      const lostParcels = lostOrders.map((o) => {
        const firstItem = Array.isArray(o.items) && o.items[0] ? o.items[0] : null;
        return {
          orderNo: String(o.order_no || ""),
          sku: String(firstItem?.sku || ""),
          title: String(firstItem?.title || ""),
          totalInr: Number(o.total_inr || 0),
          courierPartner: String(o.courier_partner || "Courier Partner"),
          courierClaimStatus: String(o.courier_claim_status || "filed"),
          isSample: Boolean(o.sample_batch_id)
        };
      });

      const returnsSellableCount = returns.filter((r) => r.condition === "sellable").length;
      const returnsDamagedCount = returns.filter((r) => r.condition === "damaged").length;
      const totalRefundInr = returns.reduce((s, r) => s + Number(r.refund_inr || 0), 0);

      return {
        ok: true,
        meta: { is_sample_data: hasSampleData },
        client_id: clientId,
        business_name: String(clientDoc?.display_name || clientId),
        plan_tier: String(clientDoc?.plan_tier || "mid"),
        last_sync_at: clientDoc?.last_inventory_sync_at || null,
        kpis: {
          totalSalesInr,
          shopSalesInr,
          onlineSalesInr,
          lostSalesExcludedInr,
          totalOrders: orders.length,
          shopOrdersCount: shopOrders.length,
          onlineOrdersCount: onlineOrders.length,
          recognizedOrders: recognized.length,
          deliveredOrdersCount,
          lostParcelsCount: lostOrders.length,
          returnsCount: returns.length,
          returnsSellableCount,
          returnsDamagedCount,
          totalSkus: products.length,
          totalStockUnits,
          totalDamagedUnits,
          lowStockCount: lowStockItems.length,
          pendingApprovals,
          briefsCount: briefs,
          contextVersionNo: activeContext ? Number(activeContext.version_no) : 0,
          contextGapsCount: activeContext && Array.isArray(activeContext.gaps) ? activeContext.gaps.length : 0
        },
        bestSellers,
        slowMovers,
        monthlyTrend,
        lostParcels,
        returnsDetail: {
          sellableCount: returnsSellableCount,
          damagedCount: returnsDamagedCount,
          totalRefundInr,
          items: returns.slice(0, 10)
        },
        lowStockItems: lowStockItems.slice(0, 10),
        recentOrders: orders.slice(0, 10),
        recentEvents
      };
    }
  );
}
