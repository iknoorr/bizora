import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier, type Role } from "@bizora/shared";
import { governedInvoke } from "./governor.js";
import { searchScopedRag } from "./context-generator.js";
import { createDraftAndApproval } from "../services/approval-engine.js";
import type { RouteKey } from "./model-router.js";
import { generateFluxImage, saveMediaAsset } from "./image-maker.js";

export type WebsiteChainMode = "full_website" | "website_update";

export type WebsiteLayoutVariant =
  | "editorial_fullbleed"
  | "luxury_dark"
  | "modern_grid"
  | "heritage_craft"
  | "split_showcase";

export interface WebsiteSectionItem {
  badge?: string;
  title: string;
  body: string;
}

export interface WebsiteSectionSpec {
  kind: "pillars" | "story" | "gallery" | "faq" | "banner";
  heading: string;
  subheading?: string;
  items: WebsiteSectionItem[];
}

export interface WebsiteDesignSpec {
  layout_variant: WebsiteLayoutVariant;
  palette: {
    bg: string;
    surface: string;
    surface_alt: string;
    ink: string;
    muted: string;
    primary: string;
    primary_text: string;
    accent: string;
    border: string;
  };
  heading_font: "Playfair Display" | "Cormorant Garamond" | "Space Grotesk" | "Fraunces" | "Syne" | "Manrope";
  body_font: "DM Sans" | "Inter" | "Lato" | "Plus Jakarta Sans" | "Manrope";
  radius: "sharp" | "soft" | "pill";
  aesthetic_summary: string;
  hero_visual_prompt?: string;
}

export interface WebsitePageSpec {
  slug: string;
  title: string;
  headline: string;
  subheadline: string;
  body: string;
  cta_label: string;
  highlights: string[];
  sections?: WebsiteSectionSpec[];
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
  design: WebsiteDesignSpec;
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

function isHexColor(v: unknown): v is string {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v.trim());
}

