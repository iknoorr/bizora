import { z } from "zod";

export const PlanTierSchema = z.enum(["base", "mid", "high"]);
export type PlanTier = z.infer<typeof PlanTierSchema>;

export interface PlanDefinition {
  tier: PlanTier;
  slug: "essential" | "growth" | "elite";
  displayName: string;
  tagline: string;
  setupFeeInr: number;
  monthlyFeeInr: number;
  priorityWeight: number;
  textBudgetCapInr: number;
  websiteScope: string;
  updatesPerMonth: number;
  maxProducts: number;
  channels: readonly string[];
  postsPerMonth: number;
  reelsPerMonth: number;
  blogsPerMonth: number;
  returnsPolicy: string;
  analyticsAndLowStock: boolean;
  restockAndBestSellerHighlights: boolean;
  shootsAndOfflineWork: boolean;
  activeAgentCount: number;
}

/**
 * Single source of truth for Bizora plans (PRD Section 6 & Section 12).
 * Prices are shown for prototype demonstration only; nothing is charged.
 */
export const PLANS_CONFIG: Record<PlanTier, PlanDefinition> = {
  base: {
    tier: "base",
    slug: "essential",
    displayName: "Bizora Essential",
    tagline: "Foundation",
    setupFeeInr: 29999,
    monthlyFeeInr: 12999,
    priorityWeight: 10,
    textBudgetCapInr: 900,
    websiteScope: "5 pages from standard parts",
    updatesPerMonth: 10,
    maxProducts: 100,
    channels: ["instagram", "facebook", "whatsapp"],
    postsPerMonth: 8,
    reelsPerMonth: 4,
    blogsPerMonth: 0,
    returnsPolicy: "Wrong or damaged only, via handler",
    analyticsAndLowStock: true,
    restockAndBestSellerHighlights: false,
    shootsAndOfflineWork: false,
    activeAgentCount: 27
  },
  mid: {
    tier: "mid",
    slug: "growth",
    displayName: "Bizora Growth",
    tagline: "Most Popular",
    setupFeeInr: 70000,
    monthlyFeeInr: 27999,
    priorityWeight: 20,
    textBudgetCapInr: 1800,
    websiteScope: "Store, larger library, custom home",
    updatesPerMonth: 20,
    maxProducts: 1000,
    channels: ["instagram", "facebook", "whatsapp", "youtube"],
    postsPerMonth: 12,
    reelsPerMonth: 6,
    blogsPerMonth: 4,
    returnsPolicy: "Returns and exchange enabled",
    analyticsAndLowStock: true,
    restockAndBestSellerHighlights: false,
    shootsAndOfflineWork: false,
    activeAgentCount: 28
  },
  high: {
    tier: "high",
    slug: "elite",
    displayName: "Bizora Elite",
    tagline: "Full-Scale",
    setupFeeInr: 199999,
    monthlyFeeInr: 74999,
    priorityWeight: 30,
    textBudgetCapInr: 4200,
    websiteScope: "Fully custom",
    updatesPerMonth: 40,
    maxProducts: 3000,
    channels: ["instagram", "facebook", "whatsapp", "youtube", "linkedin", "pinterest"],
    postsPerMonth: 20,
    reelsPerMonth: 12,
    blogsPerMonth: 6,
    returnsPolicy: "Returns and exchange enabled",
    analyticsAndLowStock: true,
    restockAndBestSellerHighlights: true,
    shootsAndOfflineWork: true,
    activeAgentCount: 30
  }
};

export const PLAN_LIST: PlanDefinition[] = [
  PLANS_CONFIG.base,
  PLANS_CONFIG.mid,
  PLANS_CONFIG.high
];
