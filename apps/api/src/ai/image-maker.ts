import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS } from "@bizora/shared";
import { config } from "../config.js";

// Lightweight mutex for Pollinations free keyless fallback so parallel slides queue smoothly instead of hitting IP concurrency limits
let pollinationsQueue: Promise<void> = Promise.resolve();
async function withPollinationsSlot<T>(fn: () => Promise<T>): Promise<T> {
  const prev = pollinationsQueue;
  let release!: () => void;
  pollinationsQueue = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    setTimeout(release, 700);
  }
}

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

  const cleanPrompt = input.prompt.trim().slice(0, 900);
  let imageUrl: string | null = null;
  let errorMsg: string | undefined;
  let status: "success" | "error" = "success";
  let usedModel = "flux-1-schnell";

  // Tier 1: Cloudflare Workers AI FLUX.1 schnell (10,000 free Neurons/day, resets 00:00 UTC)
  if (config.status.cloudflareConfigured) {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      config.cloudflareAccountId
    )}/ai/run/${model}`;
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
  }

  // Tier 2: Hugging Face Inference Router (fal-ai FLUX.1-schnell) when HF_API_TOKEN is configured & funded
  if (!imageUrl && config.status.huggingFaceConfigured) {
    try {
      const hfRes = await fetch("https://router.huggingface.co/fal-ai/fal-ai/flux/schnell", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.hfApiToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ prompt: cleanPrompt }),
        signal: AbortSignal.timeout(20000)
      });
      if (hfRes.ok) {
        const ct = hfRes.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          const j = (await hfRes.json()) as { images?: Array<{ url?: string }> };
          const imgLink = j?.images?.[0]?.url;
          if (imgLink) {
            const imgFetch = await fetch(imgLink, { signal: AbortSignal.timeout(15000) });
            if (imgFetch.ok) {
              const buf = Buffer.from(await imgFetch.arrayBuffer());
              if (buf.length > 500) {
                imageUrl = `data:image/jpeg;base64,${buf.toString("base64")}`;
                status = "success";
                errorMsg = undefined;
                usedModel = "hf-fal-flux-schnell";
              }
            }
          }
        } else {
          const buf = Buffer.from(await hfRes.arrayBuffer());
          if (buf.length > 500) {
            const mime = ct.includes("png") ? "image/png" : "image/jpeg";
            imageUrl = `data:${mime};base64,${buf.toString("base64")}`;
            status = "success";
            errorMsg = undefined;
            usedModel = "hf-fal-flux-schnell";
          }
        }
      } else {
        errorMsg = `${errorMsg ? errorMsg + " | " : ""}HuggingFace HTTP ${hfRes.status}`;
      }
    } catch (err) {
      errorMsg = `${errorMsg ? errorMsg + " | " : ""}HuggingFace ${err instanceof Error ? err.message : "timeout"}`;
    }
  }

  // Tier 3: Free keyless Pollinations FLUX backup (real photorealistic JPEGs, queued cleanly to avoid IP concurrency 429s!)
  if (!imageUrl) {
    await withPollinationsSlot(async () => {
      for (let attempt = 0; attempt < 2 && !imageUrl; attempt++) {
        try {
          const seed = crypto.randomInt(1000, 999999);
          const shortPrompt = cleanPrompt.slice(0, 380);
          const pollUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(shortPrompt)}?width=768&height=768&model=flux&nologo=true&seed=${seed}`;
          const pRes = await fetch(pollUrl, { signal: AbortSignal.timeout(22000) });
          if (pRes.ok) {
            const ct = pRes.headers.get("content-type") || "image/jpeg";
            if (ct.startsWith("image/")) {
              const buf = Buffer.from(await pRes.arrayBuffer());
              if (buf.length > 3000) {
                const mime = ct.includes("png") ? "image/png" : "image/jpeg";
                imageUrl = `data:${mime};base64,${buf.toString("base64")}`;
                status = "success";
                errorMsg = undefined;
                usedModel = "pollinations-flux";
                return;
              }
            }
          } else {
            errorMsg = `${errorMsg ? errorMsg + " | " : ""}Pollinations HTTP ${pRes.status}`;
            if (pRes.status === 429 && attempt === 0) {
              await new Promise((r) => setTimeout(r, 1800));
            }
          }
        } catch (err) {
          errorMsg = `${errorMsg ? errorMsg + " | " : ""}Pollinations ${err instanceof Error ? err.message : "timeout"}`;
        }
      }
    });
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
    prototype_model: usedModel,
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
    model: usedModel,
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
      `<image href="${backgroundDataUrl}" x="0" y="0" width="1080" height="1148" preserveAspectRatio="xMidYMin slice"/>` +
      `<rect x="0" y="0" width="1080" height="1080" fill="url(#topScrim)"/>` +
      `<rect x="0" y="0" width="1080" height="1080" fill="url(#botScrim)"/>`;
  } else {
    const palettes = [
      { bg1: "#4A271B", bg2: "#21120D", orb1: "#D17147", orb2: "#F0C39E", stroke: "rgba(250,247,242,0.16)", accent: "#F09B6E" },
      { bg1: "#1D3B32", bg2: "#0E1D18", orb1: "#5E967E", orb2: "#DEC08B", stroke: "rgba(250,247,242,0.16)", accent: "#DEC08B" },
      { bg1: "#45293B", bg2: "#1D1019", orb1: "#C97A9B", orb2: "#F2CCB8", stroke: "rgba(250,247,242,0.16)", accent: "#F2B6A0" },
      { bg1: "#1D2C42", bg2: "#0E1622", orb1: "#648CB8", orb2: "#E5C6A8", stroke: "rgba(250,247,242,0.16)", accent: "#E5C6A8" },
      { bg1: "#3C3522", bg2: "#1B180F", orb1: "#B69D57", orb2: "#E9DEC0", stroke: "rgba(250,247,242,0.16)", accent: "#E4C674" },
      { bg1: "#2E2522", bg2: "#14100E", orb1: "#A85E45", orb2: "#D9B8A3", stroke: "rgba(250,247,242,0.16)", accent: "#E68A5C" }
    ];
    let hash = 17;
    const seedStr = `${headline}|${body.slice(0, 24)}`;
    for (let i = 0; i < seedStr.length; i++) hash = (hash * 31 + seedStr.charCodeAt(i)) % 9973;
    const pal = palettes[(hash + slideNo) % palettes.length];
    const motif = (hash + slideNo) % 4;
    accentHex = pal.accent;

    let artLayer = "";
    if (motif === 0) {
      // Botanical Archway
      artLayer =
        `<circle cx="840" cy="240" r="390" fill="${pal.orb1}" opacity="0.32"/>` +
        `<path d="M 600 620 L 600 320 A 180 180 0 0 1 960 320 L 960 620 Z" fill="rgba(250,247,242,0.05)" stroke="${pal.stroke}" stroke-width="2.2"/>` +
        `<circle cx="780" cy="360" r="92" fill="${pal.orb2}" opacity="0.22"/>`;
    } else if (motif === 1) {
      // Editorial Gallery Frame & Diagonal Beam
      artLayer =
        `<polygon points="0,0 760,0 420,620 0,620" fill="${pal.orb1}" opacity="0.22"/>` +
        `<rect x="110" y="190" width="860" height="410" rx="20" fill="none" stroke="${pal.stroke}" stroke-width="2"/>` +
        `<rect x="140" y="220" width="380" height="350" rx="14" fill="rgba(250,247,242,0.06)"/>` +
        `<circle cx="760" cy="390" r="140" fill="${pal.orb2}" opacity="0.20"/>`;
    } else if (motif === 2) {
      // Woven Fabric Lines & Horizon Sun
      artLayer =
        `<circle cx="540" cy="370" r="240" fill="${pal.orb1}" opacity="0.30"/>` +
        `<circle cx="540" cy="370" r="150" fill="${pal.orb2}" opacity="0.22"/>` +
        `<line x1="72" y1="240" x2="1008" y2="240" stroke="${pal.stroke}" stroke-width="1.5"/>` +
        `<line x1="72" y1="310" x2="1008" y2="310" stroke="${pal.stroke}" stroke-width="1"/>` +
        `<line x1="72" y1="430" x2="1008" y2="430" stroke="${pal.stroke}" stroke-width="1"/>` +
        `<line x1="72" y1="500" x2="1008" y2="500" stroke="${pal.stroke}" stroke-width="1.5"/>`;
    } else {
      // Asymmetric Modern Split Pills
      artLayer =
        `<rect x="540" y="160" width="440" height="440" rx="220" fill="${pal.orb1}" opacity="0.26"/>` +
        `<rect x="96" y="210" width="380" height="240" rx="120" fill="none" stroke="${pal.stroke}" stroke-width="2.5"/>` +
        `<circle cx="286" cy="330" r="76" fill="${pal.orb2}" opacity="0.26"/>`;
    }

    backdropLayer =
      `<rect x="0" y="0" width="1080" height="1080" fill="url(#studioBg)"/>` +
      `${artLayer}` +
      `<line x1="72" y1="154" x2="1008" y2="154" stroke="rgba(250,247,242,0.14)" stroke-width="1"/>` +
      `<text x="72" y="205" fill="rgba(250,247,242,0.58)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="18" letter-spacing="3.5">EDITORIAL SLIDE ${String(slideNo).padStart(2, "0")} OF ${String(totalSlides).padStart(2, "0")}</text>` +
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
 * Composes a genuine, full-bleed 1080x1080 Brand Creative Poster (4 distinct visual architectures)
 * combining a live FLUX photograph, brand personality palette, Gemini copy, offer badge, CTA,
 * and optional user-uploaded logo/product inset — completely replacing static HTML cards.
 */
export function composeBrandCreativePoster(params: {
  backgroundDataUrl: string | null;
  uploadedOverlayDataUrl?: string | null;
  brandName: string;
  industry: string;
  eyebrow: string;
  headline: string;
  subcopy: string;
  offer: string;
  audience: string;
  cta: string;
  personality: "Minimal" | "Elegant" | "Playful" | "Premium" | "Bold";
  variantIndex: number;
}): string {
  const {
    backgroundDataUrl,
    uploadedOverlayDataUrl,
    brandName,
    eyebrow,
    headline,
    subcopy,
    offer,
    audience,
    cta,
    personality,
    variantIndex
  } = params;

  const themes: Record<
    string,
    { bg: string; bg2: string; ink: string; muted: string; accent: string; badgeBg: string; badgeInk: string; ctaBg: string; ctaInk: string }
  > = {
    Playful: {
      bg: "#FFF4E4",
      bg2: "#FDE2C4",
      ink: "#2B1910",
      muted: "#6B4226",
      accent: "#D94E1F",
      badgeBg: "#D94E1F",
      badgeInk: "#FFFFFF",
      ctaBg: "#D94E1F",
      ctaInk: "#FFFFFF"
    },
    Premium: {
      bg: "#161412",
      bg2: "#29231E",
      ink: "#FAF6F0",
      muted: "#D4C6B8",
      accent: "#D9A85C",
      badgeBg: "#D9A85C",
      badgeInk: "#161412",
      ctaBg: "#D9A85C",
      ctaInk: "#161412"
    },
    Minimal: {
      bg: "#FFFFFF",
      bg2: "#F4F1EC",
      ink: "#1E1B18",
      muted: "#5C554E",
      accent: "#75432F",
      badgeBg: "#1E1B18",
      badgeInk: "#FFFFFF",
      ctaBg: "#1E1B18",
      ctaInk: "#FFFFFF"
    },
    Bold: {
      bg: "#1D2430",
      bg2: "#0F131A",
      ink: "#FFFFFF",
      muted: "#CFD8E3",
      accent: "#FF6B35",
      badgeBg: "#FF6B35",
      badgeInk: "#FFFFFF",
      ctaBg: "#FF6B35",
      ctaInk: "#FFFFFF"
    },
    Elegant: {
      bg: "#FAF5EE",
      bg2: "#EFE5D8",
      ink: "#29221D",
      muted: "#62564D",
      accent: "#963D1D",
      badgeBg: "#963D1D",
      badgeInk: "#FFFFFF",
      ctaBg: "#29221D",
      ctaInk: "#FAF5EE"
    }
  };

  const t = themes[personality] || themes.Elegant;
  const brandClean = brandName.trim().toUpperCase().slice(0, 24) || "BIZORA";
  const offerClean = offer.trim().toUpperCase().slice(0, 18);
  const eyebrowClean = eyebrow.trim().toUpperCase().slice(0, 34);
  const ctaClean = cta.trim().slice(0, 22) || "Explore Now";
  const audClean = audience.trim() ? `For ${audience.trim().slice(0, 38)}` : "";
  const hasPhoto = Boolean(backgroundDataUrl && backgroundDataUrl.startsWith("data:image/"));
  const hasOverlay = Boolean(uploadedOverlayDataUrl && uploadedOverlayDataUrl.startsWith("data:image/"));
  const layout = Math.abs(variantIndex) % 4;

  const brandPillW = Math.min(400, Math.max(170, brandClean.length * 14 + 54));
  const offerPillW = offerClean ? Math.min(270, Math.max(130, offerClean.length * 14 + 46)) : 0;
  const ctaW = Math.min(340, Math.max(195, ctaClean.length * 13 + 74));

  // Optional crisp inset card when visitor uploaded a logo or product photo (so AI background STILL generates!)
  const overlayInset = hasOverlay
    ? `<g>` +
      `<rect x="782" y="136" width="234" height="234" rx="22" fill="#FFFFFF" opacity="0.96"/>` +
      `<clipPath id="userUpClip"><rect x="794" y="148" width="210" height="210" rx="14"/></clipPath>` +
      `<image href="${uploadedOverlayDataUrl}" x="794" y="148" width="210" height="210" preserveAspectRatio="xMidYMid slice" clip-path="url(#userUpClip)"/>` +
      `<rect x="782" y="136" width="234" height="234" rx="22" fill="none" stroke="rgba(41,37,33,0.16)" stroke-width="2"/>` +
      `</g>`
    : "";

  let svg = "";

  if (layout === 0) {
    // DESIGN 0: Full-Bleed Cinema Editorial Poster
    const hLines = wrapTextLines(headline, 21, 2);
    const sLines = wrapTextLines(subcopy, 44, 2);
    const hY = 740 - (hLines.length - 1) * 68;
    const sY = hY + hLines.length * 68 + 16;

    const bgEl = hasPhoto
      ? `<image href="${backgroundDataUrl}" x="0" y="0" width="1080" height="1148" preserveAspectRatio="xMidYMin slice"/>` +
        `<rect width="1080" height="1080" fill="url(#topFade)"/>` +
        `<rect width="1080" height="1080" fill="url(#botFade)"/>`
      : `<rect width="1080" height="1080" fill="url(#artGrad)"/>` +
        `<circle cx="860" cy="240" r="390" fill="${t.accent}" opacity="0.30"/>` +
        `<rect width="1080" height="1080" fill="url(#botFade)"/>`;

    svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">` +
      `<defs>` +
      `<linearGradient id="artGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#3B2319"/><stop offset="100%" stop-color="#17110E"/></linearGradient>` +
      `<linearGradient id="topFade" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#140F0C" stop-opacity="0.58"/><stop offset="30%" stop-color="#140F0C" stop-opacity="0"/></linearGradient>` +
      `<linearGradient id="botFade" x1="0" y1="0" x2="0" y2="1"><stop offset="30%" stop-color="#140F0C" stop-opacity="0"/><stop offset="60%" stop-color="#140F0C" stop-opacity="0.68"/><stop offset="100%" stop-color="#140F0C" stop-opacity="0.94"/></linearGradient>` +
      `</defs>` +
      `${bgEl}` +
      `<rect x="64" y="56" width="${brandPillW}" height="52" rx="26" fill="rgba(20,15,12,0.72)" stroke="rgba(255,255,255,0.28)" stroke-width="1.5"/>` +
      `<text x="${64 + brandPillW / 2}" y="89" text-anchor="middle" fill="#FFFFFF" font-family="system-ui, -apple-system, sans-serif" font-size="21" font-weight="700" letter-spacing="2">${escapeXml(brandClean)}</text>` +
      (offerClean
        ? `<rect x="${1016 - offerPillW}" y="56" width="${offerPillW}" height="52" rx="26" fill="${t.badgeBg}"/>` +
          `<text x="${1016 - offerPillW / 2}" y="89" text-anchor="middle" fill="${t.badgeInk}" font-family="ui-monospace, monospace" font-size="22" font-weight="700">${escapeXml(offerClean)}</text>`
        : "") +
      `${overlayInset}` +
      `<rect x="68" y="${hY - 76}" width="78" height="6" rx="3" fill="${t.accent}"/>` +
      `<text x="68" y="${hY - 40}" fill="#F6D8BF" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="700" letter-spacing="2.6">${escapeXml(eyebrowClean)}</text>` +
      hLines
        .map(
          (l, i) =>
            `<text x="68" y="${hY + i * 68}" fill="#FFFFFF" font-family="system-ui, -apple-system, sans-serif" font-size="60" font-weight="800" letter-spacing="-1">${escapeXml(l)}</text>`
        )
        .join("") +
      sLines
        .map(
          (l, i) =>
            `<text x="68" y="${sY + i * 38}" fill="#ECE3D8" font-family="system-ui, -apple-system, sans-serif" font-size="28" font-weight="500">${escapeXml(l)}</text>`
        )
        .join("") +
      `<rect x="68" y="950" width="${ctaW}" height="62" rx="31" fill="${t.ctaBg}"/>` +
      `<text x="${68 + ctaW / 2}" y="989" text-anchor="middle" fill="${t.ctaInk}" font-family="system-ui, -apple-system, sans-serif" font-size="24" font-weight="700">${escapeXml(ctaClean)} →</text>` +
      (audClean
        ? `<text x="1012" y="988" text-anchor="end" fill="rgba(255,255,255,0.78)" font-family="system-ui, -apple-system, sans-serif" font-size="21" font-weight="500">${escapeXml(audClean)}</text>`
        : "") +
      `</svg>`;
  } else if (layout === 1) {
    // DESIGN 1: Magazine Top-Photo Split Cover
    const hLines = wrapTextLines(headline, 24, 2);
    const sLines = wrapTextLines(subcopy, 48, 2);
    const hY = 740;
    const sY = hY + hLines.length * 60 + 16;

    const topVisual = hasPhoto
      ? `<clipPath id="topPhotoClip"><rect x="0" y="0" width="1080" height="590"/></clipPath>` +
        `<image href="${backgroundDataUrl}" x="0" y="0" width="1080" height="680" preserveAspectRatio="xMidYMin slice" clip-path="url(#topPhotoClip)"/>` +
        `<rect x="0" y="0" width="1080" height="160" fill="url(#topGrad)"/>`
      : `<rect x="0" y="0" width="1080" height="590" fill="${t.accent}" opacity="0.22"/>` +
        `<circle cx="780" cy="260" r="240" fill="${t.accent}" opacity="0.28"/>`;

    svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">` +
      `<defs>` +
      `<linearGradient id="bgSplit" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${t.bg}"/><stop offset="100%" stop-color="${t.bg2}"/></linearGradient>` +
      `<linearGradient id="topGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#140F0C" stop-opacity="0.52"/><stop offset="100%" stop-color="#140F0C" stop-opacity="0"/></linearGradient>` +
      `</defs>` +
      `<rect width="1080" height="1080" fill="url(#bgSplit)"/>` +
      `${topVisual}` +
      `<rect x="56" y="48" width="${brandPillW}" height="50" rx="25" fill="rgba(20,15,12,0.72)"/>` +
      `<text x="${56 + brandPillW / 2}" y="80" text-anchor="middle" fill="#FFFFFF" font-family="system-ui, -apple-system, sans-serif" font-size="20" font-weight="700" letter-spacing="2">${escapeXml(brandClean)}</text>` +
      (offerClean
        ? `<rect x="${1024 - offerPillW}" y="556" width="${offerPillW}" height="62" rx="31" fill="${t.badgeBg}"/>` +
          `<text x="${1024 - offerPillW / 2}" y="595" text-anchor="middle" fill="${t.badgeInk}" font-family="ui-monospace, monospace" font-size="24" font-weight="700">${escapeXml(offerClean)}</text>`
        : "") +
      `${overlayInset}` +
      `<text x="64" y="668" fill="${t.accent}" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="800" letter-spacing="2.4">${escapeXml(eyebrowClean)}</text>` +
      hLines
        .map(
          (l, i) =>
            `<text x="64" y="${hY + i * 60}" fill="${t.ink}" font-family="system-ui, -apple-system, sans-serif" font-size="54" font-weight="800" letter-spacing="-0.8">${escapeXml(l)}</text>`
        )
        .join("") +
      sLines
        .map(
          (l, i) =>
            `<text x="64" y="${sY + i * 36}" fill="${t.muted}" font-family="system-ui, -apple-system, sans-serif" font-size="26" font-weight="500">${escapeXml(l)}</text>`
        )
        .join("") +
      `<rect x="64" y="952" width="${ctaW}" height="62" rx="14" fill="${t.ctaBg}"/>` +
      `<text x="${64 + ctaW / 2}" y="991" text-anchor="middle" fill="${t.ctaInk}" font-family="system-ui, -apple-system, sans-serif" font-size="24" font-weight="700">${escapeXml(ctaClean)} →</text>` +
      (audClean
        ? `<text x="1016" y="990" text-anchor="end" fill="${t.muted}" font-family="system-ui, -apple-system, sans-serif" font-size="21" font-weight="600">${escapeXml(audClean)}</text>`
        : "") +
      `</svg>`;
  } else if (layout === 2) {
    // DESIGN 2: Framed Studio Gallery Card
    const hLines = wrapTextLines(headline, 24, 2);
    const sLines = wrapTextLines(subcopy, 48, 2);
    const hY = 770;
    const sY = hY + hLines.length * 56 + 14;

    const framedImg = hasPhoto
      ? `<clipPath id="galClip"><rect x="84" y="138" width="912" height="516" rx="28"/></clipPath>` +
        `<image href="${backgroundDataUrl}" x="84" y="138" width="912" height="590" preserveAspectRatio="xMidYMin slice" clip-path="url(#galClip)"/>` +
        `<rect x="84" y="138" width="912" height="516" rx="28" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="4"/>`
      : `<rect x="84" y="138" width="912" height="516" rx="28" fill="${t.accent}" opacity="0.20"/>`;

    svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">` +
      `<defs>` +
      `<linearGradient id="galBg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${t.bg}"/><stop offset="100%" stop-color="${t.bg2}"/></linearGradient>` +
      `</defs>` +
      `<rect width="1080" height="1080" fill="url(#galBg)"/>` +
      `<circle cx="980" cy="120" r="260" fill="${t.accent}" opacity="0.14"/>` +
      `<circle cx="110" cy="960" r="240" fill="${t.accent}" opacity="0.12"/>` +
      `<text x="84" y="92" fill="${t.ink}" font-family="system-ui, -apple-system, sans-serif" font-size="25" font-weight="800" letter-spacing="3">${escapeXml(brandClean)}</text>` +
      (offerClean
        ? `<rect x="${996 - offerPillW}" y="54" width="${offerPillW}" height="50" rx="25" fill="${t.badgeBg}"/>` +
          `<text x="${996 - offerPillW / 2}" y="86" text-anchor="middle" fill="${t.badgeInk}" font-family="ui-monospace, monospace" font-size="22" font-weight="700">${escapeXml(offerClean)}</text>`
        : "") +
      `${framedImg}` +
      `${overlayInset}` +
      `<text x="84" y="710" fill="${t.accent}" font-family="system-ui, -apple-system, sans-serif" font-size="21" font-weight="800" letter-spacing="2.5">${escapeXml(eyebrowClean)}</text>` +
      hLines
        .map(
          (l, i) =>
            `<text x="84" y="${hY + i * 56}" fill="${t.ink}" font-family="system-ui, -apple-system, sans-serif" font-size="50" font-weight="800" letter-spacing="-0.8">${escapeXml(l)}</text>`
        )
        .join("") +
      sLines
        .map(
          (l, i) =>
            `<text x="84" y="${sY + i * 35}" fill="${t.muted}" font-family="system-ui, -apple-system, sans-serif" font-size="25" font-weight="500">${escapeXml(l)}</text>`
        )
        .join("") +
      `<rect x="84" y="952" width="${ctaW}" height="60" rx="30" fill="${t.ctaBg}"/>` +
      `<text x="${84 + ctaW / 2}" y="990" text-anchor="middle" fill="${t.ctaInk}" font-family="system-ui, -apple-system, sans-serif" font-size="23" font-weight="700">${escapeXml(ctaClean)} →</text>` +
      `</svg>`;
  } else {
    // DESIGN 3: Asymmetric Vertical Split Editorial Poster
    const hLines = wrapTextLines(headline, 14, 3);
    const sLines = wrapTextLines(subcopy, 25, 3);
    const hY = 390;
    const sY = hY + hLines.length * 64 + 22;

    const sidePhoto = hasPhoto
      ? `<clipPath id="sideClip"><rect x="510" y="0" width="570" height="1080"/></clipPath>` +
        `<image href="${backgroundDataUrl}" x="470" y="0" width="650" height="1148" preserveAspectRatio="xMidYMin slice" clip-path="url(#sideClip)"/>`
      : `<rect x="510" y="0" width="570" height="1080" fill="${t.accent}" opacity="0.25"/>`;

    svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">` +
      `<rect width="1080" height="1080" fill="${t.bg}"/>` +
      `${sidePhoto}` +
      `<rect x="56" y="64" width="${Math.min(390, brandPillW)}" height="48" rx="24" fill="${t.accent}" opacity="0.16"/>` +
      `<text x="${56 + Math.min(390, brandPillW) / 2}" y="95" text-anchor="middle" fill="${t.accent}" font-family="system-ui, -apple-system, sans-serif" font-size="19" font-weight="800" letter-spacing="2">${escapeXml(brandClean)}</text>` +
      (offerClean
        ? `<rect x="${1024 - offerPillW}" y="60" width="${offerPillW}" height="56" rx="28" fill="${t.badgeBg}"/>` +
          `<text x="${1024 - offerPillW / 2}" y="95" text-anchor="middle" fill="${t.badgeInk}" font-family="ui-monospace, monospace" font-size="23" font-weight="700">${escapeXml(offerClean)}</text>`
        : "") +
      `${overlayInset}` +
      `<rect x="56" y="294" width="64" height="6" rx="3" fill="${t.accent}"/>` +
      `<text x="56" y="334" fill="${t.accent}" font-family="system-ui, -apple-system, sans-serif" font-size="19" font-weight="800" letter-spacing="2.2">${escapeXml(eyebrowClean.slice(0, 26))}</text>` +
      hLines
        .map(
          (l, i) =>
            `<text x="56" y="${hY + i * 64}" fill="${t.ink}" font-family="system-ui, -apple-system, sans-serif" font-size="52" font-weight="800" letter-spacing="-0.8">${escapeXml(l)}</text>`
        )
        .join("") +
      sLines
        .map(
          (l, i) =>
            `<text x="56" y="${sY + i * 36}" fill="${t.muted}" font-family="system-ui, -apple-system, sans-serif" font-size="24" font-weight="500">${escapeXml(l)}</text>`
        )
        .join("") +
      `<rect x="56" y="924" width="${Math.min(396, ctaW)}" height="64" rx="14" fill="${t.ctaBg}"/>` +
      `<text x="${56 + Math.min(396, ctaW) / 2}" y="964" text-anchor="middle" fill="${t.ctaInk}" font-family="system-ui, -apple-system, sans-serif" font-size="23" font-weight="700">${escapeXml(ctaClean)} →</text>` +
      `</svg>`;
  }

  const encoded = svg
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/"/g, "%22")
    .replace(/\n/g, "");
  return `data:image/svg+xml;charset=utf-8,${encoded}`;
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
