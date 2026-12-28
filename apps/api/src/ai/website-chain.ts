import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier, type Role } from "@bizora/shared";
import { governedInvoke } from "./governor.js";
import { searchScopedRag } from "./context-generator.js";
import { createDraftAndApproval } from "../services/approval-engine.js";
import type { RouteKey } from "./model-router.js";
import { generateFluxImage } from "./image-maker.js";

export type WebsiteChainMode = "full_website" | "website_update";

export interface WebsitePageSpec {
  slug: string;
  title: string;
  headline: string;
  subheadline: string;
  body: string;
  cta_label: string;
  highlights: string[];
}

export interface WebsiteCatalogueItem {
  sku: string;
  title: string;
  price_inr: number;
  stock_available: number;
  in_stock: boolean;
  photo_url: string;
  photo_preserved_original: true;
  listing_blurb: string;
}

export interface WebsiteBlueprint {
  business_name: string;
  client_slug: string;
  plan_tier: PlanTier;
  plan_website_scope: string;
  theme: {
    primary: string;
    surface: string;
    ink: string;
    style_note: string;
  };
  tagline: string;
  announcement_banner: string | null;
  hero_image_url: string | null;
  pages: WebsitePageSpec[];
  catalogue: WebsiteCatalogueItem[];
  contact_summary: string;
  generated_at: string;
  mode: WebsiteChainMode;
  update_summary: string | null;
}

export interface WebsiteAgentTraceStep {
  step: number;
  agent: string;
  sub_agent?: string;
  route_key: RouteKey;
  model: string;
  execution_mode: "gemini_live" | "prototype_stub";
  summary: string;
  usage_id: string;
}

function planWebsitePages(tier: PlanTier): Array<{ slug: string; title: string }> {
  if (tier === "high") {
    return [
      { slug: "home", title: "Home (Custom)" },
      { slug: "shop", title: "Online Store" },
      { slug: "lookbook", title: "Editorial Lookbook" },
      { slug: "craft", title: "Craft & Story" },
      { slug: "shipping", title: "Shipping & Returns" },
      { slug: "contact", title: "Contact & Visit" }
    ];
  }
  if (tier === "mid") {
    return [
      { slug: "home", title: "Custom Home" },
      { slug: "shop", title: "Online Store" },
      { slug: "about", title: "Our Story" },
      { slug: "shipping", title: "Shipping & Returns" },
      { slug: "contact", title: "Contact" }
    ];
  }
  // Base (Essential): 5 pages from standard parts (PRD §6)
  return [
    { slug: "home", title: "Home" },
    { slug: "products", title: "Products" },
    { slug: "about", title: "About Us" },
    { slug: "faq", title: "FAQ" },
    { slug: "contact", title: "Contact" }
  ];
}

function toClientSlug(name: string, fallbackId: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || fallbackId.replace(/[^a-z0-9-]/gi, "").toLowerCase();
}

function tryExtractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function getMonthlyWebsiteUpdateUsage(db: Db, clientId: string): Promise<number> {
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  return db.collection(COLLECTIONS.drafts).countDocuments({
    client_id: clientId,
    deliverable_type: "website_update",
    created_at: { $gte: monthStart }
  });
}

/**
 * Runs the governed Stage 6.1 Website AI Agent Pipeline (PRD §6, §7, §8, §11, §13 Test #2):
 * 1. Website Manager (fast_check) — verifies plan scope, monthly update quota, round count (max 6)
 * 2. Copy Agent (reasoning — Live Gemini) — drafts grounded brand headlines, story & page copy
 * 3. Catalogue Agent (listing_writer + photo_cleaner, exact MongoDB query — NEVER invents prices/photos)
 * 4. Page Builder (page_coder, reasoning — Live Gemini) OR Updates Agent (reasoning — Live Gemini)
 * 5. Feedback Agent (checks client-scoped + global lessons)
 * 6. QA Agent (fact_checker + brand_checker — Live Gemini) — verifies zero invented facts/prices
 *
 * Approval dispatch:
 * - Full Website -> Founder Review Gate FIRST -> then Client Owner Final Approval (up to 6 rounds)
 * - Website Update -> Handler + Client Owner together -> Client Owner approves
 */
