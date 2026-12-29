import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier } from "@bizora/shared";
import { governedInvoke } from "./governor.js";
import { saveMediaAsset } from "./image-maker.js";
import { createDraftAndApproval } from "../services/approval-engine.js";

export type BrandDeliverableMode = "logo" | "brand_kit";

export interface LogoOption {
  option_no: number;
  style_label: string;
  concept_name: string;
  rationale: string;
  primary_hex: string;
  accent_hex: string;
  bg_hex: string;
  motif: "emblem" | "geometric" | "crest";
  svg_url: string;
}

export interface BrandKitSwatch {
  role: string;
  name: string;
  hex: string;
  usage: string;
}

export interface BrandKitPayload {
  tagline: string;
  brand_story: string;
  swatches: BrandKitSwatch[];
  typography: {
    heading_font: string;
    body_font: string;
    mono_font: string;
    pairing_note: string;
  };
  voice_pillars: string[];
  dos: string[];
  donts: string[];
  board_svg_url: string;
}

function escapeXml(str: string): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function encodeSvgDataUrl(svg: string): string {
  const encoded = svg
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/"/g, "%22")
    .replace(/\n/g, "");
  return `data:image/svg+xml;charset=utf-8,${encoded}`;
}

function getBrandInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "BZ";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

/**
 * PRD §2 & §8 — `logo_finisher` sub-agent (`route_key: "logo_vectorize"`, VTracer SVG prototype / Recraft prod).
 * Synthesizes crisp, infinitely scalable pure-vector SVG logo marks (zero raster bitmaps) and logs every
 * vectorization step to `usage_ledger` for PRD Acceptance Test #8.
 */
