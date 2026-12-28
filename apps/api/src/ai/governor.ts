import type { Db } from "mongodb";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier } from "@bizora/shared";
import {
  invokeModelRouter,
  RateLimitQueuedError,
  type RouteKey,
  type RouterCallResult
} from "./model-router.js";
import { createNotification } from "../services/notifications.js";

export interface GovernedCallInput {
  clientId: string;
  agentName: string;
  subAgent?: string;
  jobId?: string;
  routeKey: RouteKey;
  prompt: string;
  systemPrompt?: string;
  dbDocsRead?: number;
  imagesRequested?: number;
  /** Optional synthetic cost override for automated budget-alert testing */
  overrideShadowTextCostInr?: number;
  /** Factual live-database summary returned cleanly in zero-key prototype mode */
  groundedFallbackText?: string;
  /** Keep deterministic orchestration steps fast without burning external free-tier RPM */
  skipExternalLlm?: boolean;
}

export interface GovernedCallOutput {
  result: RouterCallResult;
  usageId: unknown;
  actualCostInr: number;
  shadowTextCostInr: number;
  shadowProdCostInr: number;
  budgetAlertTriggered: string | null;
}

export function computeShadowCosts(result: RouterCallResult): {
  actualCostInr: number;
  shadowTextCostInr: number;
  shadowProdCostInr: number;
} {
  const prodRates = result.route.production.unit_cost_inr || {};
  const protoRates = result.route.prototype.unit_cost_inr || {};

  const shadowTextCostInr =
    (result.inputTokens / 1_000_000) * (prodRates.input_per_1m || 0) +
    (result.outputTokens / 1_000_000) * (prodRates.output_per_1m || 0);

  const shadowImageCostInr = result.imagesGenerated * (prodRates.per_image || 0);
  const shadowProdCostInr = shadowTextCostInr + shadowImageCostInr;

  const actualCostInr =
    result.envExecuted === "prototype"
      ? (result.inputTokens / 1_000_000) * (protoRates.input_per_1m || 0) +
        (result.outputTokens / 1_000_000) * (protoRates.output_per_1m || 0)
      : shadowProdCostInr;

  return {
    actualCostInr: Number(actualCostInr.toFixed(6)),
    shadowTextCostInr: Number(shadowTextCostInr.toFixed(6)),
    shadowProdCostInr: Number(shadowProdCostInr.toFixed(6))
  };
}

/**
 * Checks rolling monthly shadow text spend against PRD Section 12 caps
 * (Base ₹900, Mid ₹1,800, High ₹4,200) and alerts Founder at 75% / 90% / 100%.
 */
async function evaluateFounderBudgetAlerts(db: Db, clientId: string): Promise<string | null> {
  const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
  const tier = ((clientDoc?.plan_tier as PlanTier) || "mid");
  const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.mid;
  const capInr = plan.textBudgetCapInr;
  const clientName = String(clientDoc?.display_name || clientId);

  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

  const agg = await db
    .collection(COLLECTIONS.usageLedger)
    .aggregate<{ totalShadowText: number }>([
      { $match: { client_id: clientId, created_at: { $gte: monthStart } } },
      { $group: { _id: null, totalShadowText: { $sum: "$shadow_text_cost_inr" } } }
    ])
    .toArray();

  const totalShadowText = agg[0]?.totalShadowText || 0;
  const pct = (totalShadowText / capInr) * 100;

  let threshold: { label: string; pctMark: number; severity: "warn" | "critical" } | null = null;
  if (pct >= 100) threshold = { label: "100% Cap Reached", pctMark: 100, severity: "critical" };
  else if (pct >= 90) threshold = { label: "90% Critical Threshold", pctMark: 90, severity: "critical" };
  else if (pct >= 75) threshold = { label: "75% Warning Threshold", pctMark: 75, severity: "warn" };

  if (!threshold) return null;

  const dedupeKey = `budget_alert:${clientId}:${monthKey}:${threshold.pctMark}`;
  const notif = await createNotification(db, {
    clientId,
    recipientRole: "founder",
    severity: threshold.severity,
    title: `Production Budget Alert (${threshold.label}) — ${clientName}`,
    body: `Projected monthly text spend reached ₹${totalShadowText.toFixed(2)} of ₹${capInr} (${plan.displayName} budget: ${pct.toFixed(1)}%).`,
    dedupeKey
  });

  if (notif.created) {
    await db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: "governance.budget_alert",
      entity_id: String(notif.id),
      payload: { tier, capInr, totalShadowText, pct: Number(pct.toFixed(1)), threshold: threshold.pctMark },
      created_at: now
    });
  }

  return threshold.label;
}

