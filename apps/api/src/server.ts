import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { ALL_COLLECTION_NAMES, PLAN_LIST, PLANS_CONFIG } from "@bizora/shared";
import { config, REPO_ROOT } from "./config.js";
import { connectMongo, getDb, getMongoHealth, closeMongo, seedDemoAccounts } from "./db/index.js";
import { initializeDatabase } from "./db/init-indexes.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerClientRoutes } from "./routes/clients.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerGovernanceRoutes } from "./routes/governance.js";
import { registerBriefRoutes } from "./routes/briefs.js";
import { registerBillingRoutes } from "./routes/billing.js";
import { registerSampleDataRoutes } from "./routes/sample-data.js";
import { registerApprovalRoutes } from "./routes/approvals.js";
import { registerWhatsAppRoutes } from "./routes/whatsapp.js";
import { registerEmailRoutes } from "./routes/email.js";
import { registerSocialChainRoutes } from "./routes/social-chain.js";
import { registerWebsiteChainRoutes } from "./routes/website-chain.js";
import { registerStorefrontRoutes } from "./routes/storefront.js";
import { registerConnectorRoutes } from "./routes/connectors.js";
import { registerBrandRoutes } from "./routes/brand.js";
import { processDailySocialTimers } from "./services/approval-engine.js";

export async function buildServer(options?: { serverless?: boolean }): Promise<FastifyInstance> {
  const isServerless = Boolean(options?.serverless || process.env.VERCEL === "1");
  const app = Fastify({ logger: config.nodeEnv !== "test" && !isServerless });

  // Serve our prototype HTML screens & shared assets locally (Vercel CDN serves public/ in serverless mode)
  if (!isServerless) {
    await app.register(fastifyStatic, {
      root: REPO_ROOT,
      prefix: "/",
      index: ["index.html"],
      wildcard: false,
      allowedPath: (pathName) => {
        // Never serve server source files, .env, or node_modules as static files
        const blocked = [
          "/.env",
          "/apps",
          "/packages",
          "/node_modules",
          "/package.json",
          "/package-lock.json",
          "/.git",
          "/api",
          "/scripts"
        ];
        return !blocked.some((b) => pathName === b || pathName.startsWith(`${b}/`));
      }
    });

    // Clean URL routing for Screen #19 Public End-Customer Storefront (/store/:slug)
    app.get("/store/:slug", async (_req, reply) => {
      return reply.sendFile("storefront/Storefront.html");
    });
  }

  // Feature 1.1: Live health & database connectivity check
  app.get("/api/health", async () => {
    const mongo = getMongoHealth();
    const db = getDb();
    let existingCollections: string[] = [];

    if (db) {
      const cols = await db.listCollections().toArray();
      existingCollections = cols.map((c) => c.name).sort();
    }

    return {
      ok: true,
      service: "bizora-api",
      stage: "Stage 1 — Feature 1.1 (Foundation & MongoDB Atlas)",
      timestamp: new Date().toISOString(),
      database: {
        ...mongo,
        expectedCollectionsCount: ALL_COLLECTION_NAMES.length,
        initializedCollectionsCount: existingCollections.filter((c) =>
          (ALL_COLLECTION_NAMES as readonly string[]).includes(c)
        ).length
      },
      integrations: {
        mongodb: config.status.mongodbConfigured ? "configured" : "pending_env",
        jwt: config.status.jwtConfigured ? "configured" : "pending_env",
        gemini: config.status.geminiConfigured ? "configured" : "pending_env",
        email: config.status.emailConfigured ? "configured" : "pending_env",
        cloudflareWorkersAi: config.status.cloudflareConfigured ? "configured" : "pending_env"
      }
    };
  });

  // Feature 1.1: Single-source-of-truth PRD Section 6 plans API
  app.get("/api/public/plans", async () => {
    return {
      meta: {
        demoOnly: true,
        notice: "Prices are shown for demonstration only; nothing is charged."
      },
      plans: PLAN_LIST,
      byTier: PLANS_CONFIG
    };
  });

  // Feature 1.1: Inspect all 23 PRD collections & index counts (verify Atlas setup)
  app.get("/api/db/collections", async (_req, reply) => {
    const db = getDb();
    if (!db) {
      return reply.status(503).send({
        ok: false,
        error: "MongoDB Atlas is not connected yet",
        setupSteps: [
          "1. Copy .env.example to .env",
          "2. Paste your MongoDB Atlas M0 connection string into MONGODB_URI",
          "3. Run `npm run db:init` and restart the server"
        ],
        expectedCollections: ALL_COLLECTION_NAMES
      });
    }

    const details = await Promise.all(
      ALL_COLLECTION_NAMES.map(async (name) => {
        const col = db.collection(name);
        const [docCount, indexes] = await Promise.all([
          col.estimatedDocumentCount(),
          col.indexes().catch(() => [])
        ]);
        return { name, documents: docCount, indexes: indexes.length };
      })
    );

    return {
      ok: true,
      dbName: db.databaseName,
      totalCollections: details.length,
      collections: details
    };
  });

  // Feature 1.1: Trigger idempotent collection/index initialization via API if connected
  app.post("/api/db/init", async (_req, reply) => {
    const db = getDb();
    if (!db) {
      return reply.status(503).send({
        ok: false,
        error: "MongoDB Atlas is not connected. Add MONGODB_URI to .env first."
      });
    }
    const summary = await initializeDatabase(db);
    return { ok: true, summary };
  });

  // Register modular API Layer routes (Auth/RBAC, Client/Tenant, MCP Bridge, Governance/AI, Briefs/RAG, Billing/Inventory)
  await registerAuthRoutes(app);
  await registerClientRoutes(app);
  await registerMcpRoutes(app);
  await registerGovernanceRoutes(app);
  await registerBriefRoutes(app);
  await registerBillingRoutes(app);
  await registerSampleDataRoutes(app);
  await registerApprovalRoutes(app);
  await registerWhatsAppRoutes(app);
  await registerEmailRoutes(app);
  await registerSocialChainRoutes(app);
  await registerWebsiteChainRoutes(app);
  await registerStorefrontRoutes(app);
  await registerConnectorRoutes(app);
  await registerBrandRoutes(app);

  // PRD §7: Background 5-minute timer poll for Daily Social 3h/4h/30m approval timeouts (local daemon mode)
  let timerHandle: NodeJS.Timeout | null = null;
  if (!isServerless) {
    timerHandle = setInterval(() => {
      const db = getDb();
      if (db) {
        processDailySocialTimers(db).catch(() => {});
      }
    }, 5 * 60 * 1000);
    timerHandle.unref();
  }

  app.addHook("onClose", async () => {
    if (timerHandle) clearInterval(timerHandle);
    if (!isServerless) await closeMongo();
  });

  return app;
}

const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  (async () => {
    const db = await connectMongo();
    if (db) {
      const summary = await initializeDatabase(db);
      const seeded = await seedDemoAccounts(db);
      console.log(
        `[bizora-api] Connected to MongoDB "${summary.dbName}" — ${summary.collectionsEnsured} collections, ${summary.indexesCreated} indexes, seeded ${seeded.clientsSeeded} clients / ${seeded.usersSeeded} users.`
      );
    } else {
      console.warn(
        `[bizora-api] Running without MongoDB yet (${getMongoHealth().error}). Add MONGODB_URI to .env to connect Atlas.`
      );
    }

    const app = await buildServer();
    await app.listen({ port: config.port, host: config.host });
    console.log(`[bizora-api] Server live at http://${config.host}:${config.port}`);
  })().catch((err) => {
    console.error("[bizora-api] Startup failed:", err);
    process.exit(1);
  });
}
