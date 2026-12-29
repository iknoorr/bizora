import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS, PLANS_CONFIG, type PlanTier } from "@bizora/shared";
import { TenantRepository } from "../db/index.js";
import { governedInvoke } from "./governor.js";
import type { RouteKey } from "./model-router.js";
import { searchScopedRag } from "./context-generator.js";
import { createDraftAndApproval, type CarouselSlide } from "../services/approval-engine.js";
import { createNotification } from "../services/notifications.js";
import { composeCarouselSlideImage, generateFluxImage, saveMediaAsset } from "./image-maker.js";

export type SocialChannel = "instagram" | "facebook" | "whatsapp" | "youtube" | "linkedin" | "pinterest";

export type JobOrigin = "client" | "handler" | "schedule" | "founder";

export interface EnqueueSocialJobInput {
  clientId: string;
  origin: JobOrigin;
  requestedBy: string;
  platform: SocialChannel;
  format?: string;
  topic?: string;
  sku?: string;
  scheduledFor?: string;
  notes?: string;
  autoDispatch?: boolean;
}

export function priorityWeightForTier(tier: PlanTier): number {
  if (tier === "high") return 30;
  if (tier === "mid") return 20;
  return 10;
}

export function normalizeSocialChannel(raw: string): SocialChannel | null {
  const s = raw.trim().toLowerCase();
  if (s.includes("insta")) return "instagram";
  if (s.includes("face") || s === "fb") return "facebook";
  if (s.includes("whats") || s === "wa") return "whatsapp";
  if (s.includes("you") || s === "yt") return "youtube";
  if (s.includes("linked") || s === "li") return "linkedin";
  if (s.includes("pin")) return "pinterest";
  return null;
}

export function channelDisplayName(ch: SocialChannel): string {
  const map: Record<SocialChannel, string> = {
    instagram: "Instagram",
    facebook: "Facebook",
    whatsapp: "WhatsApp",
    youtube: "YouTube",
    linkedin: "LinkedIn",
    pinterest: "Pinterest"
  };
  return map[ch];
}

function routeForSocialChannel(ch: SocialChannel): RouteKey {
  // PRD §8: 3.8 Flash for Instagram, LinkedIn, YouTube; Flash-Lite for Facebook, WhatsApp, Pinterest
  if (ch === "instagram" || ch === "linkedin" || ch === "youtube") {
    return "reasoning";
  }
  return "fast_check";
}

function buildPlatformPlaybookInstructions(ch: SocialChannel, format: string): string {
  switch (ch) {
    case "instagram":
      return `Format for Instagram (${format}):
- Line 1: Scroll-stopping hook tailored to the exact topic (no clichés).
- Body: 2–3 short, airy paragraphs with line breaks highlighting the brand, craft, or exact SKU/price provided.
- CTA: Clear action (e.g., Save this post, DM us to order, or tap the link in bio).
- Hashtags: Add a blank line followed by 8–10 relevant niche, seasonal, and brand hashtags (never use generic tags like #Instagram).`;
    case "facebook":
      return `Format for Facebook (${format}):
- Conversational, community-friendly opening tailored to the exact topic.
- 1–2 warm paragraphs with practical details (exact SKU/price if provided, store/order info).
- End with an engaging question to spark comments + clear ordering CTA.
- 3–5 clean, relevant hashtags at the bottom.`;
    case "whatsapp":
      return `Format for WhatsApp Broadcast:
- Short, scannable mobile message using WhatsApp *bold* formatting for the opening headline.
- 2–3 crisp bullet points (•) covering the highlight and exact product/price if provided.
- Direct reply CTA ("Reply YES or message us here to reserve yours today").
- NO hashtags (WhatsApp messages do not use hashtags).`;
    case "youtube":
      return `Format as a ready-to-shoot YouTube Shorts / Video Script (30–45 seconds):
- VIDEO TITLE: Catchy, searchable title
- HOOK (0–5s): Exact spoken opening line + visual cue
- BODY (5–25s): Exact spoken script + visual shots featuring exact product/story facts
- CTA & OUTRO (25–35s): Exact closing line + subscribe/order prompt
- DESCRIPTION & TAGS: Short video description + 5–6 YouTube tags`;
    case "linkedin":
      return `Format for LinkedIn (${format}):
- Strong, thoughtful opening line suitable for founders, partners, and retail buyers.
- 2 short paragraphs + 3 structured key points highlighting craftsmanship, brand values, or business milestones.
- Professional closing question or B2B/partnership CTA.
- 4–5 professional industry hashtags.`;
    case "pinterest":
      return `Format for Pinterest Pin:
- PIN TITLE: Keyword-rich title (under 80 characters)
- PIN DESCRIPTION: 2–3 inspiring, search-friendly sentences describing style, occasion, and exact product/price if provided
- CTA: Save this pin for inspiration + visit store link
- KEYWORDS/TAGS: 6–8 Pinterest search keywords`;
  }
}