/**
 * Governed AI invocation:
 * 1. Invokes the Unified Model Router
 * 2. Atomically logs EVERY model call (success or error) to `usage_ledger` (PRD Acceptance Test #8)
 * 3. Evaluates Founder shadow-cost budget alerts (₹900 / ₹1,800 / ₹4,200)
 */
export async function governedInvoke(db: Db, input: GovernedCallInput): Promise<GovernedCallOutput> {
  try {
    const result = await invokeModelRouter(db, {
      routeKey: input.routeKey,
      prompt: input.prompt,
      systemPrompt: input.systemPrompt,
      imagesRequested: input.imagesRequested,
      groundedFallbackText: input.groundedFallbackText,
      skipExternalLlm: input.skipExternalLlm
    });

    const computed = computeShadowCosts(result);
    const shadowTextCostInr =
      typeof input.overrideShadowTextCostInr === "number"
        ? input.overrideShadowTextCostInr
        : computed.shadowTextCostInr;
    const shadowProdCostInr =
      typeof input.overrideShadowTextCostInr === "number"
        ? input.overrideShadowTextCostInr
        : computed.shadowProdCostInr;

    const ledgerEntry = {
      client_id: input.clientId,
      job_id: input.jobId ?? null,
      agent_name: input.agentName,
      sub_agent: input.subAgent ?? null,
      route_key: input.routeKey,
      env_executed: result.envExecuted,
      execution_mode: result.executionMode,
      prototype_model: result.prototypeModel,
      shadow_prod_model: result.shadowProdModel,
      metrics: {
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        images_generated: result.imagesGenerated,
        db_docs_read: input.dbDocsRead ?? 0,
        requests: 1,
        latency_ms: result.latencyMs
      },
      actual_cost_inr: computed.actualCostInr,
      shadow_text_cost_inr: shadowTextCostInr,
      shadow_prod_cost_inr: shadowProdCostInr,
      status: "success",
      created_at: new Date()
    };

    const inserted = await db.collection(COLLECTIONS.usageLedger).insertOne(ledgerEntry);
    const budgetAlertTriggered = await evaluateFounderBudgetAlerts(db, input.clientId);

    return {
      result,
      usageId: inserted.insertedId,
      actualCostInr: computed.actualCostInr,
      shadowTextCostInr,
      shadowProdCostInr,
      budgetAlertTriggered
    };
  } catch (err) {
    const isRateLimited = err instanceof RateLimitQueuedError;
    await db.collection(COLLECTIONS.usageLedger).insertOne({
      client_id: input.clientId,
      job_id: input.jobId ?? null,
      agent_name: input.agentName,
      sub_agent: input.subAgent ?? null,
      route_key: input.routeKey,
      env_executed: "prototype",
      status: isRateLimited ? "rate_limited_queued" : "error",
      error_message: err instanceof Error ? err.message : String(err),
      metrics: { input_tokens: 0, output_tokens: 0, images_generated: 0, db_docs_read: input.dbDocsRead ?? 0, requests: 1, latency_ms: 0 },
      actual_cost_inr: 0,
      shadow_text_cost_inr: 0,
      shadow_prod_cost_inr: 0,
      created_at: new Date()
    });
    throw err;
  }
}

/**
 * PRD Section 12 Retry & Handler Escalation Engine:
 * Runs up to 2 retries on failure; after the 2nd retry fails, escalates to Handler with notification + event.
 */
export async function executeWithRetryAndEscalation<T>(
  db: Db,
  meta: { clientId: string; agentName: string; jobId: string; taskLabel: string },
  fn: (attemptNumber: number) => Promise<T>,
  maxRetries = 2
): Promise<{ ok: true; value: T; attempts: number } | { ok: false; escalated: true; attempts: number; error: string }> {
  let lastError = "Unknown error";

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const value = await fn(attempt);
      return { ok: true, value, attempts: attempt };
    } catch (err) {
      if (err instanceof RateLimitQueuedError) {
        // Free-tier rate limits queue instead of burning logic retries
        throw err;
      }
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  // Exceeded 2 retries -> escalate cleanly to Handler
  await createNotification(db, {
    clientId: meta.clientId,
    recipientRole: "handler",
    severity: "critical",
    title: `Escalated to Handler after ${maxRetries} retries — ${meta.agentName}`,
    body: `Task "${meta.taskLabel}" (Job ${meta.jobId}) failed after ${maxRetries} retries. Last error: ${lastError}`
  });

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: meta.clientId,
    event_type: "job.escalated_to_handler",
    entity_id: meta.jobId,
    payload: { agent_name: meta.agentName, attempts: maxRetries + 1, last_error: lastError },
    created_at: new Date()
  });

  return { ok: false, escalated: true, attempts: maxRetries + 1, error: lastError };
}