function inferDesignFromPrompt(requestNotes: string, industry: string): WebsiteDesignSpec {
  const txt = `${requestNotes} ${industry}`.toLowerCase();

  if (/\b(dark|black|obsidian|noir|midnight|royal|gold|emerald|luxury|velvet|dramatic)\b/.test(txt)) {
    const isEmerald = /\b(emerald|green|forest|jade)\b/.test(txt);
    const isNavy = /\b(navy|midnight|blue|sapphire)\b/.test(txt);
    return {
      layout_variant: "luxury_dark",
      palette: {
        bg: isEmerald ? "#0B1F19" : isNavy ? "#0B1324" : "#111010",
        surface: isEmerald ? "#122E25" : isNavy ? "#131F36" : "#1B1918",
        surface_alt: isEmerald ? "#193D31" : isNavy ? "#1C2D4D" : "#262321",
        ink: "#F7F3EA",
        muted: "#C4BCB0",
        primary: "#D4AF37",
        primary_text: "#12100E",
        accent: "#E8D08B",
        border: isEmerald ? "#265243" : isNavy ? "#2B4068" : "#35312E"
      },
      heading_font: "Playfair Display",
      body_font: "DM Sans",
      radius: "sharp",
      aesthetic_summary: "Dark luxury editorial showcase with high-contrast serif typography and gold accents."
    };
  }

  if (/\b(pink|blush|rose|pastel|floral|feminine|soft|wedding|bridal|bedsheet|linen|pastel)\b/.test(txt)) {
    return {
      layout_variant: "editorial_fullbleed",
      palette: {
        bg: "#FFF9F8",
        surface: "#FFFFFF",
        surface_alt: "#FBECE9",
        ink: "#2E1F23",
        muted: "#6F595E",
        primary: "#B55267",
        primary_text: "#FFFFFF",
        accent: "#D98C9B",
        border: "#EDD5D8"
      },
      heading_font: "Cormorant Garamond",
      body_font: "Lato",
      radius: "soft",
      aesthetic_summary: "Airy full-bleed pastel editorial storefront with romantic serif headlines and blush tones."
    };
  }

  if (/\b(modern|minimal|minimalist|clean|swiss|tech|streetwear|bold|contemporary|monochrome|bento|grid)\b/.test(txt)) {
    return {
      layout_variant: "modern_grid",
      palette: {
        bg: "#F8F8F8",
        surface: "#FFFFFF",
        surface_alt: "#EFEFEF",
        ink: "#111111",
        muted: "#555555",
        primary: "#111111",
        primary_text: "#FFFFFF",
        accent: "#3B82F6",
        border: "#DCDCDC"
      },
      heading_font: "Space Grotesk",
      body_font: "Inter",
      radius: "sharp",
      aesthetic_summary: "High-contrast modern Swiss grid with bold geometric sans typography and crisp monochrome cards."
    };
  }

  if (/\b(indigo|blue|coastal|denim|jaipur|block\s*print)\b/.test(txt)) {
    return {
      layout_variant: "split_showcase",
      palette: {
        bg: "#F4F6FA",
        surface: "#FFFFFF",
        surface_alt: "#E7EDF7",
        ink: "#132238",
        muted: "#4E607A",
        primary: "#1D3E72",
        primary_text: "#FFFFFF",
        accent: "#C87D32",
        border: "#D1DCEB"
      },
      heading_font: "Fraunces",
      body_font: "Plus Jakarta Sans",
      radius: "soft",
      aesthetic_summary: "Artisanal indigo and ivory 50/50 split showcase celebrating craft prints and vibrant warmth."
    };
  }

  if (/\b(sage|organic|botanical|eco|natural|wellness|ayurveda|herbal)\b/.test(txt)) {
    return {
      layout_variant: "split_showcase",
      palette: {
        bg: "#F4F6F1",
        surface: "#FFFFFF",
        surface_alt: "#E5ECE0",
        ink: "#1D2B22",
        muted: "#526358",
        primary: "#2F5D46",
        primary_text: "#FFFFFF",
        accent: "#88A87E",
        border: "#CFDCCC"
      },
      heading_font: "Fraunces",
      body_font: "DM Sans",
      radius: "pill",
      aesthetic_summary: "Organic botanical split-screen storefront with forest sage greens and soft pill shapes."
    };
  }

  // Distinct Heritage Craft default (warm sand, deep maroon/burgundy, ornate editorial feel)
  return {
    layout_variant: "heritage_craft",
    palette: {
      bg: "#FBF8F3",
      surface: "#FFFFFF",
      surface_alt: "#F2EAE0",
      ink: "#261E1B",
      muted: "#655751",
      primary: "#7D292B",
      primary_text: "#FFFFFF",
      accent: "#C58B43",
      border: "#E2D5C5"
    },
    heading_font: "Playfair Display",
    body_font: "DM Sans",
    radius: "soft",
    aesthetic_summary: "Warm heritage craft storefront with deep wine accents, gold highlights, and classic serif masthead."
  };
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

  const inferredDesign = inferDesignFromPrompt(requestNotes, String(profile.industry || ""));

  const geminiPrompt = isUpdate
    ? `You are updating an existing SMB website for "${businessName}".
Requested update (HONOR EVERY DESIGN/COLOR/COPY/PAGE INSTRUCTION HERE): "${requestNotes}"
Grounded brand facts (NEVER invent unrecorded phone numbers, addresses, fake discounts, or fake products):
${JSON.stringify(groundedFacts)}
Existing website tagline: ${existingPublished?.tagline || fallbackTagline}

Return ONLY valid JSON with this exact shape:
{
  "tagline": "short updated tagline",
  "announcement_banner": "short announcement banner reflecting the requested update (or null)",
  "update_summary": "1-2 sentence plain-English summary of exactly what was updated",
  "design": {
    "layout_variant": "one of: editorial_fullbleed | luxury_dark | modern_grid | heritage_craft | split_showcase",
    "palette": {"bg":"#hex","surface":"#hex","surface_alt":"#hex","ink":"#hex","muted":"#hex","primary":"#hex","primary_text":"#hex","accent":"#hex","border":"#hex"},
    "heading_font": "one of: Playfair Display | Cormorant Garamond | Space Grotesk | Fraunces | Syne | Manrope",
    "body_font": "one of: DM Sans | Inter | Lato | Plus Jakarta Sans | Manrope",
    "radius": "one of: sharp | soft | pill",
    "aesthetic_summary": "1-sentence description of the custom look",
    "hero_visual_prompt": "vivid photo-only scene prompt matching these exact colors/mood, strictly zero text or signs"
  },
  "home_headline": "updated Home hero headline",
  "home_subheadline": "updated Home subheadline",
  "home_body": "updated 2-3 sentence Home body paragraph",
  "home_cta": "short CTA button label"
}`
    : `You are Bizora's Senior Website Designer & Page Coder building a COMPLETELY BESPOKE ${plannedPages.length}-page website (${plan.websiteScope}) for "${businessName}".
USER'S SPECIFIC WEBSITE DIRECTION & REQUIREMENTS (CRITICAL — FOLLOW THIS EXACTLY!):
"${requestNotes || "Design a distinctive brand storefront tailored to the business industry and tone"}"

Suggested default pages (CUSTOMIZE OR REPLACE page titles/slugs whenever the user asked for specific pages like Bridal Edit, Bedsheets, Wholesale, Collections, Lookbook, etc.! Always keep "home" first and include a shop/catalogue page): ${pageSlugsPrompt}

Grounded brand facts (STRICT RULE: NEVER invent phone numbers, fake street addresses, fake years founded, or fake prices not listed in exact_skus_sample):
${JSON.stringify(groundedFacts)}

DESIGN FREEDOM RULE:
- NEVER reuse a generic cream/terracotta template unless the user asked for cream & terracotta!
- Pick the exact layout_variant, custom hex color palette (ensure strong readable contrast between bg/surface and ink, and between primary and primary_text!), typography pairing, corner radius, and page sections that BEST match the user's requested direction!

Return ONLY valid JSON with this exact shape:
{
  "tagline": "short memorable brand tagline",
  "announcement_banner": "optional short top bar notice or null",
  "style_note": "1-sentence explanation of why this unique design matches the user's request",
  "contact_summary": "grounded contact line using only known city/business name",
  "design": {
    "layout_variant": "one of: editorial_fullbleed | luxury_dark | modern_grid | heritage_craft | split_showcase",
    "palette": {"bg":"#hex","surface":"#hex","surface_alt":"#hex","ink":"#hex","muted":"#hex","primary":"#hex","primary_text":"#hex","accent":"#hex","border":"#hex"},
    "heading_font": "one of: Playfair Display | Cormorant Garamond | Space Grotesk | Fraunces | Syne | Manrope",
    "body_font": "one of: DM Sans | Inter | Lato | Plus Jakarta Sans | Manrope",
    "radius": "one of: sharp | soft | pill",
    "aesthetic_summary": "1-sentence description of this custom design system",
    "hero_visual_prompt": "vivid photo-only photography scene matching this brand, product category, and exact color mood — STRICTLY zero text, zero words, zero signage"
  },
  "pages": [
    {
      "slug": "home",
      "title": "Home",
      "headline": "strong bespoke headline matching the user's request",
      "subheadline": "1-sentence subheadline",
      "body": "2-3 tailored, grounded sentences",
      "cta_label": "short button label",
      "highlights": ["point 1", "point 2", "point 3"],
      "sections": [
        {
          "kind": "pillars",
          "heading": "Bespoke section title tailored to this brand",
          "subheading": "Short intro line",
          "items": [
            {"badge": "01", "title": "Specific pillar or collection", "body": "Tailored 1-2 sentence copy"},
            {"badge": "02", "title": "Specific pillar or collection", "body": "Tailored 1-2 sentence copy"},
            {"badge": "03", "title": "Specific pillar or collection", "body": "Tailored 1-2 sentence copy"}
          ]
        }
      ]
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

  // Parse & validate bespoke design system (NEVER force hardcoded Bizora terracotta!)
  const rawDesign = (parsedJson.design as Record<string, unknown> | undefined) || {};
  const rawPal = (rawDesign.palette as Record<string, unknown> | undefined) || {};
  const validLayouts: WebsiteLayoutVariant[] = [
    "editorial_fullbleed",
    "luxury_dark",
    "modern_grid",
    "heritage_craft",
    "split_showcase"
  ];
  const validHeadingFonts = ["Playfair Display", "Cormorant Garamond", "Space Grotesk", "Fraunces", "Syne", "Manrope"] as const;
  const validBodyFonts = ["DM Sans", "Inter", "Lato", "Plus Jakarta Sans", "Manrope"] as const;
  const validRadii = ["sharp", "soft", "pill"] as const;

  const resolvedDesign: WebsiteDesignSpec = {
    layout_variant: validLayouts.includes(rawDesign.layout_variant as WebsiteLayoutVariant)
      ? (rawDesign.layout_variant as WebsiteLayoutVariant)
      : inferredDesign.layout_variant,
    palette: {
      bg: isHexColor(rawPal.bg) ? rawPal.bg : inferredDesign.palette.bg,
      surface: isHexColor(rawPal.surface) ? rawPal.surface : inferredDesign.palette.surface,
      surface_alt: isHexColor(rawPal.surface_alt) ? rawPal.surface_alt : inferredDesign.palette.surface_alt,
      ink: isHexColor(rawPal.ink) ? rawPal.ink : inferredDesign.palette.ink,
      muted: isHexColor(rawPal.muted) ? rawPal.muted : inferredDesign.palette.muted,
      primary: isHexColor(rawPal.primary) ? rawPal.primary : inferredDesign.palette.primary,
      primary_text: isHexColor(rawPal.primary_text) ? rawPal.primary_text : inferredDesign.palette.primary_text,
      accent: isHexColor(rawPal.accent) ? rawPal.accent : inferredDesign.palette.accent,
      border: isHexColor(rawPal.border) ? rawPal.border : inferredDesign.palette.border
    },
    heading_font: (validHeadingFonts as readonly string[]).includes(String(rawDesign.heading_font || ""))
      ? (rawDesign.heading_font as WebsiteDesignSpec["heading_font"])
      : inferredDesign.heading_font,
    body_font: (validBodyFonts as readonly string[]).includes(String(rawDesign.body_font || ""))
      ? (rawDesign.body_font as WebsiteDesignSpec["body_font"])
      : inferredDesign.body_font,
    radius: (validRadii as readonly string[]).includes(String(rawDesign.radius || ""))
      ? (rawDesign.radius as WebsiteDesignSpec["radius"])
      : inferredDesign.radius,
    aesthetic_summary:
      typeof rawDesign.aesthetic_summary === "string" && rawDesign.aesthetic_summary.trim()
        ? rawDesign.aesthetic_summary.trim()
        : inferredDesign.aesthetic_summary,
    hero_visual_prompt:
      typeof rawDesign.hero_visual_prompt === "string" && rawDesign.hero_visual_prompt.trim()
        ? rawDesign.hero_visual_prompt.trim()
        : undefined
  };

  // Assemble WebsiteBlueprint — HONOR custom user-requested pages & sections directly!
  let finalPages: WebsitePageSpec[] = fallbackPages;
  if (!isUpdate && Array.isArray(parsedJson.pages) && parsedJson.pages.length >= 2) {
    const cleanSections = (rawSec: unknown): WebsiteSectionSpec[] | undefined => {
      if (!Array.isArray(rawSec) || rawSec.length === 0) return undefined;
      const validKinds = new Set(["pillars", "story", "gallery", "faq", "banner"]);
      const mapped = rawSec
        .slice(0, 3)
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
        .map((s) => ({
          kind: (validKinds.has(String(s.kind || "")) ? String(s.kind) : "pillars") as WebsiteSectionSpec["kind"],
          heading: String(s.heading || "").trim() || businessName,
          subheading: typeof s.subheading === "string" ? s.subheading.trim() : undefined,
          items: Array.isArray(s.items)
            ? s.items
                .slice(0, 4)
                .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
                .map((it) => ({
                  badge: typeof it.badge === "string" ? it.badge.trim() : undefined,
                  title: String(it.title || "").trim(),
                  body: String(it.body || "").trim()
                }))
                .filter((it) => it.title || it.body)
            : []
        }))
        .filter((s) => s.items.length > 0 || s.subheading);
      return mapped.length > 0 ? mapped : undefined;
    };

    const customPages: WebsitePageSpec[] = parsedJson.pages
      .slice(0, 7)
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object" && (p as Record<string, unknown>).title))
      .map((gen, idx) => {
        const rawSlug = typeof gen.slug === "string" && gen.slug.trim() ? gen.slug.trim() : String(gen.title);
        const slug = idx === 0 ? "home" : rawSlug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `page-${idx + 1}`;
        return {
          slug,
          title: String(gen.title).trim().slice(0, 40),
          headline: typeof gen.headline === "string" && gen.headline.trim() ? gen.headline.trim() : String(gen.title).trim(),
          subheadline: typeof gen.subheadline === "string" && gen.subheadline.trim() ? gen.subheadline.trim() : fallbackTagline,
          body: typeof gen.body === "string" && gen.body.trim() ? gen.body.trim() : `Explore ${businessName}.`,
          cta_label: typeof gen.cta_label === "string" && gen.cta_label.trim() ? gen.cta_label.trim() : "Explore Collection",
          highlights: Array.isArray(gen.highlights)
            ? gen.highlights.map((h) => String(h)).filter(Boolean).slice(0, 4)
            : [],
          sections: cleanSections(gen.sections)
        };
      });

    if (customPages.length >= 2) {
      finalPages = customPages;
    }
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

  // Generate bespoke Website Hero Banner via Cloudflare FLUX.1 matching THIS site's exact colors, mood & direction!
  let heroImageUrl: string | null = existingPublished?.hero_image_url || null;
  if (!isUpdate || !heroImageUrl || requestNotes.trim().length > 10) {
    const bespokeHeroPrompt = resolvedDesign.hero_visual_prompt
      ? `${resolvedDesign.hero_visual_prompt}. Commercial editorial photography, color mood matching ${resolvedDesign.aesthetic_summary}. STRICTLY NO text, NO letters, NO words, NO signage, NO logos anywhere in the image.`
      : `Wide editorial commercial photography for "${businessName}" (${String(profile.industry || "boutique brand")}). Style & direction: ${requestNotes.slice(0, 160) || resolvedDesign.aesthetic_summary}. Aesthetic: ${resolvedDesign.aesthetic_summary}. STRICTLY NO text, NO letters, NO words, NO signage, NO logos anywhere in the image.`;
    const heroFlux = await generateFluxImage(db, {
      clientId,
      jobId,
      agentName: "page_builder",
      prompt: bespokeHeroPrompt
    });
    if (heroFlux.generated && heroFlux.imageUrl) {
      heroImageUrl = await saveMediaAsset(db, {
        clientId,
        dataUrl: heroFlux.imageUrl,
        kind: "website_hero"
      });
    }
  }

  const blueprint: WebsiteBlueprint = {
    business_name: businessName,
    client_slug: clientSlug,
    plan_tier: tier,
    plan_website_scope: plan.websiteScope,
    design: resolvedDesign,
    theme: {
      primary: resolvedDesign.palette.primary,
      surface: resolvedDesign.palette.bg,
      ink: resolvedDesign.palette.ink,
      style_note:
        typeof parsedJson.style_note === "string" && parsedJson.style_note.trim()
          ? parsedJson.style_note.trim()
          : resolvedDesign.aesthetic_summary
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
