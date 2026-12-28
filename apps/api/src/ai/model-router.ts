import type { Db } from "mongodb";
import { COLLECTIONS } from "@bizora/shared";
import { config } from "../config.js";

export type RouteKey =
  | "fast_check"
  | "reasoning"
  | "founder_reasoning"
  | "image_gen"
  | "embeddings"
  | "logo_vectorize";

export interface ModelRouteDoc {
  route_key: RouteKey;
  active_env: "prototype" | "production";
  description?: string;
  active_embedding_version?: string;
  prototype: {
    provider: string;
    model_id: string;
    rate_limit?: { rpm?: number; rpd?: number; neurons_per_day?: number };
    unit_cost_inr?: { input_per_1m?: number; output_per_1m?: number; per_image?: number };
  };
  production: {
    provider: string;
    model_id: string;
    unit_cost_inr?: { input_per_1m?: number; output_per_1m?: number; per_image?: number };
  };
}

export interface RouterCallRequest {
  routeKey: RouteKey;
  prompt: string;
  systemPrompt?: string;
  imagesRequested?: number;
  /** Factual database answer used when running without an external LLM key */
  groundedFallbackText?: string;
  /** Skip external HTTP LLM call for purely deterministic routing/governance steps */
  skipExternalLlm?: boolean;
}

export interface RouterCallResult {
  text: string;
  providerExecuted: string;
  executionMode: "gemini_live" | "prototype_stub";
  envExecuted: "prototype" | "production";
  prototypeModel: string;
  shadowProdModel: string;
  inputTokens: number;
  outputTokens: number;
  imagesGenerated: number;
  latencyMs: number;
  route: ModelRouteDoc;
}

export class RateLimitQueuedError extends Error {
  public readonly retryAfterSec: number;
  public readonly routeKey: RouteKey;
  constructor(routeKey: RouteKey, retryAfterSec: number, message?: string) {
    super(message || `Rate limit reached for ${routeKey}; retry in ${retryAfterSec}s`);
    this.name = "RateLimitQueuedError";
    this.routeKey = routeKey;
    this.retryAfterSec = retryAfterSec;
  }
}

// In-memory sliding window per route_key to protect free-tier RPM caps
const minuteBuckets = new Map<string, number[]>();

function checkSlidingRpm(routeKey: RouteKey, rpmCap: number | undefined): void {
  if (!rpmCap || rpmCap <= 0) return;
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (minuteBuckets.get(routeKey) || []).filter((t) => t > windowStart);
  if (timestamps.length >= rpmCap) {
    const oldest = timestamps[0] || now;
    const retryAfterSec = Math.max(5, Math.ceil((oldest + 60_000 - now) / 1000));
    throw new RateLimitQueuedError(
      routeKey,
      retryAfterSec,
      `Queued due to free-tier rate limit on "${routeKey}" (${rpmCap} RPM) — retrying in ${retryAfterSec}s`
    );
  }
  timestamps.push(now);
  minuteBuckets.set(routeKey, timestamps);
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.trim().length / 4));
}

// Cache the first working Google AI Studio model ID per requested route model to avoid 404 retries
const resolvedGeminiModelCache = new Map<string, string>();

function geminiModelCandidates(modelId: string): string[] {
  const cached = resolvedGeminiModelCache.get(modelId);
  const isLite = /lite/i.test(modelId);
  const defaults = isLite
    ? ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash", "gemini-3.8-flash"]
    : ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"];
  const list = cached ? [cached, ...defaults] : defaults;
  return Array.from(new Set(list));
}

