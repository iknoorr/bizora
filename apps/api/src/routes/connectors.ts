import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { COLLECTIONS } from "@bizora/shared";
import { getDb, TenantRepository } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";
import { syncBillsToMongo } from "../services/billing-sync-engine.js";
import {
  BILLING_SOFTWARE_OPTIONS,
  ensureClientBillingConnector,
  getBillingSoftwareMeta,
  normalizeWebhookOrJsonPayload,
  parseBillingExportFile,
  updateClientBillingConnector
} from "../services/billing-connector.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

const UpdateConnectorConfigSchema = z.object({
  client_id: z.string().optional(),
  software: z.string().trim().min(1).max(60).optional(),
  software_notes: z.string().trim().max(300).nullable().optional(),
  mode: z.enum(["offline_pwa", "file_import", "webhook"]).optional(),
  rotate_secret: z.boolean().optional()
});

const ImportFileSchema = z.object({
  client_id: z.string().optional(),
  software: z.string().trim().max(60).optional(),
  filename: z.string().trim().min(1).max(200),
  content: z.string().min(1, "Attached file content is empty.").max(2 * 1024 * 1024),
  auto_register_missing_skus: z.boolean().optional().default(false)
});

const SimulatePushSchema = z.object({
  client_id: z.string().optional(),
  software: z.string().trim().max(60).optional(),
  repeat_bill_number: z.string().trim().max(80).optional()
});

function resolveClientScope(user: SessionUser, requestedClientId?: string): string | null {
  if (user.role === "founder" || user.role === "handler") {
    return (requestedClientId && requestedClientId.trim()) || user.clientId || "cli_aarav_textiles";
  }
  return user.clientId || null;
}

