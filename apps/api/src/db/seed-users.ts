import type { Db } from "mongodb";
import { COLLECTIONS } from "@bizora/shared";
import { hashPassword } from "../middleware/auth.js";

/**
 * Idempotent seed of Bizora prototype demo accounts across all 5 PRD roles
 * plus 2 isolated sample clients (Aarav Textiles & Urban Threads) for verifying
 * PRD Acceptance Test #3 (cross-tenant access isolation).
 */
export async function seedDemoAccounts(db: Db): Promise<{ clientsSeeded: number; usersSeeded: number }> {
  const now = new Date();
  let clientsSeeded = 0;
  let usersSeeded = 0;

  const demoClients = [
    {
      _id: "cli_aarav_textiles",
      slug: "aarav-textiles",
      display_name: "Aarav Textiles",
      industry: "Textile & Apparel",
      plan_tier: "mid",
      status: "active",
      is_sample_data: true,
      anonymized_flag: true,
      last_inventory_sync_at: now
    },
    {
      _id: "cli_urban_threads",
      slug: "urban-threads",
      display_name: "Urban Threads",
      industry: "Fashion & Retail",
      plan_tier: "base",
      status: "active",
      is_sample_data: true,
      anonymized_flag: true,
      last_inventory_sync_at: now
    }
  ];

  for (const c of demoClients) {
    const res = await db.collection(COLLECTIONS.clients).updateOne(
      { _id: c._id as never },
      { $setOnInsert: { ...c, created_at: now, updated_at: now } },
      { upsert: true }
    );
    if (res.upsertedCount > 0) clientsSeeded += 1;
  }

  const demoPasswordHash = hashPassword("Bizora123");

  const demoUsers = [
    {
      _id: "usr_founder_rohan",
      client_id: null,
      email: "founder@bizora.in",
      name: "Rohan Kulkarni",
      title: "Founder & Account Lead",
      role: "founder",
      assigned_client_ids: ["cli_aarav_textiles", "cli_urban_threads"],
      active: true
    },
    {
      _id: "usr_handler_meera",
      client_id: null,
      email: "meera.iyer@bizora.in",
      name: "Meera Iyer",
      title: "Operations Handler",
      role: "handler",
      assigned_client_ids: ["cli_aarav_textiles", "cli_urban_threads"],
      active: true
    },
    {
      _id: "usr_owner_aarav",
      client_id: "cli_aarav_textiles",
      email: "aarav@aaravtextiles.in",
      name: "Aarav Mehta",
      title: "Owner",
      role: "client_owner",
      active: true
    },
    {
      _id: "usr_staff_aarav",
      client_id: "cli_aarav_textiles",
      email: "staff@aaravtextiles.in",
      name: "Kiran Joshi",
      title: "Store Staff",
      role: "client_staff",
      active: true
    },
    {
      _id: "usr_owner_urban",
      client_id: "cli_urban_threads",
      email: "priya@urbanthreads.in",
      name: "Priya Nair",
      title: "Owner",
      role: "client_owner",
      active: true
    },
    {
      _id: "usr_customer_sample",
      client_id: "cli_aarav_textiles",
      email: "customer@sample.bizora.in",
      name: "Sample Shopper",
      title: "End Customer",
      role: "end_customer",
      active: true
    }
  ];

  for (const u of demoUsers) {
    const res = await db.collection(COLLECTIONS.users).updateOne(
      { email: u.email },
      { $setOnInsert: { ...u, password_hash: demoPasswordHash, created_at: now, updated_at: now } },
      { upsert: true }
    );
    if (res.upsertedCount > 0) usersSeeded += 1;
  }

  // Seed 1 distinct baseline SKU per sample client for immediate isolation testing
  const sampleProducts = [
    {
      client_id: "cli_aarav_textiles",
      sku: "AT-SILK-001",
      title: "Handloom Mulberry Silk Stole — Terracotta",
      price_inr: 2450,
      stock_available: 18,
      stock_reserved: 0,
      stock_damaged: 0,
      low_stock_threshold: 5,
      is_sample_data: true,
      active: true
    },
    {
      client_id: "cli_urban_threads",
      sku: "UT-LINEN-001",
      title: "Organic Ivory Linen Kurta",
      price_inr: 1890,
      stock_available: 24,
      stock_reserved: 0,
      stock_damaged: 0,
      low_stock_threshold: 5,
      is_sample_data: true,
      active: true
    }
  ];

  for (const p of sampleProducts) {
    await db.collection(COLLECTIONS.products).updateOne(
      { client_id: p.client_id, sku: p.sku },
      { $setOnInsert: { ...p, created_at: now, updated_at: now } },
      { upsert: true }
    );
  }

  return { clientsSeeded, usersSeeded };
}
