import { z } from "zod";

/**
 * Exact 5 platform roles defined in PRD Section 5.
 */
export const RoleSchema = z.enum([
  "founder",
  "handler",
  "client_owner",
  "client_staff",
  "end_customer"
]);

export type Role = z.infer<typeof RoleSchema>;

export const INTERNAL_ROLES: ReadonlySet<Role> = new Set(["founder", "handler"]);
export const CLIENT_ROLES: ReadonlySet<Role> = new Set(["client_owner", "client_staff"]);
