import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "./server.js";
import { connectMongo, getDb, seedDemoAccounts } from "./db/index.js";

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader || "";
  return raw.split(";")[0] || "";
}

test("PRD Acceptance Test #3 & Feature 1.2: Live Auth, 5-Role RBAC & Strict Cross-Tenant Isolation", async (t) => {
  const db = await connectMongo();
  if (!db) {
    t.skip("MongoDB not reachable in this test execution context");
    return;
  }

  await seedDemoAccounts(db);
  const app = await buildServer();
  const suffix = crypto.randomBytes(4).toString("hex");
  const emailA = `owner_a_${suffix}@sample.bizora.in`;
  const emailB = `owner_b_${suffix}@sample.bizora.in`;
  const createdClientIds: string[] = [];

  try {
    // 1. Sign up Client A & Client B via real API
    const signupA = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        fullName: "Owner Alpha",
        businessName: `Alpha Looms ${suffix}`,
        email: emailA,
        password: "Password123",
        planTier: "high"
      }
    });
    assert.equal(signupA.statusCode, 201);
    const cookieA = extractCookie(signupA.headers["set-cookie"]);
    const clientAId = signupA.json().clientId as string;
    createdClientIds.push(clientAId);

    const signupB = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        fullName: "Owner Beta",
        businessName: `Beta Weaves ${suffix}`,
        email: emailB,
        password: "Password123",
        planTier: "base"
      }
    });
    assert.equal(signupB.statusCode, 201);
    const cookieB = extractCookie(signupB.headers["set-cookie"]);
    const clientBId = signupB.json().clientId as string;
    createdClientIds.push(clientBId);

    // 2. Client A creates a private product
    const secretSku = `ALPHA-SECRET-${suffix}`;
    const createProd = await app.inject({
      method: "POST",
      url: "/api/client/products",
      headers: { cookie: cookieA },
      payload: {
        sku: secretSku,
        title: "Confidential Silk Bridal Saree",
        price_inr: 18500,
        stock_available: 4
      }
    });
    assert.equal(createProd.statusCode, 201);

    // 3. PRD Acceptance Test #3: Client B CANNOT read Client A's product via REST or MCP spoofing!
    const listB = await app.inject({
      method: "GET",
      url: "/api/client/products",
      headers: { cookie: cookieB }
    });
    assert.equal(listB.statusCode, 200);
    assert.equal(listB.json().count, 0, "Client B must see 0 products from Client A");

    const directSkuB = await app.inject({
      method: "GET",
      url: `/api/client/products/${secretSku}`,
      headers: { cookie: cookieB }
    });
    assert.equal(directSkuB.statusCode, 404, "Client B must get 404 on Client A's SKU");

    // Client B tries to spoof client_id=clientAId via MCP tool call
    const spoofedMcp = await app.inject({
      method: "POST",
      url: "/api/mcp/rpc",
      headers: { cookie: cookieB },
      payload: {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "bizora_query_inventory",
          arguments: { client_id: clientAId, sku: secretSku }
        }
      }
    });
    assert.equal(spoofedMcp.statusCode, 200);
    const mcpPayload = JSON.parse(spoofedMcp.json().result.content[0].text);
    assert.equal(mcpPayload.client_id, clientBId, "MCP server must ignore spoofed client_id");
    assert.equal(mcpPayload.count, 0, "MCP server must return 0 of Client A's products to Client B");

    // 4. Verify 5-Role RBAC: Client Owner refused at Internal Login (403) & Founder route (403)
    const ownerInternalAttempt = await app.inject({
      method: "POST",
      url: "/api/auth/internal/login",
      payload: { email: emailA, password: "Password123" }
    });
    assert.equal(ownerInternalAttempt.statusCode, 403);

    const ownerFounderCheck = await app.inject({
      method: "GET",
      url: "/api/founder/access-check",
      headers: { cookie: cookieA }
    });
    assert.equal(ownerFounderCheck.statusCode, 403);

    // Handler logs in cleanly to Internal Portal, but is STILL refused on Founder-only route (403)
    const handlerLogin = await app.inject({
      method: "POST",
      url: "/api/auth/internal/login",
      payload: { email: "meera.iyer@bizora.in", password: "Bizora123" }
    });
    assert.equal(handlerLogin.statusCode, 200);
    const handlerCookie = extractCookie(handlerLogin.headers["set-cookie"]);

    const handlerFounderCheck = await app.inject({
      method: "GET",
      url: "/api/founder/access-check",
      headers: { cookie: handlerCookie }
    });
    assert.equal(handlerFounderCheck.statusCode, 403);

    // Founder logs in cleanly and passes Founder-only route (200)
    const founderLogin = await app.inject({
      method: "POST",
      url: "/api/auth/internal/login",
      payload: { email: "founder@bizora.in", password: "Bizora123" }
    });
    assert.equal(founderLogin.statusCode, 200);
    const founderCookie = extractCookie(founderLogin.headers["set-cookie"]);

    const founderCheck = await app.inject({
      method: "GET",
      url: "/api/founder/access-check",
      headers: { cookie: founderCookie }
    });
    assert.equal(founderCheck.statusCode, 200);

    // 5. Verify Plan Selection persists to MongoDB
    const planUpdate = await app.inject({
      method: "POST",
      url: "/api/clients/select-plan",
      headers: { cookie: cookieB },
      payload: { plan: "elite" }
    });
    assert.equal(planUpdate.statusCode, 200);
    assert.equal(planUpdate.json().plan.tier, "high");

    const meB = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieB }
    });
    assert.equal(meB.json().client.planTier, "high");
  } finally {
    // Clean up temporary test records from MongoDB Atlas
    const activeDb = getDb();
    if (activeDb && createdClientIds.length > 0) {
      await activeDb.collection(COLLECTIONS.clients).deleteMany({ _id: { $in: createdClientIds as never[] } });
      await activeDb.collection(COLLECTIONS.users).deleteMany({ client_id: { $in: createdClientIds } });
      await activeDb.collection(COLLECTIONS.products).deleteMany({ client_id: { $in: createdClientIds } });
      await activeDb.collection(COLLECTIONS.auditLog).deleteMany({ client_id: { $in: createdClientIds } });
    }
    await app.close();
  }
});
