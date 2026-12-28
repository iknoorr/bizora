import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { COLLECTIONS, INTERNAL_ROLES, PLANS_CONFIG, PlanTierSchema } from "@bizora/shared";
import { getDb } from "../db/index.js";
import {
  clearSessionCookie,
  getSessionFromRequest,
  hashPassword,
  requireAuth,
  setSessionCookie,
  verifyPassword,
  type SessionUser
} from "../middleware/auth.js";

const SignupSchema = z.object({
  fullName: z.string().min(2).max(100),
  businessName: z.string().min(2).max(120),
  email: z.string().email(),
  password: z.string().min(6).max(100),
  planTier: PlanTierSchema.default("mid")
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

function toSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) +
    "-" +
    crypto.randomBytes(2).toString("hex")
  );
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  // Returns current logged-in user + live business & plan info from MongoDB
  app.get("/api/auth/me", async (req) => {
    const session = getSessionFromRequest(req);
    if (!session) {
      return { authenticated: false, user: null, client: null, plan: null };
    }

    const db = getDb();
    let clientDoc = null;
    let plan = null;

    if (db && session.clientId) {
      clientDoc = await db.collection(COLLECTIONS.clients).findOne({ _id: session.clientId as never });
      const tier = (clientDoc?.plan_tier as "base" | "mid" | "high") || "mid";
      plan = PLANS_CONFIG[tier];
    }

    return {
      authenticated: true,
      user: session,
      client: clientDoc
        ? {
            id: String(clientDoc._id),
            displayName: String(clientDoc.display_name || "Bizora Client"),
            slug: String(clientDoc.slug || ""),
            planTier: String(clientDoc.plan_tier || "mid"),
            isSampleData: Boolean(clientDoc.is_sample_data ?? true)
          }
        : null,
      plan
    };
  });

  // Client Owner Signup -> creates Client + User + Audit Log + sets HttpOnly cookie
  app.post("/api/auth/signup", async (req, reply) => {
    const db = getDb();
    if (!db) {
      return reply.status(503).send({ ok: false, error: "Backend storage is not connected." });
    }
    const parsed = SignupSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        error: "Please fill in your name, business name, valid email, and a password (6+ characters).",
        issues: parsed.error.issues
      });
    }
    const { fullName, businessName, email, password, planTier } = parsed.data;
    const normalizedEmail = email.toLowerCase().trim();

    const existing = await db.collection(COLLECTIONS.users).findOne({ email: normalizedEmail });
    if (existing) {
      return reply.status(409).send({ ok: false, error: "An account with this email already exists. Try logging in instead." });
    }

    const clientId = `cli_${crypto.randomBytes(6).toString("hex")}`;
    const userId = `usr_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date();

    await db.collection(COLLECTIONS.clients).insertOne({
      _id: clientId as never,
      slug: toSlug(businessName),
      display_name: businessName,
      plan_tier: planTier,
      status: "active",
      is_sample_data: true,
      anonymized_flag: true,
      created_at: now,
      updated_at: now
    });

    await db.collection(COLLECTIONS.users).insertOne({
      _id: userId as never,
      client_id: clientId,
      email: normalizedEmail,
      name: fullName,
      password_hash: hashPassword(password),
      role: "client_owner",
      active: true,
      created_at: now,
      updated_at: now
    });

    await db.collection(COLLECTIONS.auditLog).insertOne({
      client_id: clientId,
      actor_user_id: userId,
      actor_role: "client_owner",
      action: "auth.signup",
      resource_type: "client",
      resource_id: clientId,
      created_at: now
    });

    const sessionUser: SessionUser = {
      sub: userId,
      email: normalizedEmail,
      name: fullName,
      role: "client_owner",
      clientId
    };
    setSessionCookie(reply, sessionUser);

    return reply.status(201).send({
      ok: true,
      user: sessionUser,
      clientId,
      businessName,
      plan: PLANS_CONFIG[planTier]
    });
  });

  // Client Portal Login (client_owner, client_staff, end_customer — also allows internal testing)
  app.post("/api/auth/login", async (req, reply) => {
    const db = getDb();
    if (!db) {
      return reply.status(503).send({ ok: false, error: "Backend storage is not connected." });
    }
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ ok: false, error: "Enter a valid email and password." });
    }
    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const userDoc = await db.collection(COLLECTIONS.users).findOne({ email: normalizedEmail, active: true });
    if (!userDoc || !verifyPassword(parsed.data.password, String(userDoc.password_hash || ""))) {
      return reply.status(401).send({ ok: false, error: "Invalid email or password." });
    }

    const sessionUser: SessionUser = {
      sub: String(userDoc._id),
      email: String(userDoc.email),
      name: String(userDoc.name || "Bizora User"),
      role: userDoc.role,
      clientId: userDoc.client_id ? String(userDoc.client_id) : undefined
    };
    setSessionCookie(reply, sessionUser);

    await db.collection(COLLECTIONS.auditLog).insertOne({
      client_id: sessionUser.clientId || null,
      actor_user_id: sessionUser.sub,
      actor_role: sessionUser.role,
      action: "auth.login",
      resource_type: "session",
      resource_id: sessionUser.sub,
      created_at: new Date()
    });

    return { ok: true, user: sessionUser };
  });

  // Strict Internal Team Login (Founder & Handler ONLY — rejects client/customer accounts with 403)
  app.post("/api/auth/internal/login", async (req, reply) => {
    const db = getDb();
    if (!db) {
      return reply.status(503).send({ ok: false, error: "Backend storage is not connected." });
    }
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ ok: false, error: "Enter a valid Bizora work email and password." });
    }
    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const userDoc = await db.collection(COLLECTIONS.users).findOne({ email: normalizedEmail, active: true });
    if (!userDoc || !verifyPassword(parsed.data.password, String(userDoc.password_hash || ""))) {
      return reply.status(401).send({ ok: false, error: "Invalid team email or password." });
    }
    if (!INTERNAL_ROLES.has(userDoc.role)) {
      return reply.status(403).send({
        ok: false,
        error: "This portal is restricted to Bizora Founder and Handler accounts."
      });
    }

    const sessionUser: SessionUser = {
      sub: String(userDoc._id),
      email: String(userDoc.email),
      name: String(userDoc.name || "Bizora Team"),
      role: userDoc.role,
      clientId: undefined
    };
    setSessionCookie(reply, sessionUser);

    await db.collection(COLLECTIONS.auditLog).insertOne({
      client_id: null,
      actor_user_id: sessionUser.sub,
      actor_role: sessionUser.role,
      action: "auth.internal_login",
      resource_type: "session",
      resource_id: sessionUser.sub,
      created_at: new Date()
    });

    return { ok: true, user: sessionUser };
  });

  // Founder-only RBAC verification route (PRD Section 5 & 16)
  app.get(
    "/api/founder/access-check",
    { preHandler: requireAuth(["founder"]) },
    async (req) => {
      const user = (req as typeof req & { sessionUser?: SessionUser }).sessionUser!;
      return {
        ok: true,
        role: user.role,
        message: "Founder access granted."
      };
    }
  );

  app.post("/api/auth/logout", async (_req, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });
}