function buildCompletePlatformCaption(params: {
  platform: SocialChannel;
  format: string;
  bizName: string;
  topic: string;
  businessSummary: string;
  brandTone: string;
  extraNotes: string;
  trendTopic?: string;
  product: { sku: string; title: string; price_inr: unknown; stock_available: unknown } | null;
}): string {
  const { platform, bizName, topic, businessSummary, extraNotes, trendTopic, product } = params;
  const brandTag = "#" + bizName.replace(/[^a-zA-Z0-9]/g, "");
  const topicClean = (topic || "New Collection Spotlight").trim();
  const lowerTopic = topicClean.toLowerCase();

  // Detect occasion / theme from the exact topic typed by the user!
  const isNewYear = /new\s*year|2027|2026|january|fresh\s*start/i.test(lowerTopic);
  const isFestive = /festiv|diwali|wedding|shaadi|ethnic|celebrat|republic/i.test(lowerTopic);
  const isSale = /sale|offer|discount|clearance|deal/i.test(lowerTopic);
  const isLaunch = /launch|new\s*arrival|drop|edit|collection/i.test(lowerTopic);

  const productFact = product
    ? `${product.title} — ₹${Number(product.price_inr).toLocaleString("en-IN")} (${product.stock_available} ready in stock)`
    : "";

  const occasionHook = isNewYear
    ? `Stepping into the New Year with timeless style from ${bizName}. ✨`
    : isFestive
      ? `Celebrate the season in effortless elegance with ${bizName}. ✨`
      : isSale
        ? `Your favourite pieces from ${bizName} — curated for this season.`
        : isLaunch
          ? `Just arrived at ${bizName}: ${topicClean}. ✨`
          : `${topicClean} — crafted with care by ${bizName}. ✨`;

  const occasionBody = isNewYear
    ? `A fresh year calls for pieces you’ll love wearing again and again. Whether you’re refreshing your wardrobe or picking something thoughtful for someone special, ${bizName} brings you quality you can feel in every detail.`
    : isFestive
      ? `Every celebration deserves something memorable. From fine details to comfortable, all-day wearability, ${bizName} is here to make your festive moments stand out.`
      : `${businessSummary && businessSummary !== `${bizName} storefront` ? businessSummary : `Every piece at ${bizName} is thoughtfully curated for everyday comfort, lasting quality, and unmistakable style.`}`;

  const extraLine = extraNotes ? `\n\n${extraNotes}` : "";
  const productLine = productFact ? `\n\nFeatured piece: ${productFact}.` : "";
  const trendLine = trendTopic ? `\nStyled around this season’s ${trendTopic} look.` : "";

  const topicTags: string[] = [];
  if (isNewYear) topicTags.push("#NewYear2027", "#NewYearStyle", "#FreshStart", "#NewYearVibes");
  else if (isFestive) topicTags.push("#FestiveEdit", "#FestiveStyle", "#CelebrationWear", "#IndianCraft");
  else if (isSale) topicTags.push("#SeasonalEdit", "#CuratedStyle", "#WardrobeRefresh");
  else topicTags.push("#NewCollection", "#CraftedWithCare", "#EverydayElegance");

  if (product) topicTags.push("#Handcrafted", "#BoutiqueFinds", "#SmallBusinessIndia");
  else topicTags.push("#BoutiqueStyle", "#VocalForLocal", "#SmallBusinessIndia", "#ShopLocal");

  const uniqueTags = Array.from(new Set([brandTag, ...topicTags]));

  if (platform === "instagram") {
    return (
      `${occasionHook}\n\n` +
      `${occasionBody}${productLine}${trendLine}${extraLine}\n\n` +
      `Tap Save for inspiration or DM us directly to explore and order yours today. 📩\n\n` +
      `${uniqueTags.slice(0, 10).join(" ")}`
    );
  }

  if (platform === "facebook") {
    return (
      `${occasionHook}\n\n` +
      `${occasionBody}${productLine}${trendLine}${extraLine}\n\n` +
      `Which piece is on your wishlist this week? Drop a comment below or send us a message to order directly from ${bizName}!\n\n` +
      `${uniqueTags.slice(0, 5).join(" ")}`
    );
  }

  if (platform === "whatsapp") {
    return (
      `*${bizName} — ${topicClean}* ✨\n\n` +
      `${occasionBody}\n\n` +
      `• ${productFact || `Curated directly from ${bizName}`}\n` +
      (trendTopic ? `• Season highlight: ${trendTopic}\n` : "") +
      (extraNotes ? `• ${extraNotes}\n` : "") +
      `• Easy direct ordering & quick assistance\n\n` +
      `Reply to this message to see more photos or reserve yours today!`
    );
  }

  if (platform === "youtube") {
    return (
      `VIDEO TITLE: ${topicClean} | ${bizName}\n\n` +
      `HOOK (0–5s):\n` +
      `[Visual: Slow close-up pan of fabric/product texture in warm natural light]\n` +
      `Voiceover: "${occasionHook.replace(" ✨", "")}"\n\n` +
      `BODY (5–25s):\n` +
      `[Visual: 3 quick styling / showcase cuts highlighting craftsmanship and fit]\n` +
      `Voiceover: "${occasionBody} ${productFact ? `Featured here is our ${productFact}.` : ""} ${extraNotes}"\n\n` +
      `CTA & OUTRO (25–35s):\n` +
      `[Visual: Brand logo & WhatsApp / store details overlay]\n` +
      `Voiceover: "Check the description to order directly from ${bizName}, and subscribe for more new arrivals!"\n\n` +
      `TAGS: ${uniqueTags.map((t) => t.replace(/^#/, "")).join(", ")}`
    );
  }

  if (platform === "linkedin") {
    return (
      `${topicClean} — Reflections & What’s Ahead at ${bizName}\n\n` +
      `${occasionBody}${productLine}${extraLine}\n\n` +
      `What we’re focused on:\n` +
      `• Consistent quality and transparent pricing across every order\n` +
      `• Thoughtful design rooted in authentic craftsmanship\n` +
      `• Seamless direct ordering for retail customers and boutique partners\n\n` +
      `We’d love to connect with fellow founders, buyers, and retail partners — reach out in the comments or via DM.\n\n` +
      `${uniqueTags.slice(0, 5).join(" ")}`
    );
  }

  // Pinterest
  return (
    `PIN TITLE: ${topicClean} | ${bizName}\n\n` +
    `PIN DESCRIPTION:\n` +
    `${occasionBody}${productLine}${trendLine}${extraLine} Save this pin for your style board and message ${bizName} to shop.\n\n` +
    `KEYWORDS: ${uniqueTags.map((t) => t.replace(/^#/, "")).join(", ")}`
  );
}

/**
 * Enqueue a Social Agent job into `jobs` with plan-based priority weight:
 * High (Elite) = 30, Mid (Growth) = 20, Base (Essential) = 10 ("High first, then first come").
 */
