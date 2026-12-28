import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function main() {
  // 1. Verify static frontend output in public/
  const requiredStatic = [
    "public/index.html",
    "public/landing-page/PublicLandingPage.html",
    "public/client-portal/BriefIntake.html",
    "public/staff-portal/OfflineBillingPWA.html",
    "public/internal-portal/InternalApprovals.html",
    "public/internal-portal/InternalSettings.html"
  ];

  for (const rel of requiredStatic) {
    const full = path.join(rootDir, rel);
    assert.ok(fs.existsSync(full), `Missing Vercel static file: ${rel}`);
  }

  // 2. Verify Vercel serverless handler exports a default function
  process.env.VERCEL = "1";
  process.env.NODE_ENV = "test";
  const mod = await import("../api/index.mjs");
  assert.equal(typeof mod.default, "function", "api/index.mjs must export default handler function");

  // 3. Verify serverless Fastify app boots and responds cleanly
  const { buildServer } = await import("../apps/api/dist/server.js");
  const app = await buildServer({ serverless: true });
  try {
    const healthRes = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(healthRes.statusCode, 200, "Expected /api/health to return 200");
    assert.equal(healthRes.json().ok, true);

    const plansRes = await app.inject({ method: "GET", url: "/api/public/plans" });
    assert.equal(plansRes.statusCode, 200, "Expected /api/public/plans to return 200");
    assert.equal(plansRes.json().plans.length, 3, "Expected 3 PRD plans");

    console.log("[smoke-vercel] PASSED:", {
      staticFilesChecked: requiredStatic.length,
      handlerExport: typeof mod.default,
      healthStatus: healthRes.statusCode,
      plansCount: plansRes.json().plans.length
    });
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error("[smoke-vercel] FAILED:", err);
  process.exit(1);
});
