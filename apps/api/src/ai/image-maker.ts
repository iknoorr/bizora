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

function escapeXml(str: string): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapTextLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = "";

  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = w.length > maxCharsPerLine ? w.slice(0, maxCharsPerLine - 1) + "…" : w;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  // If words were truncated, append ellipsis cleanly on last line
  const joinedLen = lines.join(" ").length;
  if (joinedLen < words.join(" ").length - 3 && lines.length > 0) {
    const last = lines[lines.length - 1];
    lines[lines.length - 1] = last.length >= maxCharsPerLine - 1 ? last.slice(0, maxCharsPerLine - 2) + "…" : last + "…";
  }
  return lines;
}

/**
 * Composites crisp, editorial Instagram Carousel typography directly ONTO a 1080x1080 slide image.
 * Embeds the FLUX.1 JPEG inline so it renders cleanly in every <img> tag across all browsers and
 * serverless deployments without garbled AI spelling or native canvas binaries.
 */
export function composeCarouselSlideImage(params: {
  backgroundDataUrl: string;
  brandName: string;
  slideNo: number;
  totalSlides: number;
  headline: string;
  body: string;
}): string {
  const { backgroundDataUrl, brandName, slideNo, totalSlides, headline, body } = params;
  const hasInlinePhoto = Boolean(backgroundDataUrl && backgroundDataUrl.startsWith("data:image/"));

  const brandClean = brandName.trim().toUpperCase().slice(0, 28) || "BIZORA";
  const slideCounter = `${String(slideNo).padStart(2, "0")} / ${String(totalSlides).padStart(2, "0")}`;
  const headlineLines = wrapTextLines(headline, 24, 2);
  const bodyLines = wrapTextLines(body, 42, 3);
  const isLastSlide = slideNo >= totalSlides;

  // Dynamic Y layout anchored cleanly above bottom margin
  const ctaY = 985;
  const bodyLineHeight = 40;
  const bodyBlockHeight = bodyLines.length * bodyLineHeight;
  const bodyStartY = 920 - bodyBlockHeight;
  const headlineLineHeight = 64;
  const headlineStartY = bodyStartY - 26 - (headlineLines.length - 1) * headlineLineHeight;
  const accentBarY = headlineStartY - 62;

  const headlineSvg = headlineLines
    .map(
      (line, idx) =>
        `<text x="72" y="${headlineStartY + idx * headlineLineHeight}" fill="#FAF7F2" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-size="54" font-weight="800" letter-spacing="-0.8">${escapeXml(line)}</text>`
    )
    .join("");

  const bodySvg = bodyLines
    .map(
      (line, idx) =>
        `<text x="72" y="${bodyStartY + idx * bodyLineHeight}" fill="#F0E7DC" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-size="30" font-weight="500">${escapeXml(line)}</text>`
    )
    .join("");

  const brandPillWidth = Math.min(440, Math.max(180, brandClean.length * 14 + 54));
  const dotsSvg = Array.from({ length: totalSlides })
    .map((_, idx) => {
      const cx = 78 + idx * 24;
      const active = idx + 1 === slideNo;
      return `<circle cx="${cx}" cy="${ctaY - 10}" r="${active ? 7 : 5}" fill="${active ? "#FAF7F2" : "rgba(250,247,242,0.42)"}"/>`;
    })
    .join("");

  const ctaSvg = isLastSlide
    ? `<rect x="752" y="${ctaY - 40}" width="256" height="54" rx="27" fill="#963D1D"/><text x="880" y="${ctaY - 5}" text-anchor="middle" fill="#FFFFFF" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="700" letter-spacing="1.2">DM TO ORDER</text>`
    : `<rect x="816" y="${ctaY - 38}" width="192" height="50" rx="25" fill="rgba(250,247,242,0.18)" stroke="rgba(250,247,242,0.55)" stroke-width="1.5"/><text x="912" y="${ctaY - 5}" text-anchor="middle" fill="#FAF7F2" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="700" letter-spacing="1.5">SWIPE →</text>`;

  // When FLUX photo is unavailable (e.g. Cloudflare free daily neuron quota reached), render a distinct
  // bespoke editorial art studio backdrop per slide & headline hash so every slide still looks designed!
  let backdropLayer = "";
  let accentHex = "#E68A5C";
  if (hasInlinePhoto) {
    backdropLayer =
      `<image href="${backgroundDataUrl}" x="0" y="0" width="1080" height="1080" preserveAspectRatio="xMidYMid slice"/>` +
      `<rect x="0" y="0" width="1080" height="1080" fill="url(#topScrim)"/>` +
      `<rect x="0" y="0" width="1080" height="1080" fill="url(#botScrim)"/>`;
  } else {
    const palettes = [
      { bg1: "#3D251C", bg2: "#1F1410", orb1: "#C46B43", orb2: "#E6B48F", arch: "rgba(250,247,242,0.12)", accent: "#E68A5C" },
      { bg1: "#25352E", bg2: "#121C18", orb1: "#6B8F7A", orb2: "#D4AF7A", arch: "rgba(250,247,242,0.12)", accent: "#D4AF7A" },
      { bg1: "#3A2A35", bg2: "#1C141A", orb1: "#B47A8F", orb2: "#E7C4B3", arch: "rgba(250,247,242,0.12)", accent: "#E4A898" },
      { bg1: "#222E3C", bg2: "#121922", orb1: "#6C8BA8", orb2: "#D9B99B", arch: "rgba(250,247,242,0.12)", accent: "#D9B99B" }
    ];
    let hash = slideNo * 31;
    for (let i = 0; i < headline.length; i++) hash = (hash + headline.charCodeAt(i) * (i + 3)) % 997;
    const pal = palettes[(hash + slideNo) % palettes.length];
    accentHex = pal.accent;
    const archX = slideNo % 2 === 0 ? 590 : 120;
    backdropLayer =
      `<rect x="0" y="0" width="1080" height="1080" fill="url(#studioBg)"/>` +
      `<circle cx="${slideNo % 2 === 0 ? 860 : 220}" cy="240" r="420" fill="${pal.orb1}" opacity="0.34"/>` +
      `<circle cx="${slideNo % 2 === 0 ? 180 : 880}" cy="520" r="320" fill="${pal.orb2}" opacity="0.22"/>` +
      `<path d="M ${archX} 620 L ${archX} 340 A 190 190 0 0 1 ${archX + 380} 340 L ${archX + 380} 620 Z" fill="none" stroke="${pal.arch}" stroke-width="2.5"/>` +
      `<path d="M ${archX + 26} 620 L ${archX + 26} 352 A 164 164 0 0 1 ${archX + 354} 352 L ${archX + 354} 620 Z" fill="rgba(250,247,242,0.04)" stroke="${pal.arch}" stroke-width="1.2"/>` +
      `<line x1="72" y1="154" x2="1008" y2="154" stroke="rgba(250,247,242,0.14)" stroke-width="1"/>` +
      `<text x="72" y="210" fill="rgba(250,247,242,0.52)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="18" letter-spacing="3.5">EDITORIAL CAROUSEL • SLIDE ${String(slideNo).padStart(2, "0")}</text>` +
      `<rect x="0" y="0" width="1080" height="1080" fill="url(#botScrim)"/>`;

    // Inject studioBg gradient inside defs below using pal.bg1 / pal.bg2
    const studioGrad = `<linearGradient id="studioBg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${pal.bg1}"/><stop offset="100%" stop-color="${pal.bg2}"/></linearGradient>`;
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">` +
      `<defs>` +
      `${studioGrad}` +
      `<linearGradient id="botScrim" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="40%" stop-color="#140F0C" stop-opacity="0"/>` +
      `<stop offset="100%" stop-color="#140F0C" stop-opacity="0.72"/>` +
      `</linearGradient>` +
      `</defs>` +
      `${backdropLayer}` +
      `<rect x="64" y="56" width="${brandPillWidth}" height="52" rx="26" fill="rgba(26,20,16,0.58)" stroke="rgba(250,247,242,0.28)" stroke-width="1.5"/>` +
      `<text x="${64 + brandPillWidth / 2}" y="89" text-anchor="middle" fill="#FAF7F2" font-family="system-ui, -apple-system, sans-serif" font-size="21" font-weight="700" letter-spacing="2.2">${escapeXml(brandClean)}</text>` +
      `<rect x="884" y="56" width="132" height="52" rx="26" fill="rgba(150,61,29,0.92)"/>` +
      `<text x="950" y="89" text-anchor="middle" fill="#FFFFFF" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22" font-weight="700">${escapeXml(slideCounter)}</text>` +
      `<rect x="72" y="${accentBarY}" width="72" height="6" rx="3" fill="${accentHex}"/>` +
      `${headlineSvg}` +
      `${bodySvg}` +
      `${dotsSvg}` +
      `${ctaSvg}` +
      `</svg>`;

    const encodedStudioSvg = svg
      .replace(/%/g, "%25")
      .replace(/#/g, "%23")
      .replace(/</g, "%3C")
      .replace(/>/g, "%3E")
      .replace(/"/g, "%22")
      .replace(/\n/g, "");
    return `data:image/svg+xml;charset=utf-8,${encodedStudioSvg}`;
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">` +
    `<defs>` +
    `<linearGradient id="topScrim" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#1E1814" stop-opacity="0.52"/>` +
    `<stop offset="28%" stop-color="#1E1814" stop-opacity="0"/>` +
    `</linearGradient>` +
    `<linearGradient id="botScrim" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="32%" stop-color="#1A1410" stop-opacity="0"/>` +
    `<stop offset="62%" stop-color="#1A1410" stop-opacity="0.62"/>` +
    `<stop offset="100%" stop-color="#1A1410" stop-opacity="0.92"/>` +
    `</linearGradient>` +
    `</defs>` +
    `${backdropLayer}` +
    `<rect x="64" y="56" width="${brandPillWidth}" height="52" rx="26" fill="rgba(26,20,16,0.68)" stroke="rgba(250,247,242,0.28)" stroke-width="1.5"/>` +
    `<text x="${64 + brandPillWidth / 2}" y="89" text-anchor="middle" fill="#FAF7F2" font-family="system-ui, -apple-system, sans-serif" font-size="21" font-weight="700" letter-spacing="2.2">${escapeXml(brandClean)}</text>` +
    `<rect x="884" y="56" width="132" height="52" rx="26" fill="rgba(150,61,29,0.92)"/>` +
    `<text x="950" y="89" text-anchor="middle" fill="#FFFFFF" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22" font-weight="700">${escapeXml(slideCounter)}</text>` +
    `<rect x="72" y="${accentBarY}" width="72" height="6" rx="3" fill="${accentHex}"/>` +
    `${headlineSvg}` +
    `${bodySvg}` +
    `${dotsSvg}` +
    `${ctaSvg}` +
    `</svg>`;

  // Minimal percent-encoding preserves the embedded base64 JPEG intact with almost zero size overhead
  const encodedSvg = svg
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/"/g, "%22")
    .replace(/\n/g, "");

  return `data:image/svg+xml;charset=utf-8,${encodedSvg}`;
}

/**
 * Persists a generated FLUX.1 image or composed carousel slide in `brand_assets` and returns
 * a lightweight 28-byte `/api/media/ast_...` URL so MongoDB chat/draft documents and Vercel
 * API payloads never hit BSON 16MB or HTTP 4.5MB limits.
 */
export async function saveMediaAsset(
  db: Db,
  params: {
    clientId: string;
    dataUrl: string;
    kind: "carousel_slide" | "social_creative" | "website_hero" | "reel_cover";
  }
): Promise<string> {
  if (!params.dataUrl || !params.dataUrl.startsWith("data:image/")) {
    return params.dataUrl;
  }
  const assetId = `ast_${crypto.randomBytes(6).toString("hex")}`;
  const isSvg = params.dataUrl.startsWith("data:image/svg+xml");
  const isPng = params.dataUrl.startsWith("data:image/png");
  const mimeType = isSvg ? "image/svg+xml" : isPng ? "image/png" : "image/jpeg";

  await db.collection(COLLECTIONS.brandAssets).insertOne({
    _id: assetId as never,
    client_id: params.clientId,
    asset_type: params.kind,
    mime_type: mimeType,
    data_url: params.dataUrl,
    is_primary: false,
    created_at: new Date()
  });

  return `/api/media/${assetId}`;
}