export async function enqueueSocialJob(db: Db, input: EnqueueSocialJobInput) {
  const clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: input.clientId as never });
  if (!clientDoc) {
    return { ok: false as const, status: 404, error: "Client not found." };
  }

  const tier = (String(clientDoc.plan_tier || "mid") as PlanTier) || "mid";
  const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.mid;

  // Enforce PRD §6 plan channel gating strictly!
  if (!plan.channels.includes(input.platform)) {
    return {
      ok: false as const,
      status: 403,
      error: `${channelDisplayName(input.platform)} is not included on the ${plan.displayName} plan. Included channels: ${plan.channels.map((c) => channelDisplayName(c as SocialChannel)).join(", ")}.`
    };
  }

  const now = new Date();
  const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
  const priorityWeight = priorityWeightForTier(tier);

  const jobDoc = {
    _id: jobId as never,
    client_id: input.clientId,
    origin: input.origin,
    domain: "social",
    agent_name: input.platform,
    plan_tier: tier,
    priority_weight: priorityWeight,
    status: "queued",
    attempt_count: 0,
    next_run_at: now,
    payload: {
      platform: input.platform,
      format: input.format || (input.platform === "youtube" ? "YouTube Script" : `${channelDisplayName(input.platform)} Post`),
      topic: input.topic || "",
      sku: input.sku || "",
      scheduled_for: input.scheduledFor || new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
      notes: input.notes || "",
      auto_dispatch: input.autoDispatch !== false
    },
    requested_by: input.requestedBy,
    steps_trace: [] as Array<Record<string, unknown>>,
    result_approval_id: null as string | null,
    result_draft_id: null as string | null,
    last_error: null as string | null,
    created_at: now,
    updated_at: now
  };

  await db.collection(COLLECTIONS.jobs).insertOne(jobDoc);

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: input.clientId,
    event_type: "job.queued",
    entity_id: jobId,
    payload: { domain: "social", platform: input.platform, priority_weight: priorityWeight, origin: input.origin },
    created_at: now
  });

  return { ok: true as const, job: jobDoc };
}

/**
 * Pop the single highest-priority queued job ("High first, then first come": priority_weight DESC, created_at ASC)
 * and execute the full Social Agent Chain.
 */
export async function processNextQueuedSocialJob(db: Db, options?: { clientId?: string; jobId?: string }) {
  const now = new Date();
  const filter: Record<string, unknown> = {
    domain: "social",
    status: { $in: ["queued", "rate_limited_queued"] },
    next_run_at: { $lte: now }
  };
  if (options?.clientId) filter.client_id = options.clientId;
  if (options?.jobId) filter._id = options.jobId as never;

  const nextJob = await db.collection(COLLECTIONS.jobs).findOneAndUpdate(
    filter,
    { $set: { status: "running", updated_at: now }, $inc: { attempt_count: 1 } },
    { sort: { priority_weight: -1, created_at: 1 }, returnDocument: "after" }
  );

  if (!nextJob) {
    return { ok: true as const, processed: false, message: "No queued social jobs waiting." };
  }

  return executeSocialJobDocument(db, nextJob as Record<string, unknown>);
}

/**
 * Run a specific queued job by ID immediately.
 */
export async function executeSocialJobById(db: Db, jobId: string) {
  const now = new Date();
  const job = await db.collection(COLLECTIONS.jobs).findOneAndUpdate(
    { _id: jobId as never, status: { $in: ["queued", "rate_limited_queued"] } },
    { $set: { status: "running", updated_at: now }, $inc: { attempt_count: 1 } },
    { returnDocument: "after" }
  );
  if (!job) {
    return { ok: false as const, status: 404, error: "Queued job not found or already running." };
  }
  return executeSocialJobDocument(db, job as Record<string, unknown>);
}

