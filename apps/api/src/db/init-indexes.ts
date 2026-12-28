import { fileURLToPath } from "node:url";
import type { Db } from "mongodb";
import { ALL_COLLECTION_NAMES, COLLECTIONS } from "@bizora/shared";
import { connectMongo, closeMongo } from "./mongo.js";

export interface InitSummary {
  dbName: string;
  collectionsEnsured: number;
  indexesCreated: number;
  modelRoutesSeeded: number;
}

const DEFAULT_MODEL_ROUTES = [
  {
    route_key: "fast_check",
    active_env: "prototype",
    description: "Routing, checks, short text, photo reading",
    prototype: {
      provider: "google_ai_studio",
      model_id: "gemini-2.5-flash-lite",
      rate_limit: { rpm: 15, rpd: 1500 },
      unit_cost_inr: { input_per_1m: 0, output_per_1m: 0 }
    },
    production: {
      provider: "aws_bedrock",
      model_id: "amazon.nova-lite-v1:0",
      unit_cost_inr: { input_per_1m: 5.1, output_per_1m: 20.4 }
    }
  },
  {
    route_key: "reasoning",
    active_env: "prototype",
    description: "Writing, planning, feedback, page code",
    prototype: {
      provider: "google_ai_studio",
      model_id: "gemini-3.8-flash",
      rate_limit: { rpm: 15, rpd: 1500 },
      unit_cost_inr: { input_per_1m: 0, output_per_1m: 0 }
    },
    production: {
      provider: "aws_bedrock",
      model_id: "anthropic.claude-sonnet-4",
      unit_cost_inr: { input_per_1m: 255.0, output_per_1m: 1275.0 }
    }
  },
  {
    route_key: "founder_reasoning",
    active_env: "prototype",
    description: "Founder Orchestrator read-only reporting and confirmed task dispatch",
    prototype: {
      provider: "google_ai_studio",
      model_id: "gemini-3.8-flash",
      rate_limit: { rpm: 15, rpd: 1500 },
      unit_cost_inr: { input_per_1m: 0, output_per_1m: 0 }
    },
    production: {
      provider: "aws_bedrock",
      model_id: "anthropic.claude-sonnet-4",
      unit_cost_inr: { input_per_1m: 255.0, output_per_1m: 1275.0 }
    }
  },
  {
    route_key: "image_gen",
    active_env: "prototype",
    description: "Image generation (non-product creatives & logos only; keep original product photos)",
    prototype: {
      provider: "cloudflare_workers_ai",
      model_id: "@cf/black-forest-labs/flux-1-schnell",
      rate_limit: { neurons_per_day: 10000 },
      unit_cost_inr: { per_image: 0 }
    },
    production: {
      provider: "stability_or_gemini",
      model_id: "gemini-image-production",
      unit_cost_inr: { per_image: 3.4 }
    }
  },
  {
    route_key: "embeddings",
    active_env: "prototype",
    description: "Scoped RAG text embeddings (re-embed required when model changes)",
    active_embedding_version: "v1_gemini_768",
    prototype: {
      provider: "google_ai_studio",
      model_id: "gemini-embedding-001",
      dimensions: 768,
      unit_cost_inr: { input_per_1m: 0 }
    },
    production: {
      provider: "aws_bedrock",
      model_id: "amazon.titan-embed-text-v2:0",
      dimensions: 1024,
      unit_cost_inr: { input_per_1m: 1.7 }
    }
  },
  {
    route_key: "logo_vectorize",
    active_env: "prototype",
    description: "Raster logo to SVG vector tracing",
    prototype: {
      provider: "local_vtracer",
      model_id: "vtracer-cli",
      unit_cost_inr: { per_image: 0 }
    },
    production: {
      provider: "recraft",
      model_id: "recraft-v3-vector",
      unit_cost_inr: { per_image: 6.8 }
    }
  }
];