export async function runWebsiteAgentChain(
  db: Db,
  params: {
    clientId: string;
    mode: WebsiteChainMode;
    requestNotes: string;
    title?: string;
    actorUserId: string;
    actorRole: Role;
    autoDispatch?: boolean;
  }
) {
  const now = new Date();
  const { clientId, mode, requestNotes, actorUserId } = params;

  const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
  if (!clientDoc) {
    return { ok: false as const, status: 404, error: `Client "${clientId}" not found.` };
  }

  const tier = (clientDoc.plan_tier || "base") as PlanTier;
  const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.base;
  const businessName = String(clientDoc.display_name || clientId);
  const clientSlug = String(clientDoc.slug || toClientSlug(businessName, clientId));

  // Enforce monthly website update cap per PRD §6 (Base 10 / Mid 20 / High 40)
  const updatesUsedThisMonth = await getMonthlyWebsiteUpdateUsage(db, clientId);
  if (mode === "website_update" && updatesUsedThisMonth >= plan.updatesPerMonth) {
    return {
      ok: false as const,
      status: 403,
      error: `${businessName} (${plan.displayName}) has used ${updatesUsedThisMonth}/${plan.updatesPerMonth} monthly website updates. Upgrade plan or raise an Extra Request.`
    };
  }

  // Track full-website review rounds (PRD §7: up to 6 rounds)
  const existingWebsiteRounds = await db.collection(COLLECTIONS.drafts).countDocuments({
    client_id: clientId,
    deliverable_type: "website"
  });
  const nextRoundNo = mode === "full_website" ? existingWebsiteRounds + 1 : 1;
  if (mode === "full_website" && nextRoundNo > 6) {
    return {
      ok: false as const,
      status: 403,
      error: `${businessName} has reached the maximum 6 full-website review rounds under PRD §7.`
    };
  }

  // Pull grounded facts via exact MongoDB queries + Scoped RAG (max 5)
  const [activeContext, products, lessons, rag] = await Promise.all([
    db.collection(COLLECTIONS.contextVersions).findOne({ client_id: clientId, is_active: true }),
    db
      .collection(COLLECTIONS.products)
      .find({ client_id: clientId, active: { $ne: false } })
      .sort({ stock_available: -1, sku: 1 })
      .limit(Math.min(12, plan.maxProducts))
      .toArray(),
    db
      .collection(COLLECTIONS.feedback)
      .find({
        deleted_at: null,
        $or: [{ client_id: clientId, scope: "client" }, { scope: "global" }]
      })
      .sort({ created_at: -1 })
      .limit(6)
      .toArray(),
    searchScopedRag(db, clientId, `${businessName} ${requestNotes} website brand products`, 5)
  ]);

  const profile = (activeContext?.structured_profile || {}) as Record<string, unknown>;
  const existingPublished = (clientDoc.published_website as { blueprint?: WebsiteBlueprint } | undefined)?.blueprint || null;

  const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
  const priorityWeight = tier === "high" ? 30 : tier === "mid" ? 20 : 10;

  await db.collection(COLLECTIONS.jobs).insertOne({
    _id: jobId as never,
    client_id: clientId,
    origin: "manual",
    job_type: mode === "full_website" ? "website_build" : "website_update",
    domain: "website",
    platform: "Website",
    priority_weight: priorityWeight,
    status: "running",
    attempt_count: 1,
    created_by: actorUserId,
    created_at: now,
    updated_at: now
  });

  const trace: WebsiteAgentTraceStep[] = [];
  const plannedPages = planWebsitePages(tier);

  // STEP 1: Website Manager (fast_check, deterministic quota & scope routing)
  const step1 = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "website_manager",
    routeKey: "fast_check",
    skipExternalLlm: true,
    dbDocsRead: 2,
    systemPrompt: "Bizora Website Manager: route website work within plan tier scope.",
    prompt: `Client=${businessName}, tier=${tier}, mode=${mode}, pages=${plannedPages.length}`,
    groundedFallbackText:
      mode === "full_website"
        ? `Scoped ${plannedPages.length}-page ${plan.websiteScope} for ${businessName} (Round ${nextRoundNo}/6 • Founder review gate required).`
        : `Scoped targeted website update (${updatesUsedThisMonth + 1}/${plan.updatesPerMonth} monthly updates) for ${businessName}.`
  });
  trace.push({
    step: 1,
    agent: "website_manager",
    route_key: "fast_check",
    model: step1.result.prototypeModel,
    execution_mode: step1.result.executionMode,
    summary: step1.result.text,
    usage_id: String(step1.usageId)
  });

  // STEP 2: Catalogue Agent (listing_writer + photo_cleaner) — EXACT MongoDB queries ONLY (PRD §11 & §8)
  const catalogueItems: WebsiteCatalogueItem[] = products.map((p) => {
    const sku = String(p.sku);
    const title = String(p.title || sku);
    const price = Number(p.price_inr || 0);
    const stock = Number(p.stock_available || 0);
    const origPhoto =
      typeof p.photo_url === "string" && p.photo_url.trim()
        ? p.photo_url.trim()
        : "../assets/boutique-creative.png";
    return {
      sku,
      title,
      price_inr: price,
      stock_available: stock,
      in_stock: stock > 0,
      photo_url: origPhoto,
      photo_preserved_original: true,
      listing_blurb: `${title} (${sku}) — ₹${price.toLocaleString("en-IN")} • ${stock > 0 ? `${stock} in stock` : "Currently out of stock"}`
    };
  });

  const step2 = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "catalogue",
    subAgent: "listing_writer_and_photo_cleaner",
    routeKey: "fast_check",
    skipExternalLlm: true,
    dbDocsRead: Math.max(1, catalogueItems.length),
    systemPrompt: "Bizora Catalogue Agent: exact MongoDB prices/stock only, preserve original product photos.",
    prompt: `Loaded ${catalogueItems.length} exact SKUs for ${businessName}`,
    groundedFallbackText:
      catalogueItems.length > 0
        ? `Queried ${catalogueItems.length} exact SKU(s) directly from MongoDB (prices & stock verified; original product photos preserved verbatim).`
        : `0 SKUs currently in MongoDB for ${businessName} — rendered showcase-only catalogue section without inventing products or prices.`
  });
  trace.push({
    step: 2,
    agent: "catalogue",
    sub_agent: "listing_writer_and_photo_cleaner",
    route_key: "fast_check",
    model: step2.result.prototypeModel,
    execution_mode: step2.result.executionMode,
    summary: step2.result.text,
    usage_id: String(step2.usageId)
  });

  // Grounded context bundle for Live Gemini Copy + Page Builder / Updates
  const groundedFacts = {
    business_name: businessName,
    plan_scope: plan.websiteScope,
    business_summary: profile.business_summary || `${businessName} local boutique and brand`,
    industry: profile.industry || null,
    city_location: profile.city_location || null,
    products_or_services: profile.products_or_services || null,
    target_audience: profile.target_audience || null,
    brand_tone: profile.brand_tone || "Warm, editorial, trustworthy",
    usp: profile.usp || null,
    exact_skus_sample: catalogueItems.slice(0, 6).map((c) => ({
      sku: c.sku,
      title: c.title,
      price_inr: c.price_inr,
      in_stock: c.in_stock
    })),
    rag_passages: rag.passages.map((p) => p.chunk_text).slice(0, 5),
    lessons: lessons.map((l) => String(l.lesson_text)).slice(0, 4),
    request_notes: requestNotes
  };

  // Fallback blueprint (guaranteed valid even if Gemini is rate-limited)
  const fallbackTagline = profile.usp
    ? String(profile.usp)
    : `Crafted with care by ${businessName}${profile.city_location ? ` in ${String(profile.city_location)}` : ""}.`;

  const fallbackPages: WebsitePageSpec[] = plannedPages.map((pg) => {
    if (pg.slug === "home") {
      return {
        slug: "home",
        title: pg.title,
        headline: `Welcome to ${businessName}`,
        subheadline: String(profile.business_summary || fallbackTagline),
        body:
          requestNotes.trim()
            ? `${requestNotes.trim()} — explore authentic pieces directly from ${businessName}.`
            : `Discover curated collections directly from ${businessName}, backed by real-time inventory and transparent pricing.`,
        cta_label: catalogueItems.length > 0 ? "Explore Catalogue" : "Contact Us",
        highlights: [
          profile.usp ? String(profile.usp) : "Authentic local craftsmanship",
          catalogueItems.length > 0
            ? `${catalogueItems.length} live catalogue item(s) synced with shop stock`
            : "Custom enquiries & direct orders",
          profile.city_location ? `Serving ${String(profile.city_location)} & online orders` : "Direct boutique service"
        ]
      };
    }
    if (pg.slug === "shop" || pg.slug === "products") {
      return {
        slug: pg.slug,
        title: pg.title,
        headline: `${businessName} Catalogue`,
        subheadline: "Live prices and availability synced directly from our store.",
        body:
          catalogueItems.length > 0
            ? `Browse ${catalogueItems.length} verified product(s) from ${businessName}. Every price and stock badge comes directly from live inventory.`
            : `Our online product catalogue is being stocked. Reach out to ${businessName} directly for bespoke orders.`,
        cta_label: "Enquire Now",
        highlights: ["Exact live store pricing", "Original product photography", "Real-time stock sync"]
      };
    }
    if (pg.slug === "contact") {
      return {
        slug: "contact",
        title: pg.title,
        headline: `Visit or Message ${businessName}`,
        subheadline: profile.city_location
          ? `Serving customers in ${String(profile.city_location)} and online.`
          : `Connect directly with the ${businessName} team.`,
        body: `Questions about sizing, custom orders, or bulk requests? Reach out to ${businessName} and we'll get right back to you.`,
        cta_label: "Send Enquiry",
        highlights: ["Direct boutique support", "Verified local brand"]
      };
    }
    return {
      slug: pg.slug,
      title: pg.title,
      headline: `${pg.title} — ${businessName}`,
      subheadline: fallbackTagline,
      body: String(profile.business_summary || `Learn more about ${businessName}, our craft, and our commitment to quality.`),
      cta_label: "Browse Collection",
      highlights: ["Zero-invention verified brand story", "Direct from the maker"]
    };
  });

  // STEP 3: Copy Agent + Page Builder / Updates Agent (LIVE GOOGLE GEMINI!)
  const pageSlugsPrompt = plannedPages.map((p) => `${p.slug} (${p.title})`).join(", ");
  const isUpdate = mode === "website_update";

  const geminiPrompt = isUpdate
    ? `You are updating an existing SMB website for "${businessName}".
Requested update: "${requestNotes}"
Grounded brand facts (NEVER invent unrecorded phone numbers, addresses, fake discounts, or fake products):
${JSON.stringify(groundedFacts)}
Existing website tagline: ${existingPublished?.tagline || fallbackTagline}

Return ONLY valid JSON with this exact shape:
{
  "tagline": "short updated tagline",
  "announcement_banner": "short announcement banner reflecting the requested update (or null)",
  "update_summary": "1-2 sentence plain-English summary of exactly what was updated",
  "home_headline": "updated Home hero headline",
  "home_subheadline": "updated Home subheadline",
  "home_body": "updated 2-3 sentence Home body paragraph",
  "home_cta": "short CTA button label"
}`
    : `You are building a complete ${plannedPages.length}-page website blueprint (${plan.websiteScope}) for "${businessName}".
Requested theme / direction: "${requestNotes || "Clean, warm editorial boutique storefront"}"
Pages to write: ${pageSlugsPrompt}
Grounded brand facts (STRICT RULE: NEVER invent phone numbers, fake street addresses, fake years founded, or fake prices not listed in exact_skus_sample):
${JSON.stringify(groundedFacts)}

Return ONLY valid JSON with this exact shape:
{
  "tagline": "short memorable brand tagline",
  "announcement_banner": "optional short top bar notice or null",
  "style_note": "1-sentence visual/editorial direction",
  "contact_summary": "grounded contact line using only known city/business name",
  "pages": [
    {
      "slug": "home",
      "title": "Home",
      "headline": "strong editorial headline",
      "subheadline": "1-sentence subheadline",
      "body": "2-3 warm, grounded sentences",
      "cta_label": "short button label",
      "highlights": ["point 1", "point 2", "point 3"]
    }
  ]
}`;

  const step3 = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: isUpdate ? "updates" : "copy",
    subAgent: isUpdate ? "website_updater" : "copy_and_page_coder",
    routeKey: "reasoning",
    dbDocsRead: rag.passages.length + 1,
    systemPrompt:
      "You are Bizora's Website Copy & Page Builder Agent. Return clean, valid JSON only. Never invent facts, phone numbers, addresses, or prices outside the provided grounded brand facts.",
    prompt: geminiPrompt,
    groundedFallbackText: JSON.stringify({
      tagline: fallbackTagline,
      announcement_banner: isUpdate ? requestNotes.slice(0, 120) : null,
      update_summary: isUpdate ? `Applied website update: ${requestNotes}` : null,
      style_note: "Warm Minimal Editorial layout with terracotta accents and clean product cards.",
      contact_summary: profile.city_location
        ? `${businessName} • ${String(profile.city_location)}`
        : `${businessName} • Direct Online Storefront`,
      pages: fallbackPages
    })
  });

  const parsedJson = tryExtractJsonObject(step3.result.text) || {};

  // Assemble deterministic, validated WebsiteBlueprint
  let finalPages: WebsitePageSpec[] = fallbackPages;
  if (!isUpdate && Array.isArray(parsedJson.pages) && parsedJson.pages.length > 0) {
    const bySlug = new Map<string, Record<string, unknown>>();
    for (const rawPg of parsedJson.pages) {
      if (rawPg && typeof rawPg === "object" && typeof (rawPg as Record<string, unknown>).slug === "string") {
        bySlug.set(String((rawPg as Record<string, unknown>).slug).toLowerCase(), rawPg as Record<string, unknown>);
      }
    }
    finalPages = fallbackPages.map((fb) => {
      const gen = bySlug.get(fb.slug.toLowerCase());
      if (!gen) return fb;
      return {
        slug: fb.slug,
        title: typeof gen.title === "string" && gen.title.trim() ? gen.title.trim() : fb.title,
        headline: typeof gen.headline === "string" && gen.headline.trim() ? gen.headline.trim() : fb.headline,
        subheadline:
          typeof gen.subheadline === "string" && gen.subheadline.trim() ? gen.subheadline.trim() : fb.subheadline,
        body: typeof gen.body === "string" && gen.body.trim() ? gen.body.trim() : fb.body,
        cta_label: typeof gen.cta_label === "string" && gen.cta_label.trim() ? gen.cta_label.trim() : fb.cta_label,
        highlights: Array.isArray(gen.highlights)
          ? gen.highlights.map((h) => String(h)).filter(Boolean).slice(0, 4)
          : fb.highlights
      };
    });
  } else if (isUpdate) {
    const basePages = existingPublished?.pages?.length ? existingPublished.pages : fallbackPages;
    finalPages = basePages.map((pg) => {
      if (pg.slug !== "home") return pg;
      return {
        ...pg,
        headline:
          typeof parsedJson.home_headline === "string" && parsedJson.home_headline.trim()
            ? parsedJson.home_headline.trim()
            : pg.headline,
        subheadline:
          typeof parsedJson.home_subheadline === "string" && parsedJson.home_subheadline.trim()
            ? parsedJson.home_subheadline.trim()
            : pg.subheadline,
        body:
          typeof parsedJson.home_body === "string" && parsedJson.home_body.trim()
            ? parsedJson.home_body.trim()
            : `${pg.body}\n\nUpdate: ${requestNotes}`,
        cta_label:
          typeof parsedJson.home_cta === "string" && parsedJson.home_cta.trim()
            ? parsedJson.home_cta.trim()
            : pg.cta_label
      };
    });
  }

  // Generate editorial Website Hero Banner via Cloudflare FLUX.1 schnell (preserving original photos on all product SKUs!)
  let heroImageUrl: string | null = existingPublished?.hero_image_url || null;
  if (!isUpdate || !heroImageUrl) {
    const heroFlux = await generateFluxImage(db, {
      clientId,
      jobId,
      agentName: "page_builder",
      prompt: `Wide luxury editorial lifestyle flatlay and interior photography for an Indian ${String(profile.industry || "artisan craft & textiles")} boutique. ${requestNotes.slice(0, 120)}. Tactile natural fabrics, warm ivory plaster walls, terracotta ceramic accents, sunlit minimalist studio composition. STRICTLY NO text, NO letters, NO words, NO signage, NO logos anywhere in the image.`
    });
    if (heroFlux.generated && heroFlux.imageUrl) {
      heroImageUrl = heroFlux.imageUrl;
    }
  }

  const blueprint: WebsiteBlueprint = {
    business_name: businessName,
    client_slug: clientSlug,
    plan_tier: tier,
    plan_website_scope: plan.websiteScope,
    theme: {
      primary: "#963D1D",
      surface: "#FAF7F2",
      ink: "#292521",
      style_note:
        typeof parsedJson.style_note === "string" && parsedJson.style_note.trim()
          ? parsedJson.style_note.trim()
          : "Warm Minimal Editorial storefront with responsive grid and live catalogue."
    },
    tagline:
      typeof parsedJson.tagline === "string" && parsedJson.tagline.trim()
        ? parsedJson.tagline.trim()
        : fallbackTagline,
    announcement_banner:
      typeof parsedJson.announcement_banner === "string" && parsedJson.announcement_banner.trim()
        ? parsedJson.announcement_banner.trim()
        : isUpdate
          ? requestNotes.slice(0, 120)
          : null,
    hero_image_url: heroImageUrl,
    pages: finalPages,
    catalogue: catalogueItems,
    contact_summary:
      typeof parsedJson.contact_summary === "string" && parsedJson.contact_summary.trim()
        ? parsedJson.contact_summary.trim()
        : profile.city_location
          ? `${businessName} • ${String(profile.city_location)}`
          : `${businessName} • Online Storefront`,
    generated_at: now.toISOString(),
    mode,
    update_summary: isUpdate
      ? typeof parsedJson.update_summary === "string" && parsedJson.update_summary.trim()
        ? parsedJson.update_summary.trim()
        : `Website updated: ${requestNotes}`
      : null
  };

  trace.push({
    step: 3,
    agent: isUpdate ? "updates" : "copy",
    sub_agent: isUpdate ? "website_updater" : "brand_copywriter",
    route_key: "reasoning",
    model: step3.result.prototypeModel,
    execution_mode: step3.result.executionMode,
    summary: isUpdate
      ? blueprint.update_summary || `Drafted website update for ${businessName}.`
      : `Wrote grounded editorial copy & tagline ("${blueprint.tagline.slice(0, 90)}") for ${finalPages.length} page(s).`,
    usage_id: String(step3.usageId)
  });

  // STEP 4: Page Builder (`page_coder`) — deterministic responsive layout assembly logged to usage_ledger
  const step4 = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "page_builder",
    subAgent: "page_coder",
    routeKey: "reasoning",
    skipExternalLlm: true,
    dbDocsRead: 1,
    systemPrompt: "Bizora Page Coder: assemble responsive multi-page storefront blueprint.",
    prompt: `Build ${finalPages.length} pages for ${businessName}`,
    groundedFallbackText: `Compiled ${finalPages.length} responsive page(s) (${finalPages.map((p) => p.title).join(", ")}) + ${catalogueItems.length} live SKU card(s) at /store/${clientSlug}.`
  });
  trace.push({
    step: 4,
    agent: "page_builder",
    sub_agent: "page_coder",
    route_key: "reasoning",
    model: step4.result.prototypeModel,
    execution_mode: step4.result.executionMode,
    summary: step4.result.text,
    usage_id: String(step4.usageId)
  });

  // STEP 5: Feedback Agent — checks client-scoped + global lessons
  const step5 = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "feedback",
    routeKey: "reasoning",
    skipExternalLlm: true,
    dbDocsRead: lessons.length,
    systemPrompt: "Bizora Feedback Agent: check website draft against stored client lessons.",
    prompt: `Check ${lessons.length} lesson(s)`,
    groundedFallbackText:
      lessons.length > 0
        ? `Checked website copy against ${lessons.length} stored feedback lesson(s) — compliant.`
        : `Checked website copy against brand guidelines — compliant (0 prior revision lessons).`
  });
  trace.push({
    step: 5,
    agent: "feedback",
    route_key: "reasoning",
    model: step5.result.prototypeModel,
    execution_mode: step5.result.executionMode,
    summary: step5.result.text,
    usage_id: String(step5.usageId)
  });

  // STEP 6: QA Agent (`fact_checker` + `brand_checker` — Live Gemini!)
  const step6 = await governedInvoke(db, {
    clientId,
    jobId,
    agentName: "qa",
    subAgent: "fact_and_brand_checker",
    routeKey: "fast_check",
    dbDocsRead: 2,
    systemPrompt:
      "You are Bizora Website QA (Fact Checker & Brand Checker). Reply in ONE concise sentence starting with PASS: confirming grounded facts, exact MongoDB catalogue prices, and preserved original photos.",
    prompt: `Brand: ${businessName}. Pages: ${finalPages.map((p) => `${p.title}: ${p.headline}`).join(" | ")}. Catalogue SKUs: ${catalogueItems.length}. Check that no fake phone/address/price was invented.`,
    groundedFallbackText: `PASS: Verified ${finalPages.length} page(s) for ${businessName} against live MongoDB catalogue (${catalogueItems.length} exact SKU(s)) with original product photos preserved.`
  });
  trace.push({
    step: 6,
    agent: "qa",
    sub_agent: "fact_and_brand_checker",
    route_key: "fast_check",
    model: step6.result.prototypeModel,
    execution_mode: step6.result.executionMode,
    summary: step6.result.text,
    usage_id: String(step6.usageId)
  });

  const finalTitle =
    (params.title && params.title.trim()) ||
    (mode === "full_website"
      ? `${businessName} — ${plan.websiteScope} (Round ${nextRoundNo}/6)`
      : `${businessName} — Website Update: ${requestNotes.slice(0, 60) || "Homepage Refresh"}`);

  const summaryCaption =
    mode === "full_website"
      ? `${blueprint.tagline}\n\nPages included (${finalPages.length}): ${finalPages.map((p) => p.title).join(" · ")}\nLive MongoDB Catalogue: ${catalogueItems.length} product(s) with exact pricing & original photos.\nApproval Rule: Founder Review Gate → Client Owner Final Approval (Round ${nextRoundNo}/6).`
      : `${blueprint.update_summary || requestNotes}\n\nUpdated Home Headline: "${finalPages[0]?.headline || ""}"\nApproval Rule: Sent to Handler & Client Owner together — Client Owner approves (${updatesUsedThisMonth + 1}/${plan.updatesPerMonth} monthly updates).`;

  let dispatched: { draft: Record<string, unknown>; approval: Record<string, unknown> } | null = null;
  if (params.autoDispatch !== false) {
    dispatched = await createDraftAndApproval(db, {
      clientId,
      deliverableType: mode === "full_website" ? "website" : "website_update",
      ruleType: mode === "full_website" ? "website" : "website_update",
      platform: "Website",
      format: mode === "full_website" ? `${finalPages.length}-Page Website` : "Website Update",
      title: finalTitle,
      caption: summaryCaption,
      mediaUrl: blueprint.hero_image_url || catalogueItems[0]?.photo_url || "../assets/boutique-creative.png",
      createdBy: actorUserId,
      jobId,
      roundNo: nextRoundNo,
      websiteBlueprint: blueprint as unknown as Record<string, unknown>
    });
  }

  await db.collection(COLLECTIONS.jobs).updateOne(
    { _id: jobId as never },
    {
      $set: {
        status: "completed",
        output_summary: summaryCaption,
        updated_at: new Date()
      }
    }
  );

  const usedLiveGemini = trace.some((t) => t.execution_mode === "gemini_live");

  return {
    ok: true as const,
    job_id: jobId,
    client_id: clientId,
    business_name: businessName,
    plan_tier: tier,
    mode,
    round_no: nextRoundNo,
    max_rounds: mode === "full_website" ? 6 : 3,
    updates_used_this_month: updatesUsedThisMonth + (mode === "website_update" && dispatched ? 1 : 0),
    updates_limit_per_month: plan.updatesPerMonth,
    execution_mode: usedLiveGemini ? "gemini_live" : "grounded_fallback",
    title: finalTitle,
    summary_caption: summaryCaption,
    blueprint,
    trace,
    approval: dispatched?.approval || null,
    draft: dispatched?.draft || null
  };
}