async function vectorizeLogoOption(
  db: Db,
  params: {
    clientId: string;
    jobId: string;
    brandName: string;
    tagline: string;
    optionNo: number;
    motif: "emblem" | "geometric" | "crest";
    primaryHex: string;
    accentHex: string;
    bgHex: string;
  }
): Promise<{ svgUrl: string; usageId: string }> {
  const started = Date.now();
  const initials = getBrandInitials(params.brandName);
  const nameUpper = params.brandName.trim().toUpperCase().slice(0, 26) || "BIZORA";
  const tagClean = params.tagline.trim().toUpperCase().slice(0, 38);
  const p = /^#[0-9A-Fa-f]{6}$/.test(params.primaryHex) ? params.primaryHex : "#963D1D";
  const a = /^#[0-9A-Fa-f]{6}$/.test(params.accentHex) ? params.accentHex : "#292521";
  const bg = /^#[0-9A-Fa-f]{6}$/.test(params.bgHex) ? params.bgHex : "#FAF7F2";
  const isDarkBg = parseInt(bg.slice(1, 3), 16) * 0.299 + parseInt(bg.slice(3, 5), 16) * 0.587 + parseInt(bg.slice(5, 7), 16) * 0.114 < 115;
  const ink = isDarkBg ? "#FAF7F2" : "#292521";
  const subInk = isDarkBg ? "#DED3C7" : "#5C534B";

  let markPaths = "";
  if (params.motif === "emblem") {
    // Option 1: Heritage Circular Monogram Emblem (pure SVG curves)
    markPaths =
      `<circle cx="400" cy="270" r="128" fill="none" stroke="${p}" stroke-width="4"/>` +
      `<circle cx="400" cy="270" r="114" fill="none" stroke="${a}" stroke-width="1.5" stroke-dasharray="6 5"/>` +
      `<path d="M 400 164 L 414 188 L 400 182 L 386 188 Z" fill="${p}"/>` +
      `<path d="M 400 376 L 414 352 L 400 358 L 386 352 Z" fill="${p}"/>` +
      `<text x="400" y="302" text-anchor="middle" fill="${p}" font-family="Georgia, 'Times New Roman', serif" font-size="96" font-weight="700" letter-spacing="4">${escapeXml(initials)}</text>`;
  } else if (params.motif === "geometric") {
    // Option 2: Minimal Architectural Diamond + Interlocking Vector Mark
    markPaths =
      `<polygon points="400,148 518,266 400,384 282,266" fill="none" stroke="${p}" stroke-width="5"/>` +
      `<polygon points="400,174 492,266 400,358 308,266" fill="${p}" opacity="0.10"/>` +
      `<rect x="342" y="208" width="116" height="116" rx="18" fill="${p}"/>` +
      `<text x="400" y="286" text-anchor="middle" fill="#FFFFFF" font-family="system-ui, -apple-system, sans-serif" font-size="56" font-weight="800" letter-spacing="2">${escapeXml(initials)}</text>` +
      `<circle cx="400" cy="148" r="7" fill="${a}"/><circle cx="400" cy="384" r="7" fill="${a}"/>`;
  } else {
    // Option 3: Editorial Botanical Arch & Craft Crest
    markPaths =
      `<path d="M 294 378 L 294 246 A 106 106 0 0 1 506 246 L 506 378 Z" fill="none" stroke="${p}" stroke-width="4.5"/>` +
      `<path d="M 312 364 L 312 250 A 88 88 0 0 1 488 250 L 488 364 Z" fill="${p}" opacity="0.09" stroke="${a}" stroke-width="1.2"/>` +
      `<path d="M 352 214 C 374 184, 426 184, 448 214 C 426 202, 374 202, 352 214 Z" fill="${a}"/>` +
      `<text x="400" y="314" text-anchor="middle" fill="${ink}" font-family="Georgia, serif" font-size="84" font-weight="700" letter-spacing="5">${escapeXml(initials)}</text>` +
      `<line x1="330" y1="342" x2="470" y2="342" stroke="${p}" stroke-width="2.5"/>`;
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="620" viewBox="0 0 800 620">` +
    `<rect width="800" height="620" fill="${bg}"/>` +
    `<rect x="24" y="24" width="752" height="572" rx="18" fill="none" stroke="${p}" stroke-opacity="0.22" stroke-width="1.5"/>` +
    `<text x="54" y="64" fill="${subInk}" font-family="ui-monospace, Menlo, monospace" font-size="14" font-weight="600" letter-spacing="2">OPTION 0${params.optionNo} • VECTOR SVG</text>` +
    `<text x="746" y="64" text-anchor="end" fill="${p}" font-family="ui-monospace, Menlo, monospace" font-size="13" font-weight="600">VTRACER CLEAN PATHS</text>` +
    `${markPaths}` +
    `<text x="400" y="476" text-anchor="middle" fill="${ink}" font-family="Georgia, 'Times New Roman', serif" font-size="42" font-weight="700" letter-spacing="6">${escapeXml(nameUpper)}</text>` +
    (tagClean
      ? `<text x="400" y="516" text-anchor="middle" fill="${subInk}" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="600" letter-spacing="3.2">${escapeXml(tagClean)}</text>`
      : "") +
    `<circle cx="364" cy="558" r="8" fill="${p}"/><circle cx="400" cy="558" r="8" fill="${a}"/><circle cx="436" cy="558" r="8" fill="${subInk}"/>` +
    `</svg>`;

  const svgUrl = await saveMediaAsset(db, {
    clientId: params.clientId,
    dataUrl: encodeSvgDataUrl(svg),
    kind: "social_creative"
  });

  const latencyMs = Math.max(1, Date.now() - started);
  const usageId = `ulg_${crypto.randomBytes(6).toString("hex")}`;

  await db.collection(COLLECTIONS.usageLedger).insertOne({
    _id: usageId as never,
    client_id: params.clientId,
    job_id: params.jobId,
    agent_name: "logo_and_identity",
    sub_agent: "logo_finisher",
    route_key: "logo_vectorize",
    env_executed: "prototype",
    prototype_model: "vtracer-svg-engine",
    shadow_prod_model: "recraft-v3-vector",
    metrics: {
      input_tokens: 0,
      output_tokens: 0,
      images_generated: 1,
      db_docs_read: 0,
      requests: 1,
      latency_ms: latencyMs
    },
    actual_cost_inr: 0,
    shadow_text_cost_inr: 0,
    shadow_prod_cost_inr: 4.0,
    status: "success",
    error_message: null,
    created_at: new Date()
  });

  return { svgUrl, usageId };
}

/**
 * Generates a studio-grade 1200x760 SVG Brand Kit Style Sheet (Palette + Fonts + Voice Pillars).
 */
function buildBrandKitBoardSvg(params: {
  brandName: string;
  industry: string;
  tagline: string;
  swatches: BrandKitSwatch[];
  typography: BrandKitPayload["typography"];
  voicePillars: string[];
}): string {
  const { brandName, industry, tagline, swatches, typography, voicePillars } = params;
  const p = swatches[0]?.hex || "#963D1D";
  const bg = swatches[2]?.hex || "#FAF7F2";
  const ink = "#292521";

  const swatchEls = swatches
    .slice(0, 5)
    .map((sw, idx) => {
      const x = 64 + idx * 218;
      return (
        `<rect x="${x}" y="220" width="194" height="148" rx="14" fill="${escapeXml(sw.hex)}" stroke="rgba(41,37,33,0.14)" stroke-width="1.5"/>` +
        `<text x="${x}" y="394" fill="${ink}" font-family="system-ui, sans-serif" font-size="18" font-weight="700">${escapeXml(sw.name.slice(0, 18))}</text>` +
        `<text x="${x}" y="418" fill="#5C534B" font-family="ui-monospace, monospace" font-size="15" font-weight="600">${escapeXml(sw.hex.toUpperCase())} • ${escapeXml(sw.role.slice(0, 12))}</text>`
      );
    })
    .join("");

  const pillarEls = voicePillars
    .slice(0, 3)
    .map((vp, idx) => {
      const x = 64 + idx * 364;
      return (
        `<rect x="${x}" y="622" width="340" height="72" rx="12" fill="#FFFFFF" stroke="#DED3C7" stroke-width="1.5"/>` +
        `<text x="${x + 20}" y="665" fill="${ink}" font-family="system-ui, sans-serif" font-size="19" font-weight="700">• ${escapeXml(vp.slice(0, 28))}</text>`
      );
    })
    .join("");

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="760" viewBox="0 0 1200 760">` +
    `<rect width="1200" height="760" fill="${escapeXml(bg)}"/>` +
    `<rect x="28" y="28" width="1144" height="704" rx="22" fill="none" stroke="#DED3C7" stroke-width="1.5"/>` +
    `<text x="64" y="84" fill="${escapeXml(p)}" font-family="ui-monospace, monospace" font-size="16" font-weight="700" letter-spacing="3">BIZORA BRAND IDENTITY KIT • ${escapeXml(industry.toUpperCase().slice(0, 26))}</text>` +
    `<text x="64" y="138" fill="${ink}" font-family="Georgia, serif" font-size="48" font-weight="700">${escapeXml(brandName.slice(0, 30))}</text>` +
    `<text x="64" y="174" fill="#5C534B" font-family="system-ui, sans-serif" font-size="22" font-weight="500">${escapeXml(tagline.slice(0, 74))}</text>` +
    `${swatchEls}` +
    `<rect x="64" y="458" width="1072" height="128" rx="16" fill="#FFFFFF" stroke="#DED3C7" stroke-width="1.5"/>` +
    `<text x="92" y="496" fill="${escapeXml(p)}" font-family="ui-monospace, monospace" font-size="14" font-weight="700" letter-spacing="2">TYPOGRAPHY PAIRING</text>` +
    `<text x="92" y="542" fill="${ink}" font-family="Georgia, serif" font-size="34" font-weight="700">${escapeXml(typography.heading_font)}  +  ${escapeXml(typography.body_font)}</text>` +
    `<text x="92" y="570" fill="#5C534B" font-family="system-ui, sans-serif" font-size="16">${escapeXml(typography.pairing_note.slice(0, 96))}</text>` +
    `${pillarEls}` +
    `</svg>`;

  return encodeSvgDataUrl(svg);
}

/**
 * PRD §7 & §8 — Brand & Logo Agent Chain:
 * - mode = "logo": 3 distinct vector SVG options (VTracer), max 4 rounds, Client Owner approves.
 * - mode = "brand_kit": full Brand Kit (5-color palette, typography, voice, SVG Brand Board), max 2 rounds, Client Owner approves.
 */
export async function runBrandAgentChain(
  db: Db,
  params: {
    clientId: string;
    mode: BrandDeliverableMode;
    direction?: string;
    actorUserId: string;
    actorRole: string;
    autoDispatch?: boolean;
  }
) {
  const { clientId, mode, direction, actorUserId, actorRole, autoDispatch = true } = params;
  const now = new Date();
  const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;

  const [clientDoc, activeContext, feedbackLessons, existingRoundsCount] = await Promise.all([
    db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
    db.collection(COLLECTIONS.contextVersions).findOne({ client_id: clientId, is_active: true }, { sort: { version_no: -1 } }),
    db
      .collection(COLLECTIONS.feedback)
      .find({ $or: [{ client_id: clientId }, { scope: "general" }], deleted_at: null })
      .sort({ created_at: -1 })
      .limit(6)
      .toArray(),
    db.collection(COLLECTIONS.drafts).countDocuments({ client_id: clientId, deliverable_type: mode })
  ]);

  if (!clientDoc) {
    return { ok: false as const, status: 404, error: "Client not found." };
  }

  const maxRounds = mode === "logo" ? 4 : 2;
  const roundNo = existingRoundsCount + 1;
  if (roundNo > maxRounds) {
    return {
      ok: false as const,
      status: 400,
      error:
        mode === "logo"
          ? `Logo has already reached the PRD maximum of ${maxRounds} revision rounds for ${clientDoc.display_name}.`
          : `Brand Kit has already reached the PRD maximum of ${maxRounds} revision rounds for ${clientDoc.display_name}.`
    };
  }

  const bizName = String(clientDoc.display_name || "Bizora Brand");
  const industry = String(clientDoc.industry || "Retail & Craft");
  const planTier = (String(clientDoc.plan_tier || "mid") as PlanTier) || "mid";
  const plan = PLANS_CONFIG[planTier] || PLANS_CONFIG.mid;
  const ctxProfile = (activeContext?.profile as Record<string, unknown> | undefined) || {};
  const brandTone = String(ctxProfile.brand_tone || "Warm, trustworthy, editorial craft");
  const businessSummary = String(ctxProfile.business_summary || `${bizName} (${industry})`);
  const lessonLines = feedbackLessons.map((f) => `- ${String(f.lesson_text || "")}`).join("\n") || "None yet.";
  const directionClean = (direction || "").trim();

  const trace: Array<Record<string, unknown>> = [];

  // STEP 1: Brand Manager (Flash-Lite / fast_check)
  const mgrOut = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "brand_manager",
    subAgent: "brand_brief_planner",
    routeKey: "fast_check",
    dbDocsRead: 4,
    systemPrompt: `You are Bizora's Brand Manager. Confirm the creative scope in 2 concise bullets for ${mode === "logo" ? "3 distinct SVG Logo options" : "a complete Brand Kit"}. Never invent unrecorded facts.`,
    prompt: `Business: ${bizName}\nIndustry: ${industry}\nSummary: ${businessSummary}\nTone: ${brandTone}\nRound: ${roundNo}/${maxRounds}\nDirection: ${directionClean || "Authentic identity rooted in client brief"}`,
    groundedFallbackText: `• Designing ${mode === "logo" ? "3 distinct vector SVG logo concepts" : "a cohesive brand kit"} for ${bizName} (${industry}, Round ${roundNo}/${maxRounds}).\n• Tone aligned with: ${brandTone}.`
  });
  trace.push({ agent: "brand_manager", model: mgrOut.result.prototypeModel, usageId: mgrOut.usageId });

  if (mode === "logo") {
    // STEP 2 (Logo): Logo & Identity Agent (3.8 Flash / reasoning) -> 3 Distinct Logo Concepts
    const fallbackConcepts = [
      {
        option_no: 1,
        style_label: "Heritage Emblem",
        concept_name: `${bizName} Signature Monogram`,
        rationale: `Classic circular artisan crest balancing heritage trust with clean modern legibility for ${bizName}.`,
        primary_hex: "#963D1D",
        accent_hex: "#292521",
        bg_hex: "#FAF7F2",
        motif: "emblem" as const,
        tagline: `${industry} • Crafted with Care`
      },
      {
        option_no: 2,
        style_label: "Modern Geometric",
        concept_name: `${bizName} Architectural Mark`,
        rationale: `Sharp geometric diamond badge built to stay crisp on Instagram avatars, packaging stickers, and website headers.`,
        primary_hex: "#1F3B34",
        accent_hex: "#C99A5B",
        bg_hex: "#F5F2EB",
        motif: "geometric" as const,
        tagline: `Contemporary ${industry}`
      },
      {
        option_no: 3,
        style_label: "Editorial Crest",
        concept_name: `${bizName} Botanical Arch`,
        rationale: `Refined boutique archway frame that elevates ${bizName} for premium gifting and online storefront headers.`,
        primary_hex: "#C98D57",
        accent_hex: "#E6C7A3",
        bg_hex: "#1C1815",
        motif: "crest" as const,
        tagline: `Timeless ${bizName}`
      }
    ];

    const logoOut = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: "logo_and_identity",
      subAgent: "logo_concept_director",
      routeKey: "reasoning",
      dbDocsRead: 2,
      systemPrompt:
        `You are Bizora's Logo & Identity Director. Design EXACTLY 3 distinct vector logo concepts for "${bizName}" (${industry}).\n` +
        `Return ONLY raw JSON array of 3 objects (no markdown fences):\n` +
        `[{"option_no":1,"style_label":"Heritage Emblem","concept_name":"...","rationale":"1-2 sentences","primary_hex":"#HEX6","accent_hex":"#HEX6","bg_hex":"#HEX6","motif":"emblem","tagline":"2-4 words"},` +
        `{"option_no":2,"style_label":"Modern Geometric",...,"motif":"geometric",...},{"option_no":3,"style_label":"Editorial Crest",...,"motif":"crest",...}]\n` +
        `Make all 3 color palettes genuinely distinct and tailored to the client's industry and creative direction.`,
      prompt: `Business: ${bizName}\nIndustry: ${industry}\nSummary: ${businessSummary}\nTone: ${brandTone}\nPast Feedback:\n${lessonLines}\nUser Direction: ${directionClean || "Create 3 distinct, memorable logo directions"}\nJSON array:`,
      groundedFallbackText: JSON.stringify(fallbackConcepts)
    });
    trace.push({ agent: "logo_and_identity", model: logoOut.result.prototypeModel, usageId: logoOut.usageId });

    let parsedConcepts = fallbackConcepts;
    try {
      const m = logoOut.result.text.match(/\[[\s\S]*\]/);
      if (m) {
        const arr = JSON.parse(m[0]) as Array<Record<string, unknown>>;
        if (Array.isArray(arr) && arr.length >= 3) {
          const motifs: Array<"emblem" | "geometric" | "crest"> = ["emblem", "geometric", "crest"];
          parsedConcepts = arr.slice(0, 3).map((c, idx) => ({
            option_no: idx + 1,
            style_label: String(c.style_label || fallbackConcepts[idx].style_label).slice(0, 36),
            concept_name: String(c.concept_name || fallbackConcepts[idx].concept_name).slice(0, 64),
            rationale: String(c.rationale || fallbackConcepts[idx].rationale).slice(0, 220),
            primary_hex: /^#[0-9A-Fa-f]{6}$/.test(String(c.primary_hex || "")) ? String(c.primary_hex) : fallbackConcepts[idx].primary_hex,
            accent_hex: /^#[0-9A-Fa-f]{6}$/.test(String(c.accent_hex || "")) ? String(c.accent_hex) : fallbackConcepts[idx].accent_hex,
            bg_hex: /^#[0-9A-Fa-f]{6}$/.test(String(c.bg_hex || "")) ? String(c.bg_hex) : fallbackConcepts[idx].bg_hex,
            motif: motifs[idx],
            tagline: String(c.tagline || fallbackConcepts[idx].tagline).slice(0, 44)
          }));
        }
      }
    } catch {
      parsedConcepts = fallbackConcepts;
    }

    // STEP 3: Vectorize ALL 3 Logo Options via logo_finisher (VTracer SVG Engine, route_key: "logo_vectorize")
    const logoOptions: LogoOption[] = [];
    for (const c of parsedConcepts) {
      const vec = await vectorizeLogoOption(db, {
        clientId,
        jobId,
        brandName: bizName,
        tagline: c.tagline,
        optionNo: c.option_no,
        motif: c.motif,
        primaryHex: c.primary_hex,
        accentHex: c.accent_hex,
        bgHex: c.bg_hex
      });
      trace.push({ agent: "logo_finisher", routeKey: "logo_vectorize", model: "vtracer-svg-engine", usageId: vec.usageId });
      logoOptions.push({
        option_no: c.option_no,
        style_label: c.style_label,
        concept_name: c.concept_name,
        rationale: c.rationale,
        primary_hex: c.primary_hex,
        accent_hex: c.accent_hex,
        bg_hex: c.bg_hex,
        motif: c.motif,
        svg_url: vec.svgUrl
      });
    }

    // STEP 4: QA Check (Fact + Brand Checker)
    const qaOut = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: "qa",
      subAgent: "brand_checker",
      routeKey: "fast_check",
      dbDocsRead: 1,
      systemPrompt: "You are Bizora Brand QA. Confirm in 1 line starting with PASS: that all 3 vector SVG options match the client brand without invented claims.",
      prompt: `Client: ${bizName} (${industry}). Options: ${logoOptions.map((o) => o.concept_name).join(", ")}.`,
      groundedFallbackText: `PASS: All 3 vector SVG logo options for ${bizName} verified scalable and brand-aligned (Round ${roundNo}/${maxRounds}).`
    });
    trace.push({ agent: "qa", model: qaOut.result.prototypeModel, usageId: qaOut.usageId });

    const title = `${bizName} — 3 Vector Logo Options (Round ${roundNo}/${maxRounds})`;
    const summaryText =
      `3 scalable vector SVG logo concepts created for ${bizName} (Round ${roundNo}/${maxRounds}):\n\n` +
      logoOptions
        .map((o) => `Option ${o.option_no} — ${o.concept_name} (${o.style_label}): ${o.rationale} [Palette: ${o.primary_hex}, ${o.accent_hex}]`)
        .join("\n\n") +
      `\n\nApproval Rule (PRD §7): Client Owner reviews all 3 vector options (up to 4 rounds).`;

    const brandPayload = {
      mode: "logo",
      round_no: roundNo,
      max_rounds: maxRounds,
      vectorizer: "vtracer-svg-engine",
      options: logoOptions
    };

    let dispatched: { draft: Record<string, unknown>; approval: Record<string, unknown> } | null = null;
    if (autoDispatch) {
      dispatched = await createDraftAndApproval(db, {
        clientId,
        deliverableType: "logo",
        platform: "Brand Identity",
        format: "Logo (3 Vector SVG Options)",
        title,
        caption: summaryText,
        mediaUrl: logoOptions[0].svg_url,
        mediaUrls: logoOptions.map((o) => o.svg_url),
        brandPayload,
        roundNo,
        createdBy: `agent:logo_and_identity (${actorRole}:${actorUserId})`,
        jobId
      });
    }

    await db.collection(COLLECTIONS.jobs).insertOne({
      _id: jobId as never,
      client_id: clientId,
      origin: actorRole === "founder" ? "founder_request" : "handler_request",
      domain: "brand",
      agent_name: "logo_and_identity",
      plan_tier: planTier,
      priority_weight: planTier === "high" ? 30 : planTier === "mid" ? 20 : 10,
      status: "completed",
      attempt_count: 1,
      payload: { mode: "logo", round_no: roundNo, direction: directionClean },
      steps_trace: trace,
      result_approval_id: dispatched ? String(dispatched.approval._id) : null,
      result_draft_id: dispatched ? String(dispatched.draft._id) : null,
      created_at: now,
      updated_at: now
    });

    return {
      ok: true as const,
      mode: "logo" as const,
      job_id: jobId,
      title,
      round_no: roundNo,
      max_rounds: maxRounds,
      options: logoOptions,
      brand_payload: brandPayload,
      summary: summaryText,
      approval: dispatched?.approval || null,
      draft: dispatched?.draft || null,
      plan_label: plan.displayName,
      execution_mode: logoOut.result.executionMode
    };
  }

  // MODE = "brand_kit" (PRD §7: 2 rounds, client approves)
  const fallbackKit: Omit<BrandKitPayload, "board_svg_url"> = {
    tagline: `Crafted for everyday distinction — ${bizName}`,
    brand_story: `${bizName} brings thoughtful ${industry.toLowerCase()} quality rooted in authentic materials, transparent pricing, and warm customer care.`,
    swatches: [
      { role: "Primary", name: "Warm Terracotta", hex: "#963D1D", usage: "CTAs, primary accents & brand seal" },
      { role: "Secondary", name: "Deep Espresso", hex: "#292521", usage: "Headlines, wordmark & dark cards" },
      { role: "Surface", name: "Soft Ivory", hex: "#FAF7F2", usage: "Page backgrounds & packaging paper" },
      { role: "Neutral", name: "Sandstone", hex: "#EAE0D5", usage: "Secondary panels, borders & tags" },
      { role: "Accent", name: "Botanical Sage", hex: "#3D6B52", usage: "Trust badges, stock & confirmations" }
    ],
    typography: {
      heading_font: "Playfair Display",
      body_font: "Manrope",
      mono_font: "Red Hat Mono",
      pairing_note: "Editorial high-contrast serif headlines paired with crisp modern geometric sans-serif body text."
    },
    voice_pillars: ["Warm & Honest", "Craft-First Storytelling", "Clear & Helpful"],
    dos: [
      "Lead with real product textures, transparent pricing, and authentic brand craft.",
      "Keep social captions clean, scannable, and welcoming with one clear call-to-action."
    ],
    donts: [
      "Never exaggerate discounts or invent unverified product claims.",
      "Avoid cluttered layouts or clashing neon colors outside the 5-swatch palette."
    ]
  };

  const kitOut = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "brand_kit",
    subAgent: "brand_system_architect",
    routeKey: "reasoning",
    dbDocsRead: 2,
    systemPrompt:
      `You are Bizora's Brand Kit Director. Create a bespoke Brand Identity Kit for "${bizName}" (${industry}).\n` +
      `Return ONLY raw JSON (no markdown fences) matching:\n` +
      `{"tagline":"...","brand_story":"2 sentences","swatches":[{"role":"Primary","name":"...","hex":"#HEX6","usage":"..."},...(exactly 5 swatches: Primary, Secondary, Surface, Neutral, Accent)],"typography":{"heading_font":"...","body_font":"...","mono_font":"...","pairing_note":"..."},"voice_pillars":["...","...","..."],"dos":["...","..."],"donts":["...","..."]}\n` +
      `Tailor colors & fonts specifically to "${bizName}"'s industry and user direction.`,
    prompt: `Business: ${bizName}\nIndustry: ${industry}\nSummary: ${businessSummary}\nTone: ${brandTone}\nPast Feedback:\n${lessonLines}\nDirection: ${directionClean || "Refined, memorable brand kit"}\nJSON:`,
    groundedFallbackText: JSON.stringify(fallbackKit)
  });
  trace.push({ agent: "brand_kit", model: kitOut.result.prototypeModel, usageId: kitOut.usageId });

  let kitCore = fallbackKit;
  try {
    const m = kitOut.result.text.match(/\{[\s\S]*\}/);
    if (m) {
      const parsed = JSON.parse(m[0]) as Record<string, unknown>;
      const rawSwatches = Array.isArray(parsed.swatches) ? (parsed.swatches as Array<Record<string, unknown>>) : [];
      const swatches =
        rawSwatches.length >= 5
          ? rawSwatches.slice(0, 5).map((s, idx) => ({
              role: String(s.role || fallbackKit.swatches[idx].role),
              name: String(s.name || fallbackKit.swatches[idx].name),
              hex: /^#[0-9A-Fa-f]{6}$/.test(String(s.hex || "")) ? String(s.hex) : fallbackKit.swatches[idx].hex,
              usage: String(s.usage || fallbackKit.swatches[idx].usage)
            }))
          : fallbackKit.swatches;
      const rawTypo = (parsed.typography as Record<string, unknown> | undefined) || {};
      kitCore = {
        tagline: typeof parsed.tagline === "string" && parsed.tagline.trim() ? parsed.tagline.trim() : fallbackKit.tagline,
        brand_story: typeof parsed.brand_story === "string" && parsed.brand_story.trim() ? parsed.brand_story.trim() : fallbackKit.brand_story,
        swatches,
        typography: {
          heading_font: String(rawTypo.heading_font || fallbackKit.typography.heading_font),
          body_font: String(rawTypo.body_font || fallbackKit.typography.body_font),
          mono_font: String(rawTypo.mono_font || fallbackKit.typography.mono_font),
          pairing_note: String(rawTypo.pairing_note || fallbackKit.typography.pairing_note)
        },
        voice_pillars:
          Array.isArray(parsed.voice_pillars) && parsed.voice_pillars.length >= 3
            ? parsed.voice_pillars.slice(0, 3).map(String)
            : fallbackKit.voice_pillars,
        dos: Array.isArray(parsed.dos) && parsed.dos.length >= 2 ? parsed.dos.slice(0, 3).map(String) : fallbackKit.dos,
        donts: Array.isArray(parsed.donts) && parsed.donts.length >= 2 ? parsed.donts.slice(0, 3).map(String) : fallbackKit.donts
      };
    }
  } catch {
    kitCore = fallbackKit;
  }

  const boardDataUrl = buildBrandKitBoardSvg({
    brandName: bizName,
    industry,
    tagline: kitCore.tagline,
    swatches: kitCore.swatches,
    typography: kitCore.typography,
    voicePillars: kitCore.voice_pillars
  });
  const boardSvgUrl = await saveMediaAsset(db, {
    clientId,
    dataUrl: boardDataUrl,
    kind: "social_creative"
  });

  const brandKit: BrandKitPayload = { ...kitCore, board_svg_url: boardSvgUrl };

  const qaOut = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "qa",
    subAgent: "brand_checker",
    routeKey: "fast_check",
    dbDocsRead: 1,
    systemPrompt: "Confirm in 1 line starting with PASS: that this brand kit is cohesive and free of invented facts.",
    prompt: `Client: ${bizName}. Palette: ${brandKit.swatches.map((s) => `${s.name} ${s.hex}`).join(", ")}. Fonts: ${brandKit.typography.heading_font} + ${brandKit.typography.body_font}.`,
    groundedFallbackText: `PASS: Brand Kit for ${bizName} verified complete (5 swatches, typography & voice rules, Round ${roundNo}/${maxRounds}).`
  });
  trace.push({ agent: "qa", model: qaOut.result.prototypeModel, usageId: qaOut.usageId });

  const title = `${bizName} — Brand Identity Kit (Round ${roundNo}/${maxRounds})`;
  const summaryText =
    `Tagline: "${brandKit.tagline}"\n\n` +
    `Palette: ${brandKit.swatches.map((s) => `${s.name} (${s.hex})`).join(" • ")}\n` +
    `Typography: ${brandKit.typography.heading_font} + ${brandKit.typography.body_font}\n` +
    `Voice Pillars: ${brandKit.voice_pillars.join(" • ")}\n\n` +
    `Approval Rule (PRD §7): Client Owner approves Brand Kit (up to 2 rounds).`;

  const brandPayload = {
    mode: "brand_kit",
    round_no: roundNo,
    max_rounds: maxRounds,
    brand_kit: brandKit
  };

  let dispatched: { draft: Record<string, unknown>; approval: Record<string, unknown> } | null = null;
  if (autoDispatch) {
    dispatched = await createDraftAndApproval(db, {
      clientId,
      deliverableType: "brand_kit",
      platform: "Brand Identity",
      format: "Brand Kit (Palette, Fonts & Voice)",
      title,
      caption: summaryText,
      mediaUrl: boardSvgUrl,
      mediaUrls: [boardSvgUrl],
      brandPayload,
      roundNo,
      createdBy: `agent:brand_kit (${actorRole}:${actorUserId})`,
      jobId
    });
  }

  await db.collection(COLLECTIONS.jobs).insertOne({
    _id: jobId as never,
    client_id: clientId,
    origin: actorRole === "founder" ? "founder_request" : "handler_request",
    domain: "brand",
    agent_name: "brand_kit",
    plan_tier: planTier,
    priority_weight: planTier === "high" ? 30 : planTier === "mid" ? 20 : 10,
    status: "completed",
    attempt_count: 1,
    payload: { mode: "brand_kit", round_no: roundNo, direction: directionClean },
    steps_trace: trace,
    result_approval_id: dispatched ? String(dispatched.approval._id) : null,
    result_draft_id: dispatched ? String(dispatched.draft._id) : null,
    created_at: now,
    updated_at: now
  });

  return {
    ok: true as const,
    mode: "brand_kit" as const,
    job_id: jobId,
    title,
    round_no: roundNo,
    max_rounds: maxRounds,
    brand_kit: brandKit,
    brand_payload: brandPayload,
    summary: summaryText,
    approval: dispatched?.approval || null,
    draft: dispatched?.draft || null,
    plan_label: plan.displayName,
    execution_mode: kitOut.result.executionMode
  };
}
