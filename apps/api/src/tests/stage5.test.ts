import assert from "node:assert/strict";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "../server.js";
import { connectMongo, getDb, seedDemoAccounts } from "../db/index.js";
import { initializeDatabase } from "../db/init-indexes.js";

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader || "";
  return raw.split(";")[0] || "";
}

async function run() {
  const db = await connectMongo();
  if (!db) throw new Error("MongoDB Atlas not connected.");
  await initializeDatabase(db);
  await seedDemoAccounts(db);

  const app = await buildServer();
  const suffix = Date.now().toString().slice(-6);
  const testSku = `STG5-SKU-${suffix}`;
  const createdBillNumbers: string[] = [];

  try {
    // 1. Login as Client Owner (Aarav Textiles) & Founder
    const ownerLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "aarav@aaravtextiles.in", password: "Bizora123" }
    });
    assert.equal(ownerLogin.statusCode, 200);
    const ownerCookie = extractCookie(ownerLogin.headers["set-cookie"]);

    const founderLogin = await app.inject({
      method: "POST",
      url: "/api/auth/internal/login",
      payload: { email: "founder@bizora.in", password: "Bizora123" }
    });
    assert.equal(founderLogin.statusCode, 200);
    const founderCookie = extractCookie(founderLogin.headers["set-cookie"]);

    // Seed a dedicated temporary SKU for Aarav Textiles so real SKUs stay untouched
    const stockRes = await app.inject({
      method: "POST",
      url: "/api/inventory/stock-in",
      headers: { cookie: ownerCookie },
      payload: {
        sku: testSku,
        title: "Stage 5 Test Handloom Dupatta",
        price_inr: 1500,
        qty_added: 20
      }
    });
    assert.ok(stockRes.statusCode === 200 || stockRes.statusCode === 201);

    // 2. Tweak #1: Client Brief with billing_software syncs into Context File AND Connector Config
    const briefRes = await app.inject({
      method: "POST",
      url: "/api/briefs",
      headers: { cookie: ownerCookie },
      payload: {
        business_summary: "Handloom silk and cotton textile studio in Pune selling stoles and festive drapes.",
        industry: "Textile & Apparel",
        products_or_services: "Mulberry silk stoles, handwoven dupattas",
        city_location: "Pune",
        billing_software: "tally",
        billing_software_notes: "TallyPrime v4 daily register"
      }
    });
    assert.equal(briefRes.statusCode, 201, `Brief submit failed: ${briefRes.body}`);
    const briefData = briefRes.json();
    assert.equal(briefData.contextVersion.structured_profile.billing_software, "TallyPrime / Tally ERP");
    assert.equal(briefData.contextVersion.structured_profile.billing_software_id, "tally");
    assert.equal(briefData.contextVersion.structured_profile.billing_software_notes, "TallyPrime v4 daily register");

    const connGet = await app.inject({
      method: "GET",
      url: "/api/connectors/billing",
      headers: { cookie: ownerCookie }
    });
    assert.equal(connGet.statusCode, 200);
    const connData = connGet.json();
    assert.equal(connData.connector.software, "tally");
    assert.ok(connData.connector.webhook_secret.startsWith("bz_conn_"));
    const webhookSecret = connData.connector.webhook_secret;

    // 3. Tweak #2: Attach & import Tally CSV file (2 bills, one with 2 lines)
    const billA = `TLY-CSV-${suffix}-1`;
    const billB = `TLY-CSV-${suffix}-2`;
    createdBillNumbers.push(billA, billB);

    const csvContent = [
      "Invoice No,Date,Customer,Item Code,Qty,Rate,Payment Mode",
      `${billA},2026-12-28,Counter Walkin,${testSku},2,1500,UPI`,
      `${billB},2026-12-28,Festive Buyer,${testSku},1,1500,Cash`
    ].join("\n");

    const import1 = await app.inject({
      method: "POST",
      url: "/api/connectors/billing/import-file",
      headers: { cookie: ownerCookie },
      payload: {
        software: "tally",
        filename: `tally-sales-${suffix}.csv`,
        content: csvContent
      }
    });
    assert.equal(import1.statusCode, 200, `CSV import failed: ${import1.body}`);
    const import1Data = import1.json();
    assert.equal(import1Data.detected_format, "csv");
    assert.equal(import1Data.summary.synced, 2);
    assert.equal(import1Data.summary.duplicate_ignored, 0);
    assert.equal(import1Data.summary.synced_total_inr, 4500);

    let prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(Number(prodDoc?.stock_available), 17, "Stock should drop from 20 -> 17 after 3 units sold");

    // Re-upload EXACT SAME CSV -> duplicate bills ignored, stock stays 17!
    const import2 = await app.inject({
      method: "POST",
      url: "/api/connectors/billing/import-file",
      headers: { cookie: ownerCookie },
      payload: {
        software: "tally",
        filename: `tally-sales-${suffix}.csv`,
        content: csvContent
      }
    });
    assert.equal(import2.statusCode, 200);
    const import2Data = import2.json();
    assert.equal(import2Data.summary.synced, 0);
    assert.equal(import2Data.summary.duplicate_ignored, 2);

    prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(Number(prodDoc?.stock_available), 17, "Duplicate CSV upload MUST NOT reduce stock again");

    // 4. Tally XML file import
    const billXml = `TLY-XML-${suffix}`;
    createdBillNumbers.push(billXml);
    const xmlContent = `
      <ENVELOPE>
        <VOUCHER>
          <VOUCHERNUMBER>${billXml}</VOUCHERNUMBER>
          <DATE>2026-12-28</DATE>
          <PARTYLEDGERNAME>Cash Counter</PARTYLEDGERNAME>
          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>${testSku}</STOCKITEMNAME>
            <ACTUALQTY>2 pcs</ACTUALQTY>
            <RATE>1500/pcs</RATE>
          </ALLINVENTORYENTRIES.LIST>
        </VOUCHER>
      </ENVELOPE>
    `;
    const xmlRes = await app.inject({
      method: "POST",
      url: "/api/connectors/billing/import-file",
      headers: { cookie: ownerCookie },
      payload: { software: "tally", filename: `tally-${suffix}.xml`, content: xmlContent }
    });
    assert.equal(xmlRes.statusCode, 200);
    const xmlData = xmlRes.json();
    assert.equal(xmlData.detected_format, "tally_xml");
    assert.equal(xmlData.summary.synced, 1);

    prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(Number(prodDoc?.stock_available), 15, "Stock should drop 17 -> 15 after Tally XML bill");

    // 5. External Cloud POS Webhook Auth + Zoho JSON payload + Deduplication
    const badWebhook = await app.inject({
      method: "POST",
      url: "/api/connectors/billing/webhook/cli_aarav_textiles",
      headers: { "x-bizora-connector-secret": "wrong_secret" },
      payload: { invoice: { invoice_number: "BAD-1", line_items: [{ sku: testSku, quantity: 1 }] } }
    });
    assert.equal(badWebhook.statusCode, 403, "Wrong webhook secret must be rejected with 403");

    const billZoho = `ZHO-POS-${suffix}`;
    createdBillNumbers.push(billZoho);
    const okWebhook = await app.inject({
      method: "POST",
      url: "/api/connectors/billing/webhook/cli_aarav_textiles",
      headers: {
        "x-bizora-connector-secret": webhookSecret,
        "x-bizora-software": "zoho_pos"
      },
      payload: {
        invoice: {
          invoice_number: billZoho,
          customer_name: "Zoho Walk-in",
          payment_type: "Card",
          line_items: [{ sku: testSku, quantity: 1, rate: 1500 }]
        }
      }
    });
    assert.equal(okWebhook.statusCode, 200, `Webhook push failed: ${okWebhook.body}`);
    assert.equal(okWebhook.json().summary.synced, 1);

    // Replay exact same webhook -> duplicate ignored
    const replayWebhook = await app.inject({
      method: "POST",
      url: "/api/connectors/billing/webhook/cli_aarav_textiles",
      headers: {
        "x-bizora-connector-secret": webhookSecret,
        "x-bizora-software": "zoho_pos"
      },
      payload: {
        invoice: {
          invoice_number: billZoho,
          line_items: [{ sku: testSku, quantity: 1, rate: 1500 }]
        }
      }
    });
    assert.equal(replayWebhook.statusCode, 200);
    assert.equal(replayWebhook.json().summary.duplicate_ignored, 1);

    prodDoc = await db.collection(COLLECTIONS.products).findOne({ client_id: "cli_aarav_textiles", sku: testSku });
    assert.equal(Number(prodDoc?.stock_available), 14, "Stock should be 14 after Zoho webhook + replay");

    // 6. Founder sees all clients & sync history in Internal Connector endpoint
    const founderConn = await app.inject({
      method: "GET",
      url: "/api/connectors/billing?client_id=cli_aarav_textiles",
      headers: { cookie: founderCookie }
    });
    assert.equal(founderConn.statusCode, 200);
    const founderData = founderConn.json();
    assert.ok(founderData.all_clients.length >= 2);
    assert.ok(founderData.sync_history.length >= 3);

    console.log("ALL STAGE 5 TESTS PASSED:", {
      briefBillingSoftware: briefData.contextVersion.structured_profile.billing_software,
      csvSynced: import1Data.summary.synced,
      csvDuplicatesIgnored: import2Data.summary.duplicate_ignored,
      xmlDetectedFormat: xmlData.detected_format,
      webhookSynced: okWebhook.json().summary.synced,
      webhookDuplicateIgnored: replayWebhook.json().summary.duplicate_ignored,
      finalStockVerified: prodDoc?.stock_available
    });
  } finally {
    // Clean up temporary test artifacts so live client inventory remains tidy
    const liveDb = getDb();
    if (liveDb) {
      await liveDb.collection(COLLECTIONS.orders).deleteMany({
        client_id: "cli_aarav_textiles",
        bill_number: { $in: createdBillNumbers }
      });
      await liveDb.collection(COLLECTIONS.stockMovements).deleteMany({
        client_id: "cli_aarav_textiles",
        sku: testSku
      });
      await liveDb.collection(COLLECTIONS.products).deleteMany({
        client_id: "cli_aarav_textiles",
        sku: testSku
      });
      await liveDb.collection(COLLECTIONS.events).deleteMany({
        client_id: "cli_aarav_textiles",
        event_type: "connector.billing_sync",
        $or: [
          { filename: `tally-sales-${suffix}.csv` },
          { filename: `tally-${suffix}.xml` },
          { "bill_numbers.bill_number": { $in: createdBillNumbers } }
        ]
      });
    }
    await app.close();
  }
}

run().catch((err) => {
  console.error("STAGE 5 TEST FAILED:", err);
  process.exit(1);
});
