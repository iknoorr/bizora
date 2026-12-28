import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS } from "@bizora/shared";
import { sanitizeUntrustedData } from "../ai/context-generator.js";
import type { SingleBillInput } from "./billing-sync-engine.js";

export const BILLING_SOFTWARE_OPTIONS = [
  {
    id: "handwritten",
    label: "Handwritten / Paper Register",
    mode: "offline_pwa" as const,
    description: "Uses Bizora's built-in Offline Shop Billing & Stock screen."
  },
  {
    id: "tally",
    label: "TallyPrime / Tally ERP",
    mode: "file_import" as const,
    description: "Import daily Sales Register CSV, JSON, or Tally XML voucher exports."
  },
  {
    id: "vyapar",
    label: "Vyapar",
    mode: "file_import" as const,
    description: "Import Vyapar Sale Report CSV/Excel exports or connect via webhook."
  },
  {
    id: "marg",
    label: "Marg ERP",
    mode: "file_import" as const,
    description: "Import Marg ERP sales bill exports with automatic SKU deduplication."
  },
  {
    id: "zoho_pos",
    label: "Zoho Books / Zoho POS",
    mode: "webhook" as const,
    description: "Real-time cloud webhook push or CSV/JSON invoice export."
  },
  {
    id: "busy",
    label: "Busy Accounting",
    mode: "file_import" as const,
    description: "Import Busy billing register CSV/JSON exports."
  },
  {
    id: "shopify_pos",
    label: "Shopify POS",
    mode: "webhook" as const,
    description: "Real-time POS order webhook or CSV export import."
  },
  {
    id: "excel_csv",
    label: "Excel / Custom CSV",
    mode: "file_import" as const,
    description: "Upload any standard CSV or JSON sales sheet."
  },
  {
    id: "other",
    label: "Other Billing Software",
    mode: "file_import" as const,
    description: "Universal CSV, JSON, or webhook adapter."
  }
] as const;

export type BillingSoftwareId = (typeof BILLING_SOFTWARE_OPTIONS)[number]["id"];

export interface BillingConnectorConfig {
  software: BillingSoftwareId;
  software_label: string;
  software_notes: string | null;
  mode: "offline_pwa" | "file_import" | "webhook";
  webhook_secret: string;
  status: "active" | "ready";
  last_sync_at: string | null;
  last_sync_method: string | null;
  last_sync_summary: string | null;
  updated_at: string;
}

export function getBillingSoftwareMeta(id?: string | null) {
  const clean = String(id || "").trim().toLowerCase();
  return (
    BILLING_SOFTWARE_OPTIONS.find((opt) => opt.id === clean) ||
    BILLING_SOFTWARE_OPTIONS.find((opt) => opt.label.toLowerCase() === clean) ||
    BILLING_SOFTWARE_OPTIONS[0]
  );
}

export function generateConnectorSecret(): string {
  return `bz_conn_${crypto.randomBytes(16).toString("hex")}`;
}

export async function ensureClientBillingConnector(
  db: Db,
  clientId: string
): Promise<BillingConnectorConfig> {
  const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
  const existing = (clientDoc?.billing_connector || null) as Partial<BillingConnectorConfig> | null;

  if (existing && existing.webhook_secret && existing.software) {
    const meta = getBillingSoftwareMeta(existing.software);
    return {
      software: meta.id,
      software_label: existing.software_label || meta.label,
      software_notes: existing.software_notes ?? null,
      mode: existing.mode || meta.mode,
      webhook_secret: existing.webhook_secret,
      status: existing.status || "ready",
      last_sync_at: existing.last_sync_at || null,
      last_sync_method: existing.last_sync_method || null,
      last_sync_summary: existing.last_sync_summary || null,
      updated_at: existing.updated_at || new Date().toISOString()
    };
  }

  const nowIso = new Date().toISOString();
  const initial: BillingConnectorConfig = {
    software: "handwritten",
    software_label: "Handwritten / Paper Register",
    software_notes: null,
    mode: "offline_pwa",
    webhook_secret: generateConnectorSecret(),
    status: "ready",
    last_sync_at: null,
    last_sync_method: null,
    last_sync_summary: null,
    updated_at: nowIso
  };

  await db.collection(COLLECTIONS.clients).updateOne(
    { _id: clientId as never },
    { $set: { billing_connector: initial, updated_at: new Date() } }
  );

  return initial;
}

