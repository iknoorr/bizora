import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Role } from "@bizora/shared";
import { config } from "../config.js";

export interface SessionUser {
  sub: string;
  email: string;
  name: string;
  role: Role;
  clientId?: string;
}

const COOKIE_NAME = "bizora_session";

function getSigningSecret(): string {
  return config.jwtSecret || "bizora-local-dev-secret-change-in-env";
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

export function signSessionToken(payload: SessionUser): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000) })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${sig}`;
}

export function verifySessionToken(token: string): SessionUser | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto
    .createHmac("sha256", getSigningSecret())
    .update(`${header}.${body}`)
    .digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf-8")) as SessionUser;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function cookieSecurityFlags(): string {
  const isHttpsProd = process.env.VERCEL === "1" || config.nodeEnv === "production";
  return isHttpsProd ? "; Secure" : "";
}

export function setSessionCookie(reply: FastifyReply, user: SessionUser): void {
  const token = signSessionToken(user);
  reply.header(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${cookieSecurityFlags()}`
  );
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.header("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurityFlags()}`);
}

export function getSessionFromRequest(req: FastifyRequest): SessionUser | null {
  const cookies = parseCookieHeader(req.headers.cookie);
  const raw = cookies[COOKIE_NAME];
  if (!raw) return null;
  return verifySessionToken(raw);
}

export function requireAuth(allowedRoles?: readonly Role[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const session = getSessionFromRequest(req);
    if (!session) {
      return reply.status(401).send({ ok: false, error: "Authentication required" });
    }
    if (allowedRoles && !allowedRoles.includes(session.role)) {
      return reply.status(403).send({
        ok: false,
        error: `Access denied for role "${session.role}"`
      });
    }
    (req as FastifyRequest & { sessionUser?: SessionUser }).sessionUser = session;
  };
}