export async function registerConnectorRoutes(app: FastifyInstance): Promise<void> {
  // 1. Get Billing Software Connector config, webhook URL, sync history & supported software list
  app.get(
    "/api/connectors/billing",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;
      const q = (req.query || {}) as { client_id?: string };
      const clientId = resolveClientScope(user, q.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const repo = TenantRepository.forClient(db, clientId);
      const [connector, clientDoc, syncEvents, products] = await Promise.all([
        ensureClientBillingConnector(db, clientId),
        db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
        repo.find(
          COLLECTIONS.events,
          { event_type: "connector.billing_sync" },
          { sort: { created_at: -1 }, limit: 25 }
        ),
        repo.find(COLLECTIONS.products, { active: { $ne: false } }, { sort: { sku: 1 }, limit: 10 })
      ]);

      const host = req.headers.host || "127.0.0.1:4000";
      const proto = req.headers["x-forwarded-proto"] || "http";
      const webhookUrl = `${proto}://${host}/api/connectors/billing/webhook/${clientId}`;

      // For internal roles, also return lightweight summary of all clients and their declared software
      let allClients: Array<{
        client_id: string;
        display_name: string;
        software: string;
        software_label: string;
        last_sync_at: string | null;
      }> = [];

      if (user.role === "founder" || user.role === "handler") {
        const docs = await db
          .collection(COLLECTIONS.clients)
          .find({})
          .sort({ display_name: 1 })
          .limit(50)
          .toArray();
        allClients = docs.map((d) => {
          const bc = (d.billing_connector || {}) as Record<string, unknown>;
          const meta = getBillingSoftwareMeta(typeof bc.software === "string" ? bc.software : "handwritten");
          return {
            client_id: String(d._id),
            display_name: String(d.display_name || d._id),
            software: meta.id,
            software_label: String(bc.software_label || meta.label),
            last_sync_at: (bc.last_sync_at as string | null) || null
          };
        });
      }

      return {
        ok: true,
        client_id: clientId,
        business_name: String(clientDoc?.display_name || clientId),
        connector,
        webhook_url: webhookUrl,
        sample_skus: products.map((p) => ({
          sku: String(p.sku),
          title: String(p.title || p.sku),
          price_inr: Number(p.price_inr || 0),
          stock_available: Number(p.stock_available || 0)
        })),
        sync_history: syncEvents,
        supported_software: BILLING_SOFTWARE_OPTIONS,
        all_clients: allClients
      };
    }
  );

  // 2. Update Billing Software Connector config (software type, notes, or rotate webhook secret)
  app.put(
    "/api/connectors/billing/config",
    { preHandler: requireAuth(["client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = UpdateConnectorConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid connector configuration."
        });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const updated = await updateClientBillingConnector(db, clientId, {
        software: parsed.data.software,
        software_notes: parsed.data.software_notes,
        mode: parsed.data.mode,
        rotate_secret: parsed.data.rotate_secret
      });

      await db.collection(COLLECTIONS.auditLog).insertOne({
        client_id: clientId,
        actor_user_id: user.sub,
        actor_role: user.role,
        action: "connector.billing_config_updated",
        resource_type: "client",
        resource_id: clientId,
        diff_summary: `Software: ${updated.software_label} (${updated.mode})${parsed.data.rotate_secret ? " • secret rotated" : ""}`,
        created_at: new Date()
      });

      return { ok: true, client_id: clientId, connector: updated };
    }
  );

  // 3. Attach / Import Billing Software Export File (CSV, JSON, or Tally XML)
  app.post(
    "/api/connectors/billing/import-file",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = ImportFileSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          ok: false,
          error: parsed.error.issues[0]?.message || "Invalid file import payload."
        });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const connector = await ensureClientBillingConnector(db, clientId);
      const softwareMeta = parsed.data.software
        ? getBillingSoftwareMeta(parsed.data.software)
        : getBillingSoftwareMeta(connector.software);

      let parsedFile;
      try {
        parsedFile = parseBillingExportFile({
          filename: parsed.data.filename,
          content: parsed.data.content,
          software: softwareMeta.id
        });
      } catch (err: unknown) {
        return reply.status(400).send({
          ok: false,
          error: err instanceof Error ? err.message : "Could not parse attached billing file."
        });
      }

      const outcome = await syncBillsToMongo(db, {
        clientId,
        actorUserId: user.sub,
        bills: parsedFile.bills,
        autoRegisterMissingSkus: parsed.data.auto_register_missing_skus
      });

      const now = new Date();
      const summaryText = `${outcome.summary.synced} synced, ${outcome.summary.duplicate_ignored} duplicate(s) ignored, ${outcome.summary.rejected} rejected (${parsed.data.filename})`;

      await db.collection(COLLECTIONS.clients).updateOne(
        { _id: clientId as never },
        {
          $set: {
            "billing_connector.last_sync_at": now.toISOString(),
            "billing_connector.last_sync_method": "file_upload",
            "billing_connector.last_sync_summary": summaryText,
            "billing_connector.status": "active",
            updated_at: now
          }
        }
      );

      await db.collection(COLLECTIONS.events).insertOne({
        client_id: clientId,
        event_type: "connector.billing_sync",
        software: softwareMeta.id,
        software_label: softwareMeta.label,
        method: "file_upload",
        detected_format: parsedFile.detectedFormat,
        filename: parsed.data.filename,
        actor_user_id: user.sub,
        actor_role: user.role,
        summary: outcome.summary,
        warnings: parsedFile.warnings,
        bill_numbers: outcome.results.slice(0, 20).map((r) => ({
          bill_number: r.bill_number,
          status: r.status,
          total_inr: r.total_inr || 0,
          error: r.error || null
        })),
        created_at: now
      });

      await db.collection(COLLECTIONS.auditLog).insertOne({
        client_id: clientId,
        actor_user_id: user.sub,
        actor_role: user.role,
        action: "connector.billing_file_imported",
        resource_type: "billing_connector",
        resource_id: clientId,
        diff_summary: `${softwareMeta.label} • ${summaryText}`,
        created_at: now
      });

      return {
        ok: true,
        detected_format: parsedFile.detectedFormat,
        software: softwareMeta.id,
        software_label: softwareMeta.label,
        filename: parsed.data.filename,
        warnings: parsedFile.warnings,
        ...outcome
      };
    }
  );

  // 4. External Cloud POS Webhook Endpoint (Zoho Books/POS, Shopify POS, Vyapar Cloud, Desktop Tally Bridge)
  // Authenticated via client-specific `x-bizora-connector-secret` header — strict tenant isolation!
  app.post("/api/connectors/billing/webhook/:clientId", async (req, reply) => {
    const db = getDb();
    if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });

    const { clientId } = req.params as { clientId: string };
    const providedSecret = String(
      req.headers["x-bizora-connector-secret"] ||
        (req.query as Record<string, string | undefined>)?.secret ||
        ""
    ).trim();

    if (!clientId || !providedSecret) {
      return reply.status(401).send({
        ok: false,
        error: "Missing x-bizora-connector-secret header."
      });
    }

    const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
    if (!clientDoc) {
      return reply.status(404).send({ ok: false, error: "Unknown client connector endpoint." });
    }

    const connector = await ensureClientBillingConnector(db, clientId);
    const expectedBuf = Buffer.from(connector.webhook_secret);
    const providedBuf = Buffer.from(providedSecret);
    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      return reply.status(403).send({ ok: false, error: "Invalid connector webhook secret." });
    }

    const softwareHeader = String(req.headers["x-bizora-software"] || connector.software);
    const softwareMeta = getBillingSoftwareMeta(softwareHeader);
    const warnings: string[] = [];
    const bills = normalizeWebhookOrJsonPayload(req.body, softwareMeta.id, warnings);

    if (bills.length === 0) {
      return reply.status(400).send({
        ok: false,
        error: "Webhook payload did not contain any valid bills (expected bill_number/invoice_number and SKU items).",
        warnings
      });
    }

    const outcome = await syncBillsToMongo(db, {
      clientId,
      actorUserId: `webhook:${softwareMeta.id}`,
      bills
    });

    const now = new Date();
    const summaryText = `${outcome.summary.synced} synced, ${outcome.summary.duplicate_ignored} duplicate(s) ignored via ${softwareMeta.label} webhook`;

    await db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      {
        $set: {
          "billing_connector.last_sync_at": now.toISOString(),
          "billing_connector.last_sync_method": "webhook",
          "billing_connector.last_sync_summary": summaryText,
          "billing_connector.status": "active",
          updated_at: now
        }
      }
    );

    await db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: "connector.billing_sync",
      software: softwareMeta.id,
      software_label: softwareMeta.label,
      method: "webhook",
      detected_format: "json",
      filename: null,
      actor_user_id: `webhook:${softwareMeta.id}`,
      actor_role: "connector",
      summary: outcome.summary,
      warnings,
      bill_numbers: outcome.results.slice(0, 20).map((r) => ({
        bill_number: r.bill_number,
        status: r.status,
        total_inr: r.total_inr || 0,
        error: r.error || null
      })),
      created_at: now
    });

    return {
      ok: true,
      software: softwareMeta.id,
      software_label: softwareMeta.label,
      warnings,
      ...outcome
    };
  });

  // 5. Simulate a Live Cloud POS Push (lets Founder / Handler / Owner test webhook + duplicate protection in 1 click)
  app.post(
    "/api/connectors/billing/simulate",
    { preHandler: requireAuth(["client_staff", "client_owner", "handler", "founder"]) },
    async (req, reply) => {
      const db = getDb();
      if (!db) return reply.status(503).send({ ok: false, error: "Backend storage not connected" });
      const user = (req as AuthedReq).sessionUser!;

      const parsed = SimulatePushSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error: "Invalid simulation request." });
      }

      const clientId = resolveClientScope(user, parsed.data.client_id);
      if (!clientId) return reply.status(400).send({ ok: false, error: "Missing client_id." });

      const connector = await ensureClientBillingConnector(db, clientId);
      const softwareMeta = getBillingSoftwareMeta(
        parsed.data.software || (connector.software === "handwritten" ? "tally" : connector.software)
      );

      // Pick the first active SKU for this client so the simulation uses REAL inventory
      const repo = TenantRepository.forClient(db, clientId);
      const products = await repo.find(COLLECTIONS.products, { active: { $ne: false } }, { sort: { sku: 1 }, limit: 2 });
      if (products.length === 0) {
        return reply.status(400).send({
          ok: false,
          error: "This client has no SKUs yet. Add at least 1 product in Shop Billing & Stock first."
        });
      }

      const prefixMap: Record<string, string> = {
        tally: "TLY",
        vyapar: "VYP",
        marg: "MRG",
        zoho_pos: "ZHO",
        busy: "BSY",
        shopify_pos: "SPOS"
      };
      const prefix = prefixMap[softwareMeta.id] || "POS";
      const billNo =
        parsed.data.repeat_bill_number?.trim() ||
        `${prefix}-${new Date().getFullYear()}-${Math.floor(10000 + Math.random() * 89999)}`;

      const prod = products[0];
      const outcome = await syncBillsToMongo(db, {
        clientId,
        actorUserId: user.sub,
        bills: [
          {
            bill_number: billNo,
            payment_mode: "upi",
            customer_label: `${softwareMeta.label} Counter Sale`,
            source: "connector",
            software: softwareMeta.id,
            created_offline_at: new Date().toISOString(),
            items: [
              {
                sku: String(prod.sku),
                qty: 1,
                unit_price_inr: Number(prod.price_inr || 0)
              }
            ]
          }
        ]
      });

      const now = new Date();
      const summaryText = `${outcome.summary.synced} synced, ${outcome.summary.duplicate_ignored} duplicate(s) ignored (${softwareMeta.label} push ${billNo})`;

      await db.collection(COLLECTIONS.clients).updateOne(
        { _id: clientId as never },
        {
          $set: {
            "billing_connector.last_sync_at": now.toISOString(),
            "billing_connector.last_sync_method": "simulated_push",
            "billing_connector.last_sync_summary": summaryText,
            "billing_connector.status": "active",
            updated_at: now
          }
        }
      );

      await db.collection(COLLECTIONS.events).insertOne({
        client_id: clientId,
        event_type: "connector.billing_sync",
        software: softwareMeta.id,
        software_label: softwareMeta.label,
        method: "simulated_push",
        detected_format: "json",
        filename: null,
        actor_user_id: user.sub,
        actor_role: user.role,
        summary: outcome.summary,
        warnings: [],
        bill_numbers: outcome.results.map((r) => ({
          bill_number: r.bill_number,
          status: r.status,
          total_inr: r.total_inr || 0,
          error: r.error || null
        })),
        created_at: now
      });

      return {
        ok: true,
        simulated_bill_number: billNo,
        sku_used: String(prod.sku),
        software: softwareMeta.id,
        software_label: softwareMeta.label,
        ...outcome
      };
    }
  );
}
