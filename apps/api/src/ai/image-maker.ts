import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS } from "@bizora/shared";
import { config } from "../config.js";

export interface GenerateFluxImageInput {
  clientId: string;
  jobId?: string;
  agentName: string;
  prompt: string;
  width?: number;
  height?: number;
}

export interface GenerateFluxImageResult {
  generated: boolean;
  imageUrl: string | null;
  model: string;
  latencyMs: number;
  usageId: string | null;
  error?: string;
}

/**
 * Governed FLUX.1 schnell Image Maker sub-agent (PRD §2, §8 & §12).
 * - Uses Cloudflare Workers AI free tier (10,000 Neurons/day) when configured.
 * - Logs every image invocation to `usage_ledger` with shadow production cost.
 * - PRD §8 Guardrail: Callers MUST preserve original uploaded photos for real product SKUs
 *   and use FLUX only for festive/brand/lifestyle creatives and website hero banners.
 */
export async function generateFluxImage(
  db: Db,
  input: GenerateFluxImageInput
): Promise<GenerateFluxImageResult> {
  const started = Date.now();
  const model = "@cf/black-forest-labs/flux-1-schnell";

  if (!config.status.cloudflareConfigured) {
    return {
      generated: false,
      imageUrl: null,
      model: "flux-1-schnell (not configured)",
      latencyMs: 0,
      usageId: null,
      error: "Cloudflare Workers AI keys not configured."
    };
  }

  const cleanPrompt = input.prompt.trim().slice(0, 900);
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    config.cloudflareAccountId
  )}/ai/run/${model}`;

  let imageUrl: string | null = null;
  let errorMsg: string | undefined;
  let status: "success" | "error" = "success";

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.cloudflareApiToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        prompt: cleanPrompt,
        steps: 4
      }),
      signal: AbortSignal.timeout(18000)
    });

    const ct = res.headers.get("content-type") || "";
    if (!res.ok) {
      status = "error";
      errorMsg = `Cloudflare FLUX HTTP ${res.status}`;
    } else if (ct.includes("application/json")) {
      const json = (await res.json()) as { result?: { image?: string }; errors?: Array<{ message?: string }> };
      const b64 = json?.result?.image;
      if (b64 && b64.length > 100) {
        imageUrl = `data:image/jpeg;base64,${b64}`;
      } else {
        status = "error";
        errorMsg = json?.errors?.[0]?.message || "Empty image payload from FLUX.1";
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 100) {
        const mime = ct.includes("png") ? "image/png" : "image/jpeg";
        imageUrl = `data:${mime};base64,${buf.toString("base64")}`;
      } else {
        status = "error";
        errorMsg = "Empty binary image from FLUX.1";
      }
    }
  } catch (err) {
    status = "error";
    errorMsg = err instanceof Error ? err.message : "FLUX.1 timeout";
  }

  const latencyMs = Math.max(1, Date.now() - started);
  const usageId = `ulg_${crypto.randomBytes(6).toString("hex")}`;

  // Log image generation to usage_ledger (PRD Acceptance Test #8)
  await db.collection(COLLECTIONS.usageLedger).insertOne({
    _id: usageId as never,
    client_id: input.clientId,
    job_id: input.jobId || null,
    agent_name: input.agentName,
    sub_agent: "image_maker",
    route_key: "image_gen",
    env_executed: "prototype",
    prototype_model: "flux-1-schnell",
    shadow_prod_model: "gemini-images",
    metrics: {
      input_tokens: 0,
      output_tokens: 0,
      images_generated: imageUrl ? 1 : 0,
      db_docs_read: 0,
      requests: 1,
      latency_ms: latencyMs
    },
    actual_cost_inr: 0,
    shadow_text_cost_inr: 0,
    shadow_prod_cost_inr: imageUrl ? 3.4 : 0,
    status,
    error_message: errorMsg || null,
    created_at: new Date()
  });

  return {
    generated: Boolean(imageUrl),
    imageUrl,
    model: "flux-1-schnell",
    latencyMs,
    usageId,
    error: errorMsg
  };
}