export async function initializeDatabase(db: Db): Promise<InitSummary> {
  // 1. Ensure all 23 exact PRD collections exist
  const existing = new Set((await db.listCollections().toArray()).map((c) => c.name));
  for (const name of ALL_COLLECTION_NAMES) {
    if (!existing.has(name)) {
      await db.createCollection(name);
    }
  }

  let indexesCreated = 0;
  const addIdx = async (
    col: string,
    spec: Record<string, 1 | -1>,
    options: Record<string, unknown> = {}
  ) => {
    await db.collection(col).createIndex(spec, options);
    indexesCreated += 1;
  };

  // 2. Tenant & Access indexes
  await addIdx(COLLECTIONS.clients, { slug: 1 }, { unique: true, sparse: true });
  await addIdx(COLLECTIONS.clients, { plan_tier: 1, status: 1 });
  await addIdx(COLLECTIONS.users, { email: 1 }, { unique: true });
  await addIdx(COLLECTIONS.users, { client_id: 1, role: 1 });

  // 3. Onboarding & Knowledge indexes
  await addIdx(COLLECTIONS.briefs, { client_id: 1, created_at: -1 });
  await addIdx(COLLECTIONS.contextVersions, { client_id: 1, is_active: 1 });
  await addIdx(COLLECTIONS.contextVersions, { client_id: 1, version_no: -1 });
  await addIdx(COLLECTIONS.knowledgeChunks, { client_id: 1, scope: 1, embedding_version: 1 });
  await addIdx(COLLECTIONS.brandAssets, { client_id: 1, asset_type: 1, is_primary: 1 });

  // 4. Commerce & Inventory indexes (including bill_number deduplication!)
  await addIdx(COLLECTIONS.products, { client_id: 1, sku: 1 }, { unique: true });
  await addIdx(COLLECTIONS.products, { client_id: 1, stock_available: 1 });
  await addIdx(
    COLLECTIONS.stockMovements,
    { client_id: 1, bill_number: 1, sku: 1 },
    {
      unique: true,
      partialFilterExpression: { bill_number: { $type: "string" } }
    }
  );
  await addIdx(
    COLLECTIONS.stockMovements,
    { client_id: 1, idempotency_key: 1 },
    {
      unique: true,
      partialFilterExpression: { idempotency_key: { $type: "string" } }
    }
  );
  await addIdx(COLLECTIONS.orders, { client_id: 1, order_no: 1 }, { unique: true });
  await addIdx(
    COLLECTIONS.orders,
    { client_id: 1, bill_number: 1 },
    {
      unique: true,
      partialFilterExpression: { bill_number: { $type: "string" } }
    }
  );
  await addIdx(COLLECTIONS.orders, { client_id: 1, created_at: -1 });
  await addIdx(COLLECTIONS.returns, { client_id: 1, order_id: 1 });
  await addIdx(COLLECTIONS.returns, { client_id: 1, verification_status: 1 });

  // 5. Agents, Approvals & Retention TTL indexes (PRD Section 12)
  await addIdx(COLLECTIONS.jobs, { status: 1, next_run_at: 1, priority_weight: -1, created_at: 1 });
  await addIdx(COLLECTIONS.jobs, { client_id: 1, created_at: -1 });
  await addIdx(COLLECTIONS.drafts, { client_id: 1, deliverable_type: 1, status: 1 });
  // Drafts kept 90 days via expires_at; posted content sets expires_at = null so it is preserved
  await addIdx(COLLECTIONS.drafts, { expires_at: 1 }, { expireAfterSeconds: 0 });
  await addIdx(COLLECTIONS.approvals, { final_outcome: 1, sent_at: 1 });
  await addIdx(COLLECTIONS.approvals, { client_id: 1, rule_type: 1, final_outcome: 1 });
  await addIdx(COLLECTIONS.agentMessages, { client_id: 1, session_id: 1, created_at: 1 });
  // Posted execution logs purged within 7 days via expires_at
  await addIdx(COLLECTIONS.agentMessages, { expires_at: 1 }, { expireAfterSeconds: 0 });
  await addIdx(COLLECTIONS.events, { client_id: 1, event_type: 1, created_at: -1 });
  await addIdx(COLLECTIONS.events, { expires_at: 1 }, { expireAfterSeconds: 0 });
  await addIdx(COLLECTIONS.notifications, { recipient_user_id: 1, read_at: 1, created_at: -1 });

  // 6. Marketing, SEO & Learning indexes
  await addIdx(COLLECTIONS.feedback, { client_id: 1, deleted_at: 1 });
  await addIdx(COLLECTIONS.keywords, { client_id: 1, term: 1 });
  await addIdx(COLLECTIONS.trends, { client_id: 1, valid_until: -1 });
  await addIdx(COLLECTIONS.platformPlaybooks, { platform: 1 }, { unique: true });

  // 7. Governance & Audit indexes
  await addIdx(COLLECTIONS.usageLedger, { client_id: 1, created_at: -1 });
  await addIdx(COLLECTIONS.usageLedger, { agent_name: 1, created_at: -1 });
  await addIdx(COLLECTIONS.modelRoutes, { route_key: 1 }, { unique: true });
  await addIdx(COLLECTIONS.auditLog, { client_id: 1, created_at: -1 });
  await addIdx(COLLECTIONS.auditLog, { actor_user_id: 1, created_at: -1 });

  // 8. Seed default Model Router routes (upsert so custom edits are preserved)
  let modelRoutesSeeded = 0;
  const routesCol = db.collection(COLLECTIONS.modelRoutes);
  for (const route of DEFAULT_MODEL_ROUTES) {
    const res = await routesCol.updateOne(
      { route_key: route.route_key },
      { $setOnInsert: { ...route, created_at: new Date(), updated_at: new Date() } },
      { upsert: true }
    );
    if (res.upsertedCount > 0) modelRoutesSeeded += 1;
  }

  return {
    dbName: db.databaseName,
    collectionsEnsured: ALL_COLLECTION_NAMES.length,
    indexesCreated,
    modelRoutesSeeded
  };
}

// Allow running directly via `npm run db:init`
const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  (async () => {
    const db = await connectMongo();
    if (!db) {
      console.error("Failed to connect to MongoDB. Check MONGODB_URI in .env.");
      process.exit(1);
    }
    const summary = await initializeDatabase(db);
    console.log("MongoDB initialized successfully:", JSON.stringify(summary, null, 2));
    await closeMongo();
  })().catch(async (err) => {
    console.error("db:init failed:", err);
    await closeMongo();
    process.exit(1);
  });
}
