/**
 * Exact 23 MongoDB collections defined in PRD Section 11.
 */
export const COLLECTIONS = {
  // Tenant & Access
  clients: "clients",
  users: "users",
  // Onboarding & Knowledge
  briefs: "briefs",
  contextVersions: "context_versions",
  knowledgeChunks: "knowledge_chunks",
  brandAssets: "brand_assets",
  // Commerce & Inventory
  products: "products",
  stockMovements: "stock_movements",
  orders: "orders",
  returns: "returns",
  // Agents & Approvals
  jobs: "jobs",
  drafts: "drafts",
  approvals: "approvals",
  agentMessages: "agent_messages",
  events: "events",
  notifications: "notifications",
  // Marketing, SEO & Learning
  feedback: "feedback",
  keywords: "keywords",
  trends: "trends",
  platformPlaybooks: "platform_playbooks",
  // Governance & Audit
  usageLedger: "usage_ledger",
  modelRoutes: "model_routes",
  auditLog: "audit_log"
} as const;

export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS];

export const ALL_COLLECTION_NAMES: readonly CollectionName[] = Object.values(COLLECTIONS);

/**
 * Collections that are strictly scoped by server-injected `client_id`.
 * (Global exceptions: `model_routes`, `platform_playbooks`, plus `users` for Founder/Handler
 * and `knowledge_chunks`/`feedback` when explicitly marked `scope: "global"` by a Handler.)
 */
export const GLOBAL_ONLY_COLLECTIONS: ReadonlySet<CollectionName> = new Set([
  COLLECTIONS.modelRoutes,
  COLLECTIONS.platformPlaybooks
]);