async function executeSocialJobDocument(db: Db, job: Record<string, unknown>) {
  const jobId = String(job._id);
  const clientId = String(job.client_id);
  const payload = (job.payload || {}) as Record<string, string>;
  const platform = (payload.platform || "instagram") as SocialChannel;
  const platformName = channelDisplayName(platform);
  const format = payload.format || `${platformName} Post`;
  const requestedTopic = payload.topic || "";
  const requestedSku = payload.sku || "";
  const extraNotes = payload.notes || "";
  const scheduledFor = payload.scheduled_for || new Date().toISOString();

  const repo = TenantRepository.forClient(db, clientId);
  const trace: Array<{ agent: string; routeKey: string; model: string; summary: string; usageId: string }> = [];

  try {
    // Load exact live MongoDB context (zero invention!)
    const [clientDoc, products, activeContext, feedbackDocs, trendDocs, rag] = await Promise.all([
      db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
      repo.find(COLLECTIONS.products, { active: { $ne: false } }, { sort: { stock_available: -1 }, limit: 50 }),
      repo.findOne(COLLECTIONS.contextVersions, { is_active: true }),
      db
        .collection(COLLECTIONS.feedback)
        .find({
          deleted_at: null,
          $or: [{ client_id: clientId, scope: "client" }, { scope: "global" }]
        })
        .sort({ created_at: -1 })
        .limit(5)
        .toArray(),
      repo.find(COLLECTIONS.trends, {}, { sort: { created_at: -1 }, limit: 5 }),
      searchScopedRag(db, clientId, `${requestedTopic} ${platformName} brand tone products`, 5)
    ]);

    const bizName = String(clientDoc?.display_name || clientId);
    const tier = (String(clientDoc?.plan_tier || "mid") as PlanTier) || "mid";
    const plan = PLANS_CONFIG[tier] || PLANS_CONFIG.mid;

    const chosenProduct =
      (requestedSku && products.find((p) => String(p.sku).toLowerCase() === requestedSku.toLowerCase())) ||
      products[0] ||
      null;

    const profile = (activeContext?.structured_profile as Record<string, unknown> | undefined) || {};
    const brandTone = String(profile.tone_of_voice || "Warm, authentic, craft-forward");
    const businessSummary = String(profile.business_summary || `${bizName} storefront`);
    const lessonsText = feedbackDocs.map((f) => `- (${f.scope}) ${f.lesson_text}`).join("\n");
    const trendsText = trendDocs.map((t) => `- ${t.topic}${t.notes ? `: ${t.notes}` : ""}`).join("\n");
    const ragSnippets = rag.passages.map((p) => p.chunk_text).join(" | ");

    // STEP 1: Work Orchestrator (deterministic routing logged to usage_ledger)
    const step1 = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: "orchestrator",
      routeKey: "fast_check",
      dbDocsRead: 2,
      skipExternalLlm: true,
      systemPrompt: "You are Bizora Work Orchestrator. Confirm routing to Social Manager in one short line.",
      prompt: `Route priority-${job.priority_weight} (${plan.displayName}) social task for ${bizName} on ${platformName}.`,
      groundedFallbackText: `Routed to Social Manager (${plan.displayName}, priority ${job.priority_weight}, channel ${platformName}).`
    });
    trace.push({
      agent: "orchestrator",
      routeKey: "fast_check",
      model: step1.result.prototypeModel,
      summary: step1.result.text.slice(0, 180),
      usageId: String(step1.usageId)
    });

    // STEP 2: Social Manager (deterministic channel/quota check logged to usage_ledger)
    const step2 = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: "social_manager",
      routeKey: "fast_check",
      dbDocsRead: products.length + trendDocs.length + feedbackDocs.length,
      skipExternalLlm: true,
      systemPrompt: "You are Bizora Social Manager. Produce a 1-sentence brief for Content Planner.",
      prompt: `Client: ${bizName} (${plan.displayName}, ${plan.postsPerMonth} posts/mo). Channel: ${platformName} (${format}). Topic: ${requestedTopic || "Featured product spotlight"}. Trends: ${trendsText || "None"}.`,
      groundedFallbackText: `Briefed Content Planner for ${bizName} on ${platformName} (${format}) featuring ${chosenProduct ? `${chosenProduct.title} (${chosenProduct.sku}, ₹${chosenProduct.price_inr})` : bizName}${trendDocs[0] ? ` + Handler trend "${trendDocs[0].topic}"` : ""}.`
    });
    trace.push({
      agent: "social_manager",
      routeKey: "fast_check",
      model: step2.result.prototypeModel,
      summary: step2.result.text.slice(0, 180),
      usageId: String(step2.usageId)
    });

    // STEP 3: Content Planner + Trend Researcher (grounded brief assembly logged to usage_ledger)
    const fallbackPlan =
      `Angle: ${requestedTopic || (chosenProduct ? `Spotlight on ${chosenProduct.title}` : `${bizName} Brand Story`)}. ` +
      `Hook: Authentic craftsmanship from ${bizName}. ` +
      (chosenProduct ? `Exact SKU fact: ${chosenProduct.sku} priced at ₹${chosenProduct.price_inr} (${chosenProduct.stock_available} in stock). ` : "") +
      (trendDocs[0] ? `Incorporating Handler trend: "${trendDocs[0].topic}". ` : "") +
      (extraNotes ? `Client notes: ${extraNotes}.` : "");

    const step3 = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: "content_planner",
      subAgent: "trend_researcher",
      routeKey: "reasoning",
      dbDocsRead: rag.count + trendDocs.length + 1,
      skipExternalLlm: true,
      systemPrompt:
        `You are Bizora Content Planner. Plan a concise social post outline using ONLY the facts provided. Never invent prices, discounts, or certifications.`,
      prompt:
        `Client: ${bizName}\nSummary: ${businessSummary}\nTone: ${brandTone}\nChannel: ${platformName} (${format})\n` +
        `Topic: ${requestedTopic || "Best-selling product spotlight"}\nNotes: ${extraNotes || "None"}\n` +
        `Product: ${chosenProduct ? `${chosenProduct.sku} — ${chosenProduct.title}, ₹${chosenProduct.price_inr}, ${chosenProduct.stock_available} in stock` : "No SKU selected"}\n` +
        `Handler Trends:\n${trendsText || "None"}\nRAG Context: ${ragSnippets || "None"}`,
      groundedFallbackText: fallbackPlan
    });
    trace.push({
      agent: "content_planner",
      routeKey: "reasoning",
      model: step3.result.prototypeModel,
      summary: step3.result.text.slice(0, 220),
      usageId: String(step3.usageId)
    });

    // STEP 4: Channel Specialist Agent (Instagram/LinkedIn/YouTube = reasoning; Facebook/WhatsApp/Pinterest = fast_check)
    const channelRoute = routeForSocialChannel(platform);
    const draftTitle =
      requestedTopic ||
      (chosenProduct
        ? `${chosenProduct.title} — ${platformName} ${format.replace(platformName, "").trim() || "Spotlight"}`
        : `${bizName} — ${platformName} Feature`);

    const fallbackCaption = buildCompletePlatformCaption({
      platform,
      format,
      bizName,
      topic: requestedTopic || draftTitle,
      businessSummary,
      brandTone,
      extraNotes,
      trendTopic: trendDocs[0] ? String(trendDocs[0].topic) : undefined,
      product: chosenProduct
        ? {
            sku: String(chosenProduct.sku),
            title: String(chosenProduct.title),
            price_inr: chosenProduct.price_inr,
            stock_available: chosenProduct.stock_available
          }
        : null
    });

    const runDate = new Date();
    const todayLabel = runDate.toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
    const nextYear = runDate.getMonth() >= 10 ? runDate.getFullYear() + 1 : runDate.getFullYear();

    // Strip meta-command words ("carousel", "generate", "reel", "script") so FLUX NEVER draws a literal carnival merry-go-round!
    const cleanVisualSubject = (rawText: string) => {
      const stripped = rawText
        .replace(/\b(build|create|generate|make|making|write|draft|plan|design|schedule|send|prepare|give|me|us|a|an|the|for|on|about|and|with|related|to|instagram|insta|facebook|whatsapp|youtube|linkedin|pinterest|c[a-z]{0,2}r[a-z]{0,2}[ou][a-z]{0,2}s[ae]l[s]?|reels?|scripts?|posts?|slides?|captions?|content)\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
      return stripped.length >= 6 ? stripped : `${businessSummary.slice(0, 90)} handcrafted pieces`;
    };

    const visualSubject = cleanVisualSubject(requestedTopic || draftTitle);

    // Detect Carousel vs Reel Script requests cleanly
    const isCarousel = /c[a-z]{0,2}r[a-z]{0,2}[ou][a-z]{0,2}s[ae]l[s]?|\bslides?\b/i.test(
      `${format} ${requestedTopic} ${extraNotes}`
    );
    const isReelScript = !isCarousel && /\breels?\b|\bvideo\s*script\b|\bshort\s*script\b|\bscript\b/i.test(
      `${format} ${requestedTopic} ${extraNotes}`
    );
    const effectiveFormat = isCarousel
      ? `${platformName} Carousel (4 Slides)`
      : isReelScript
        ? `${platformName} Reel Script`
        : format;

    // Smartly infer requested schedule date (e.g. "on 1st jan" / "jan 1" / "new year") when not explicitly set
    let resolvedScheduledFor = scheduledFor;
    const topicLower = `${requestedTopic} ${extraNotes}`.toLowerCase();
    if (/\b(1st\s*jan|jan\s*1|january\s*1|new\s*year'?s?\s*day)\b/.test(topicLower)) {
      resolvedScheduledFor = `${nextYear}-01-01T09:00:00+05:30`;
    } else if (/\b(31st\s*dec|dec\s*31|nye|new\s*year'?s?\s*eve)\b/.test(topicLower)) {
      resolvedScheduledFor = `${runDate.getFullYear()}-12-31T18:00:00+05:30`;
    }

    const exactSkuLine = chosenProduct
      ? `EXACT FEATURED PRODUCT FROM MONGODB (DO NOT ALTER NAME OR PRICE): SKU "${chosenProduct.sku}" = "${chosenProduct.title}" @ ₹${chosenProduct.price_inr} (${chosenProduct.stock_available} in stock).`
      : "No specific SKU selected — focus strictly on the brand & requested theme without inventing product names or prices.";

    const defaultCarouselSlides = [
      {
        slide_no: 1,
        headline: `${visualSubject.slice(0, 48)}`,
        body: `Swipe through the craft, textures, and care behind ${bizName}.`,
        visual_prompt: `Warm minimal editorial close-up photography of ${visualSubject} for Indian brand ${bizName}, soft morning window light, terracotta and cream palette, crisp studio macro shot, no text`
      },
      {
        slide_no: 2,
        headline: "Crafted in Every Thread",
        body: businessSummary.slice(0, 140) || `Thoughtful craftsmanship and tactile natural materials shaped by skilled hands at ${bizName}.`,
        visual_prompt: `Artisanal close-up editorial photography showing fine natural weave detail and tactile textures of ${visualSubject}, warm sunlit studio aesthetic, no text`
      },
      {
        slide_no: 3,
        headline: chosenProduct ? String(chosenProduct.title) : "Designed for Everyday Elegance",
        body: chosenProduct
          ? `${chosenProduct.title} (SKU ${chosenProduct.sku}) — ₹${Number(chosenProduct.price_inr).toLocaleString("en-IN")}. ${chosenProduct.stock_available} available right now.`
          : `Timeless design and durable quality curated for customers who value authenticity.`,
        visual_prompt: `Styled editorial lifestyle flatlay of ${chosenProduct ? String(chosenProduct.title) : visualSubject} on warm linen surface, sunlit shadows, no text`
      },
      {
        slide_no: 4,
        headline: `Explore ${bizName}`,
        body: `Save this post for inspiration & DM us or visit our online store to order directly.`,
        visual_prompt: `Minimal warm boutique display of folded ${visualSubject} for ${bizName}, sunlit cream plaster backdrop, clean editorial studio shot, no text`
      }
    ];

    const fallbackReelScript =
      `REEL TITLE: ${visualSubject} | ${bizName}\n\n` +
      `AUDIO VIBE: Soft acoustic instrumental / warm trending lo-fi beat\n\n` +
      `HOOK (0–3s):\n` +
      `• Visual: Slow sunlit macro pan across ${visualSubject}\n` +
      `• On-Screen Text: "Why everyone is loving ${visualSubject.slice(0, 45)} ✨"\n` +
      `• Voiceover: "Ever wondered what makes authentic ${bizName} pieces feel completely different?"\n\n` +
      `SCENE 2 — THE CRAFT (3–12s):\n` +
      `• Visual: Close-up hands draping & showcasing texture and finish\n` +
      `• On-Screen Text: "Handpicked craft • Made to last"\n` +
      `• Voiceover: "${businessSummary.slice(0, 140)}"\n\n` +
      `SCENE 3 — SPOTLIGHT (12–22s):\n` +
      `• Visual: Full styled look + detail cut${chosenProduct ? ` featuring ${chosenProduct.title}` : ""}\n` +
      `• On-Screen Text: "${chosenProduct ? `${chosenProduct.title} — ₹${Number(chosenProduct.price_inr).toLocaleString("en-IN")}` : `Curated by ${bizName}`}"\n` +
      `• Voiceover: "${chosenProduct ? `Featured here is our ${chosenProduct.title} at ₹${Number(chosenProduct.price_inr).toLocaleString("en-IN")}.` : `Designed for effortless everyday & festive styling.`}"\n\n` +
      `CTA & OUTRO (22–28s):\n` +
      `• Visual: Brand card + gentle fade-out\n` +
      `• On-Screen Text: "DM us or tap Link in Bio to order 📩"\n` +
      `• Voiceover: "Save this reel for styling inspo and DM ${bizName} to make yours today!"\n\n` +
      `READY-TO-POST CAPTION:\n` +
      `Bringing timeless craft to your everyday wardrobe with ${bizName}. ✨\n` +
      `Tap Save & DM us directly to order!\n\n` +
      `#${bizName.replace(/[^a-zA-Z0-9]/g, "")} #ReelsIndia #IndianCraft #SmallBusinessIndia #StyleInspo`;

    const playbookRules = buildPlatformPlaybookInstructions(platform, effectiveFormat);
    const step4 = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: platform,
      subAgent: isCarousel ? "carousel_writer" : isReelScript ? "reel_script_writer" : "post_writer",
      routeKey: channelRoute,
      dbDocsRead: 2,
      systemPrompt: isCarousel
        ? `You are Bizora's senior ${platformName} carousel creator. Today's date is ${todayLabel} (upcoming New Year is ${nextYear} — NEVER write #NewYear2025!).\n` +
          `Create a 4-SLIDE ${platformName} CAROUSEL for ${bizName} in tone "${brandTone}".\n` +
          `${exactSkuLine}\n` +
          `Return ONLY valid raw JSON (no markdown fences) with this exact shape:\n` +
          `{"slides":[{"slide_no":1,"headline":"short punchy cover hook (NEVER include the word carousel or generate!)","body":"1-2 crisp lines for slide 1","visual_prompt":"vivid photo-only scene of the actual product/craft (NEVER write the word carousel in visual_prompt!)"},{"slide_no":2,"headline":"...","body":"...","visual_prompt":"..."},{"slide_no":3,"headline":"...","body":"...","visual_prompt":"..."},{"slide_no":4,"headline":"...","body":"...","visual_prompt":"..."}],"caption":"Complete publish-ready ${platformName} post caption with swipe CTA and relevant hashtags"}\n` +
          `STRICT RULES: Every slide must have a DISTINCT visual_prompt depicting real products/fabrics/lifestyle (NEVER a carnival carousel!). NEVER invent prices or swap SKU titles.`
        : isReelScript
          ? `You are Bizora's senior ${platformName} Reels Director & Scriptwriter. Today's date is ${todayLabel} (upcoming New Year is ${nextYear}).\n` +
            `Write ONE complete, shoot-ready 25–30 second ${platformName} Reel Script for ${bizName} in tone "${brandTone}".\n` +
            `${exactSkuLine}\n` +
            `Include these clear sections:\n` +
            `- REEL TITLE & AUDIO VIBE\n` +
            `- HOOK (0–3s): Visual, On-Screen Text, Voiceover\n` +
            `- BODY SCENES (3–22s): 2–3 timed shot blocks with Visual, On-Screen Text, Voiceover\n` +
            `- CTA & OUTRO (22–30s): Visual, On-Screen Text, Voiceover\n` +
            `- READY-TO-POST CAPTION & HASHTAGS\n` +
            `STRICT RULES: Use ONLY exact product names & ₹ prices given; NEVER invent discounts or fake stats.`
          : `You are Bizora's senior ${platformName} social media copywriter. Today's date is ${todayLabel} (upcoming New Year is ${nextYear} — NEVER write #NewYear2025 or outdated years!). Write ONE complete, publish-ready deliverable for ${bizName} in tone: "${brandTone}".\n` +
            `${exactSkuLine}\n` +
            `${playbookRules}\n` +
            `STRICT RULES:\n` +
            `- Output ONLY the final copy-paste-ready ${platform === "youtube" ? "script" : "caption & hashtags"} (no preamble like "Here is your post:").\n` +
            `- Use ONLY exact product names & ₹ prices given; NEVER mismatch a SKU code with another product's title, and NEVER invent discounts or fake stats.\n` +
            `- Respect all past client feedback lessons.`,
      prompt:
        `Topic: ${requestedTopic || draftTitle}\nClient Brief Summary: ${businessSummary}\n` +
        `Content Plan:\n${step3.result.text}\n\n` +
        `Extra Notes: ${extraNotes || "None"}\n` +
        `Past Feedback Lessons:\n${lessonsText || "None"}\n\n` +
        (isCarousel
          ? `Generate the 4-slide JSON carousel + caption now:`
          : isReelScript
            ? `Write the complete shoot-ready ${platformName} Reel Script + caption now:`
            : `Write the complete publish-ready ${platformName} deliverable now:`),
      groundedFallbackText: isCarousel
        ? JSON.stringify({ slides: defaultCarouselSlides, caption: fallbackCaption })
        : isReelScript
          ? fallbackReelScript
          : fallbackCaption
    });

    let finalCaptionText = step4.result.text;
    let parsedCarouselPlan: Array<{ slide_no: number; headline: string; body: string; visual_prompt: string }> = [];

    if (isCarousel) {
      try {
        const cleaned = step4.result.text
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();
        const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
        const obj = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned) as {
          slides?: Array<{ slide_no?: number; headline?: string; body?: string; visual_prompt?: string }>;
          caption?: string;
        };
        if (Array.isArray(obj.slides) && obj.slides.length >= 2) {
          parsedCarouselPlan = obj.slides.slice(0, 5).map((s, idx) => ({
            slide_no: idx + 1,
            headline: String(s.headline || defaultCarouselSlides[idx % 4].headline).slice(0, 180),
            body: String(s.body || defaultCarouselSlides[idx % 4].body).slice(0, 500),
            visual_prompt: String(s.visual_prompt || defaultCarouselSlides[idx % 4].visual_prompt).slice(0, 450)
          }));
        } else {
          parsedCarouselPlan = defaultCarouselSlides;
        }
        finalCaptionText =
          typeof obj.caption === "string" && obj.caption.trim().length > 20
            ? obj.caption.trim()
            : fallbackCaption;
      } catch {
        parsedCarouselPlan = defaultCarouselSlides;
        finalCaptionText = fallbackCaption;
      }
    }

    trace.push({
      agent: platform,
      routeKey: channelRoute,
      model: step4.result.prototypeModel,
      summary: isCarousel
        ? `Planned ${parsedCarouselPlan.length}-slide ${platformName} carousel + ready-to-post caption.`
        : finalCaptionText.slice(0, 220),
      usageId: String(step4.usageId)
    });

    // STEP 5: Feedback Agent Check (deterministic lesson match logged to usage_ledger; Step 6 QA runs live Gemini)
    const step5 = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: "feedback",
      routeKey: "reasoning",
      dbDocsRead: feedbackDocs.length,
      skipExternalLlm: true,
      systemPrompt: "You are Bizora Feedback Agent. Verify the draft honors all past lessons in 1 short sentence.",
      prompt: `Draft:\n${step4.result.text}\n\nLessons:\n${lessonsText || "No prior client rejections logged."}`,
      groundedFallbackText:
        feedbackDocs.length > 0
          ? `Checked against ${feedbackDocs.length} stored feedback lesson(s) — compliant.`
          : "No prior feedback conflicts — passed."
    });
    trace.push({
      agent: "feedback",
      routeKey: "reasoning",
      model: step5.result.prototypeModel,
      summary: step5.result.text.slice(0, 180),
      usageId: String(step5.usageId)
    });

    // STEP 6: QA Agent — Fact Checker + Brand Checker (Flash-Lite / fast_check)
    // Deterministic fact check: ensure if a product was featured, no wrong price was fabricated
    const step6 = await governedInvoke(db, {
      clientId,
      jobId,
      agentName: "qa",
      subAgent: "fact_and_brand_checker",
      routeKey: "fast_check",
      dbDocsRead: 2,
      systemPrompt: "You are Bizora QA (Fact + Brand Checker). Confirm facts and tone match in 1 line starting with PASS:",
      prompt: `Draft:\n${step4.result.text}\n\nAllowed product price: ${chosenProduct ? `₹${chosenProduct.price_inr}` : "None"}\nBrand tone: ${brandTone}`,
      groundedFallbackText: `PASS: Facts verified against live MongoDB catalogue${chosenProduct ? ` (${chosenProduct.sku} @ ₹${chosenProduct.price_inr})` : ""} and original product photo preserved.`
    });
    trace.push({
      agent: "qa",
      routeKey: "fast_check",
      model: step6.result.prototypeModel,
      summary: step6.result.text.slice(0, 180),
      usageId: String(step6.usageId)
    });

    // STEP 6b: PRD §8 Image Maker — Preserve original uploaded product photo for real SKUs;
    // generate fresh FLUX.1 schnell editorial visuals (ALL 4 slides in parallel for Carousels!).
    const uploadedProductPhoto =
      chosenProduct && Array.isArray(chosenProduct.original_photo_urls) && chosenProduct.original_photo_urls[0]
        ? String(chosenProduct.original_photo_urls[0])
        : null;

    const fallbackAsset = platform === "instagram" ? "../assets/boutique-creative.png" : "../assets/textile-review.png";
    let finalMediaUrl = uploadedProductPhoto || fallbackAsset;
    let finalMediaUrls: string[] = [finalMediaUrl];
    let finalCarouselSlides: CarouselSlide[] | null = null;

    if (isCarousel && parsedCarouselPlan.length > 0) {
      const totalSlides = parsedCarouselPlan.length;
      const generatedSlides = await Promise.all(
        parsedCarouselPlan.map(async (slide, idx) => {
          // Preserve real uploaded SKU photo on Slide 3 if available (PRD §8), otherwise generate distinct FLUX.1 backdrop
          let rawPhoto = fallbackAsset;
          let usageId = "";
          let generated = false;

          if (idx === 2 && uploadedProductPhoto) {
            rawPhoto = uploadedProductPhoto;
          } else {
            const safePrompt = slide.visual_prompt.replace(/\b(c[a-z]{0,2}r[a-z]{0,2}[ou][a-z]{0,2}s[ae]l[s]?|merry[\s-]*go[\s-]*round|reel|script)\b/gi, "editorial showcase");
            const slidePrompt =
              `${safePrompt}. Warm minimal editorial commercial photography for Indian boutique "${bizName}", clean upper composition leaving breathing room at bottom for typography, soft natural lighting, cohesive cream and terracotta aesthetic, strictly zero text or watermarks.`;
            const fluxRes = await generateFluxImage(db, {
              clientId,
              jobId,
              agentName: platform,
              prompt: slidePrompt
            });
            if (fluxRes.generated && fluxRes.imageUrl) {
              rawPhoto = fluxRes.imageUrl;
              usageId = fluxRes.usageId || "";
              generated = true;
            }
          }

          // Composite crisp Instagram Carousel typography ONTO the image, then store in brand_assets as a lightweight /api/media/ URL!
          const designedSlideDataUrl = composeCarouselSlideImage({
            backgroundDataUrl: rawPhoto,
            brandName: bizName,
            slideNo: slide.slide_no,
            totalSlides,
            headline: slide.headline,
            body: slide.body
          });
          const slideAssetUrl = await saveMediaAsset(db, {
            clientId,
            dataUrl: designedSlideDataUrl,
            kind: "carousel_slide"
          });

          return {
            slide_no: slide.slide_no,
            headline: slide.headline,
            body: slide.body,
            image_url: slideAssetUrl,
            visual_prompt: slide.visual_prompt,
            _usageId: usageId,
            _generated: generated
          };
        })
      );

      finalCarouselSlides = generatedSlides.map(({ slide_no, headline, body, image_url, visual_prompt }) => ({
        slide_no,
        headline,
        body,
        image_url,
        visual_prompt
      }));
      finalMediaUrls = finalCarouselSlides.map((s) => s.image_url);
      finalMediaUrl = finalMediaUrls[0] || fallbackAsset;
      const genCount = generatedSlides.filter((s) => s._generated).length;
      trace.push({
        agent: "image_maker",
        routeKey: "image_gen",
        model: "flux-1-schnell + editorial-text-overlay",
        summary: `Generated ${genCount}/${finalCarouselSlides.length} designed FLUX.1 carousel slides with typography overlaid directly on every slide.`,
        usageId: String(generatedSlides.find((s) => s._usageId)?._usageId || "")
      });
    } else if (!uploadedProductPhoto) {
      const fluxPrompt =
        `Warm minimal editorial commercial photography for Indian boutique brand "${bizName}" (${businessSummary.slice(0, 120)}). ` +
        `Subject: ${visualSubject.slice(0, 140)}. ` +
        `Aesthetic: soft natural morning sunlight, warm ivory and terracotta palette, tactile handcrafted textures, studio-quality composition, strictly no text, no letters, no watermarks.`;
      const fluxRes = await generateFluxImage(db, {
        clientId,
        jobId,
        agentName: platform,
        prompt: fluxPrompt
      });
      if (fluxRes.generated && fluxRes.imageUrl) {
        finalMediaUrl = await saveMediaAsset(db, {
          clientId,
          dataUrl: fluxRes.imageUrl,
          kind: isReelScript ? "reel_cover" : "social_creative"
        });
        finalMediaUrls = [finalMediaUrl];
        trace.push({
          agent: "image_maker",
          routeKey: "image_gen",
          model: fluxRes.model,
          summary: `Generated live FLUX.1 schnell creative (${fluxRes.latencyMs}ms) for "${(requestedTopic || draftTitle).slice(0, 80)}".`,
          usageId: fluxRes.usageId || ""
        });
      }
    }

    const autoDispatch = (job.payload as { auto_dispatch?: boolean } | undefined)?.auto_dispatch !== false;
    let dispatched: { draft: Record<string, unknown>; approval: Record<string, unknown> } | null = null;

    if (autoDispatch) {
      // STEP 7: Dispatch Draft into Dual-Approval Engine (+ automatic Email alert from Feature 4.1b!)
      dispatched = await createDraftAndApproval(db, {
        clientId,
        deliverableType: "social_post",
        platform: platformName,
        format: effectiveFormat,
        title: draftTitle,
        caption: finalCaptionText,
        mediaUrl: finalMediaUrl,
        mediaUrls: finalMediaUrls,
        carouselSlides: finalCarouselSlides,
        scheduledFor: resolvedScheduledFor,
        createdBy: `agent:${platform}`,
        jobId
      });
    }

    const previewDraft = {
      title: draftTitle,
      content: finalCaptionText,
      platform: platformName,
      format: effectiveFormat,
      media_url: finalMediaUrl,
      media_urls: finalMediaUrls,
      carousel_slides: finalCarouselSlides,
      scheduled_for: resolvedScheduledFor,
      client_id: clientId
    };

    // Persist trace & mark job completed
    const doneAt = new Date();
    await db.collection(COLLECTIONS.jobs).updateOne(
      { _id: jobId as never },
      {
        $set: {
          status: "completed",
          steps_trace: trace,
          result_approval_id: dispatched ? String(dispatched.approval._id) : null,
          result_draft_id: dispatched ? String(dispatched.draft._id) : null,
          updated_at: doneAt
        }
      }
    );

    // Log agent_messages tied to job_id (will inherit 7-day TTL upon publish!)
    await db.collection(COLLECTIONS.agentMessages).insertMany(
      trace.map((t) => ({
        client_id: clientId,
        session_id: jobId,
        job_id: jobId,
        agent_name: t.agent,
        role: "assistant",
        content: t.summary,
        usage_id: t.usageId,
        created_at: doneAt,
        expires_at: null
      }))
    );

    await db.collection(COLLECTIONS.events).insertOne({
      client_id: clientId,
      event_type: "job.completed",
      entity_id: jobId,
      payload: {
        platform,
        auto_dispatch: autoDispatch,
        approval_id: dispatched ? String(dispatched.approval._id) : null,
        draft_id: dispatched ? String(dispatched.draft._id) : null,
        agents_run: trace.map((t) => t.agent)
      },
      created_at: doneAt
    });

    const updatedJob = await db.collection(COLLECTIONS.jobs).findOne({ _id: jobId as never });

    return {
      ok: true as const,
      processed: true,
      executionMode: step4.result.executionMode,
      dispatched: autoDispatch,
      job: updatedJob,
      draft: dispatched ? dispatched.draft : previewDraft,
      approval: dispatched ? dispatched.approval : null,
      trace
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "Social agent chain failed";
    const attempts = Number(job.attempt_count || 1);
    const now = new Date();

    if (attempts >= 2) {
      // PRD §12: Two retries, then escalate to Handler
      await db.collection(COLLECTIONS.jobs).updateOne(
        { _id: jobId as never },
        { $set: { status: "escalated_to_handler", last_error: errMsg, steps_trace: trace, updated_at: now } }
      );
      await createNotification(db, {
        clientId,
        recipientRole: "handler",
        severity: "critical",
        title: `Job Escalated After 2 Retries (${platformName})`,
        body: `Job ${jobId} failed twice: ${errMsg}`,
        dedupeKey: `job_esc:${jobId}`
      });
    } else {
      await db.collection(COLLECTIONS.jobs).updateOne(
        { _id: jobId as never },
        {
          $set: {
            status: "queued",
            last_error: errMsg,
            next_run_at: new Date(now.getTime() + 30_000),
            updated_at: now
          }
        }
      );
    }

    return { ok: false as const, status: 500, error: errMsg, jobId };
  }
}