async function callGeminiLive(
  modelId: string,
  prompt: string,
  systemPrompt?: string
): Promise<{ text: string; inputTokens: number; outputTokens: number; resolvedModel: string }> {
  const candidates = geminiModelCandidates(modelId);
  const payload: Record<string, unknown> = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.6, maxOutputTokens: 1200 }
  };
  if (systemPrompt) {
    payload.systemInstruction = { parts: [{ text: systemPrompt }] };
  }

  let lastError = "No working Gemini model candidate found";
  let sawRateLimit = false;

  for (const apiModel of candidates) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      apiModel
    )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000)
      });
    } catch (err) {
      lastError = `Gemini timeout/network error (${apiModel}): ${err instanceof Error ? err.message : "timeout"}`;
      sawRateLimit = true;
      continue;
    }

    if (res.status === 429 || res.status === 503) {
      lastError = `Gemini free-tier returned HTTP ${res.status} on ${apiModel}`;
      sawRateLimit = true;
      continue; // Failover to next available Gemini model!
    }

    if (res.status === 404) {
      const body = await res.text();
      lastError = `Gemini API HTTP 404 (${apiModel}): ${body.slice(0, 180)}`;
      continue;
    }

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Gemini API HTTP ${res.status} (${apiModel}): ${body.slice(0, 240)}`);
    }

    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };

    const text =
      json.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("")?.trim() ||
      "No response text returned.";

    resolvedGeminiModelCache.set(modelId, apiModel);
    return {
      text,
      inputTokens: json.usageMetadata?.promptTokenCount ?? estimateTokens((systemPrompt || "") + prompt),
      outputTokens: json.usageMetadata?.candidatesTokenCount ?? estimateTokens(text),
      resolvedModel: apiModel
    };
  }

  if (sawRateLimit) {
    throw new RateLimitQueuedError("reasoning", 30, `${lastError}; queued for retry in 30s`);
  }
  throw new Error(lastError);
}

export async function getModelRoute(db: Db, routeKey: RouteKey): Promise<ModelRouteDoc> {
  const doc = await db.collection(COLLECTIONS.modelRoutes).findOne({ route_key: routeKey });
  if (doc) return doc as unknown as ModelRouteDoc;

  // Fallback default if route was not yet seeded
  return {
    route_key: routeKey,
    active_env: "prototype",
    prototype: {
      provider: "google_ai_studio",
      model_id: routeKey === "fast_check" ? "gemini-2.5-flash-lite" : "gemini-3.8-flash",
      rate_limit: { rpm: 15, rpd: 1500 },
      unit_cost_inr: { input_per_1m: 0, output_per_1m: 0 }
    },
    production: {
      provider: "aws_bedrock",
      model_id: routeKey === "fast_check" ? "amazon.nova-lite-v1:0" : "anthropic.claude-sonnet-4",
      unit_cost_inr:
        routeKey === "fast_check"
          ? { input_per_1m: 5.1, output_per_1m: 20.4 }
          : { input_per_1m: 255.0, output_per_1m: 1275.0 }
    }
  };
}

/**
 * Unified Model Router (PRD Section 2 & 11):
 * All agents invoke this single interface; switching prototype <-> production is purely a DB setting.
 */
export async function invokeModelRouter(db: Db, req: RouterCallRequest): Promise<RouterCallResult> {
  const started = Date.now();
  const route = await getModelRoute(db, req.routeKey);
  const envExecuted = route.active_env || "prototype";

  if (envExecuted === "prototype") {
    checkSlidingRpm(req.routeKey, route.prototype.rate_limit?.rpm);
  }

  // Live Google Gemini execution when GEMINI_API_KEY is configured in .env
  if (
    !req.skipExternalLlm &&
    envExecuted === "prototype" &&
    route.prototype.provider === "google_ai_studio" &&
    config.status.geminiConfigured
  ) {
    try {
      const live = await callGeminiLive(route.prototype.model_id, req.prompt, req.systemPrompt);
      return {
        text: live.text,
        providerExecuted: "google_ai_studio",
        executionMode: "gemini_live",
        envExecuted,
        prototypeModel: live.resolvedModel,
        shadowProdModel: route.production.model_id,
        inputTokens: live.inputTokens,
        outputTokens: live.outputTokens,
        imagesGenerated: req.imagesRequested || 0,
        latencyMs: Date.now() - started,
        route
      };
    } catch (err) {
      // If all live free-tier candidates transiently rate-limit/timeout and we have grounded fallback, never dump raw error JSON to UI
      if (!req.groundedFallbackText) throw err;
    }
  }

  // Deterministic zero-cost prototype fallback when GEMINI_API_KEY is not configured yet
  const stubText =
    req.groundedFallbackText ||
    `[Bizora Router • ${route.route_key} → ${route.prototype.model_id}] ` +
      `Processed request cleanly in prototype mode. Prompt: "${req.prompt.slice(0, 120)}"`;

  const inputTokens = estimateTokens((req.systemPrompt || "") + " " + req.prompt);
  const outputTokens = estimateTokens(stubText);

  return {
    text: stubText,
    providerExecuted: `${route.prototype.provider}_stub`,
    executionMode: "prototype_stub",
    envExecuted,
    prototypeModel: route.prototype.model_id,
    shadowProdModel: route.production.model_id,
    inputTokens,
    outputTokens,
    imagesGenerated: req.imagesRequested || 0,
    latencyMs: Math.max(1, Date.now() - started),
    route
  };
}