export async function updateClientBillingConnector(
  db: Db,
  clientId: string,
  updates: {
    software?: string;
    software_notes?: string | null;
    mode?: "offline_pwa" | "file_import" | "webhook";
    rotate_secret?: boolean;
  }
): Promise<BillingConnectorConfig> {
  const current = await ensureClientBillingConnector(db, clientId);
  const meta = updates.software ? getBillingSoftwareMeta(updates.software) : getBillingSoftwareMeta(current.software);

  const next: BillingConnectorConfig = {
    ...current,
    software: meta.id,
    software_label: meta.label,
    software_notes:
      updates.software_notes !== undefined
        ? updates.software_notes
          ? sanitizeUntrustedData(updates.software_notes)
          : null
        : current.software_notes,
    mode: updates.mode || (updates.software ? meta.mode : current.mode),
    webhook_secret: updates.rotate_secret ? generateConnectorSecret() : current.webhook_secret,
    status: meta.id === "handwritten" ? "ready" : "active",
    updated_at: new Date().toISOString()
  };

  await db.collection(COLLECTIONS.clients).updateOne(
    { _id: clientId as never },
    { $set: { billing_connector: next, updated_at: new Date() } }
  );

  return next;
}

function normalizePaymentMode(raw?: unknown): "cash" | "upi" | "card" | "prepaid" | "cod" | "test" {
  const val = String(raw || "").trim().toLowerCase();
  if (val.includes("upi") || val.includes("gpay") || val.includes("phonepe") || val.includes("paytm")) return "upi";
  if (val.includes("card") || val.includes("credit") || val.includes("debit") || val.includes("pos")) return "card";
  if (val.includes("prepaid") || val.includes("online") || val.includes("bank") || val.includes("neft")) return "prepaid";
  if (val.includes("cod")) return "cod";
  return "cash";
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function pickColIndex(headers: string[], aliases: string[]): number {
  const norm = headers.map(normalizeHeader);
  for (const alias of aliases) {
    const idx = norm.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

function parseNumberSafe(raw?: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cleaned = String(raw).replace(/[₹,\s]/g, "").replace(/[^\d.-]/g, "");
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : undefined;
}

export interface ParsedBillingFile {
  detectedFormat: "csv" | "json" | "tally_xml";
  bills: SingleBillInput[];
  warnings: string[];
}

/**
 * Parses billing software export files (CSV from Tally/Vyapar/Marg/Zoho/Excel,
 * JSON payloads, or Tally XML voucher exports) into deterministic SingleBillInput[].
 * Multiple rows with the same bill_number are grouped into a single multi-item bill.
 */
export function parseBillingExportFile(params: {
  filename: string;
  content: string;
  software?: string;
}): ParsedBillingFile {
  const raw = params.content.replace(/^\uFEFF/, "").trim();
  const warnings: string[] = [];
  const softwareTag = params.software || "csv_import";

  if (!raw) {
    throw new Error("The attached file is empty.");
  }

  // 1. JSON format (Direct bills array, { bills: [...] }, or Zoho/Shopify invoice payload)
  if (raw.startsWith("{") || raw.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Invalid JSON file format. Please check the export file.");
    }
    const bills = normalizeWebhookOrJsonPayload(parsed, softwareTag, warnings);
    return { detectedFormat: "json", bills, warnings };
  }

  // 2. Tally XML format (<VOUCHER> ... <VOUCHERNUMBER> ... <ALLINVENTORYENTRIES.LIST>)
  if (raw.startsWith("<") && /<VOUCHER\b/i.test(raw)) {
    const voucherMatches = raw.match(/<VOUCHER\b[\s\S]*?<\/VOUCHER>/gi) || [];
    const bills: SingleBillInput[] = [];
    for (const block of voucherMatches) {
      const billNoMatch = block.match(/<VOUCHERNUMBER>([\s\S]*?)<\/VOUCHERNUMBER>/i);
      const dateMatch = block.match(/<DATE>([\s\S]*?)<\/DATE>/i);
      const partyMatch = block.match(/<PARTYLEDGERNAME>([\s\S]*?)<\/PARTYLEDGERNAME>/i);
      const billNo = sanitizeUntrustedData(billNoMatch?.[1] || "");
      if (!billNo) continue;

      const invBlocks = block.match(/<ALLINVENTORYENTRIES\.LIST>[\s\S]*?<\/ALLINVENTORYENTRIES\.LIST>/gi) || [];
      const items: SingleBillInput["items"] = [];
      for (const inv of invBlocks) {
        const skuMatch = inv.match(/<STOCKITEMNAME>([\s\S]*?)<\/STOCKITEMNAME>/i);
        const qtyMatch = inv.match(/<(?:ACTUALQTY|BILLEDQTY)>([\s\S]*?)<\/(?:ACTUALQTY|BILLEDQTY)>/i);
        const rateMatch = inv.match(/<RATE>([\s\S]*?)<\/RATE>/i);
        const sku = sanitizeUntrustedData(skuMatch?.[1] || "");
        const qty = Math.max(1, Math.round(Math.abs(parseNumberSafe(qtyMatch?.[1]) || 1)));
        const rate = parseNumberSafe(rateMatch?.[1]);
        if (sku) {
          items.push({ sku, qty, unit_price_inr: rate });
        }
      }
      if (items.length > 0) {
        bills.push({
          bill_number: billNo,
          payment_mode: "cash",
          customer_label: sanitizeUntrustedData(partyMatch?.[1] || "Tally Customer") || "Tally Customer",
          source: "connector",
          software: "tally",
          created_offline_at: dateMatch?.[1]?.trim(),
          items
        });
      }
    }
    if (bills.length === 0) {
      throw new Error("No valid Tally <VOUCHER> sales entries found in XML file.");
    }
    return { detectedFormat: "tally_xml", bills, warnings };
  }

  // 3. CSV format (Tally, Vyapar, Marg, Zoho, Busy, Excel)
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    throw new Error("CSV must contain a header row and at least one bill row.");
  }

  const headers = parseCsvLine(lines[0]);
  const billIdx = pickColIndex(headers, [
    "billnumber",
    "billno",
    "invoiceno",
    "invoicenumber",
    "voucherno",
    "vouchernumber",
    "receiptno",
    "orderno"
  ]);
  const skuIdx = pickColIndex(headers, [
    "sku",
    "itemcode",
    "productcode",
    "stockitem",
    "item",
    "skucode"
  ]);
  const qtyIdx = pickColIndex(headers, [
    "qty",
    "quantity",
    "billedqty",
    "units",
    "count"
  ]);
  const priceIdx = pickColIndex(headers, [
    "unitpriceinr",
    "unitprice",
    "rate",
    "price",
    "priceinr",
    "sellingprice"
  ]);
  const titleIdx = pickColIndex(headers, [
    "productname",
    "itemname",
    "title",
    "description"
  ]);
  const payIdx = pickColIndex(headers, [
    "paymentmode",
    "payment",
    "paymenttype",
    "mode"
  ]);
  const dateIdx = pickColIndex(headers, [
    "date",
    "billdate",
    "invoicedate",
    "voucherdate",
    "createdat"
  ]);
  const custIdx = pickColIndex(headers, [
    "customer",
    "customerlabel",
    "partyname",
    "customername",
    "buyer"
  ]);

  if (billIdx === -1 || skuIdx === -1) {
    throw new Error(
      `CSV header must include a Bill/Invoice Number column (e.g. "bill_number" or "Invoice No") and an SKU column (e.g. "sku" or "Item Code"). Found columns: ${headers.join(", ")}`
    );
  }

  const grouped = new Map<string, SingleBillInput>();

  for (let r = 1; r < lines.length; r++) {
    const cols = parseCsvLine(lines[r]);
    const billNo = sanitizeUntrustedData(cols[billIdx] || "");
    const sku = sanitizeUntrustedData(cols[skuIdx] || "");
    if (!billNo || !sku) {
      warnings.push(`Row ${r + 1} skipped (missing bill number or SKU).`);
      continue;
    }

    const qtyRaw = qtyIdx !== -1 ? parseNumberSafe(cols[qtyIdx]) : 1;
    const qty = Math.max(1, Math.round(qtyRaw || 1));
    const unitPrice = priceIdx !== -1 ? parseNumberSafe(cols[priceIdx]) : undefined;
    const title = titleIdx !== -1 ? sanitizeUntrustedData(cols[titleIdx] || "") : undefined;

    const existing = grouped.get(billNo);
    if (existing) {
      existing.items.push({ sku, qty, unit_price_inr: unitPrice, title: title || undefined });
    } else {
      grouped.set(billNo, {
        bill_number: billNo,
        payment_mode: payIdx !== -1 ? normalizePaymentMode(cols[payIdx]) : "cash",
        customer_label:
          custIdx !== -1 && cols[custIdx]
            ? sanitizeUntrustedData(cols[custIdx])
            : "Walk-in Customer",
        source: "connector",
        software: softwareTag,
        created_offline_at: dateIdx !== -1 && cols[dateIdx] ? cols[dateIdx].trim() : undefined,
        items: [{ sku, qty, unit_price_inr: unitPrice, title: title || undefined }]
      });
    }
  }

  const bills = Array.from(grouped.values());
  if (bills.length === 0) {
    throw new Error("No valid bill rows were found in the attached CSV file.");
  }

  return { detectedFormat: "csv", bills, warnings };
}

/**
 * Normalizes JSON payloads from:
 * - Bizora native format `{ bills: [...] }`
 * - Zoho Books / POS `{ invoice: { invoice_number, line_items: [...] } }`
 * - Shopify POS `{ name, line_items: [{ sku, quantity, price }] }`
 * - Vyapar / Tally JSON arrays `[{ bill_number / invoice_no, sku, qty, rate }]`
 */
export function normalizeWebhookOrJsonPayload(
  payload: unknown,
  softwareTag: string,
  warnings: string[] = []
): SingleBillInput[] {
  const bills: SingleBillInput[] = [];

  if (Array.isArray(payload)) {
    const grouped = new Map<string, SingleBillInput>();
    for (let i = 0; i < payload.length; i++) {
      const row = payload[i] as Record<string, unknown>;
      if (!row || typeof row !== "object") continue;

      const billNo = sanitizeUntrustedData(
        String(row.bill_number || row.bill_no || row.invoice_number || row.invoice_no || row.voucher_no || row.name || "")
      );
      if (!billNo) {
        warnings.push(`Entry #${i + 1} skipped (missing bill/invoice number).`);
        continue;
      }

      const rawItems = (row.items || row.line_items) as Array<Record<string, unknown>> | undefined;
      if (Array.isArray(rawItems) && rawItems.length > 0) {
        const items = rawItems
          .map((it) => ({
            sku: sanitizeUntrustedData(String(it.sku || it.item_code || it.stock_item || "")),
            qty: Math.max(1, Math.round(parseNumberSafe(it.qty ?? it.quantity) || 1)),
            unit_price_inr: parseNumberSafe(it.unit_price_inr ?? it.rate ?? it.price),
            title: sanitizeUntrustedData(String(it.title || it.name || it.item_name || "")) || undefined
          }))
          .filter((it) => it.sku.length > 0);
        if (items.length > 0) {
          bills.push({
            bill_number: billNo,
            payment_mode: normalizePaymentMode(row.payment_mode || row.payment_type || row.gateway),
            customer_label: sanitizeUntrustedData(String(row.customer_label || row.customer_name || row.party_name || "Walk-in Customer")),
            source: "connector",
            software: softwareTag,
            created_offline_at: typeof row.date === "string" ? row.date : typeof row.created_at === "string" ? row.created_at : undefined,
            items
          });
        }
      } else {
        // Flat JSON row (one item per object, group by billNo)
        const sku = sanitizeUntrustedData(String(row.sku || row.item_code || ""));
        if (!sku) continue;
        const qty = Math.max(1, Math.round(parseNumberSafe(row.qty ?? row.quantity) || 1));
        const unitPrice = parseNumberSafe(row.unit_price_inr ?? row.rate ?? row.price);
        const title = sanitizeUntrustedData(String(row.title || row.product_name || "")) || undefined;
        const prev = grouped.get(billNo);
        if (prev) {
          prev.items.push({ sku, qty, unit_price_inr: unitPrice, title });
        } else {
          grouped.set(billNo, {
            bill_number: billNo,
            payment_mode: normalizePaymentMode(row.payment_mode || row.payment_type),
            customer_label: sanitizeUntrustedData(String(row.customer_label || row.customer_name || "Walk-in Customer")),
            source: "connector",
            software: softwareTag,
            created_offline_at: typeof row.date === "string" ? row.date : undefined,
            items: [{ sku, qty, unit_price_inr: unitPrice, title }]
          });
        }
      }
    }
    bills.push(...grouped.values());
    return bills;
  }

  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.bills)) {
      return normalizeWebhookOrJsonPayload(obj.bills, softwareTag, warnings);
    }
    if (Array.isArray(obj.invoices)) {
      return normalizeWebhookOrJsonPayload(obj.invoices, softwareTag, warnings);
    }
    if (obj.invoice && typeof obj.invoice === "object") {
      return normalizeWebhookOrJsonPayload([obj.invoice], softwareTag, warnings);
    }
    if (obj.bill_number || obj.invoice_number || obj.name) {
      return normalizeWebhookOrJsonPayload([obj], softwareTag, warnings);
    }
  }

  return bills;
}
