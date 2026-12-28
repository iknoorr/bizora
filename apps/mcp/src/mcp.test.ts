import test from "node:test";
import assert from "node:assert/strict";
import { BIZORA_MCP_TOOLS, handleMcpJsonRpc } from "./registry.js";

test("MCP Layer: exposes all 8 PRD-compliant Bizora tools", () => {
  assert.equal(BIZORA_MCP_TOOLS.length, 8);
});

test("MCP Layer: initialize & role-filtered tools/list enforce Founder-only guard", async () => {
  const initRes = await handleMcpJsonRpc(
    { jsonrpc: "2.0", id: 1, method: "initialize" },
    { db: null, role: "client_owner", clientId: "cli_a" }
  );
  assert.equal((initRes.result as Record<string, unknown>).protocolVersion, "2024-11-05");

  const ownerToolsRes = await handleMcpJsonRpc(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { db: null, role: "client_owner", clientId: "cli_a" }
  );
  const ownerNames = ((ownerToolsRes.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
  assert.ok(!ownerNames.includes("bizora_founder_report"), "Client owner must not see founder report tool");

  const founderToolsRes = await handleMcpJsonRpc(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    { db: null, role: "founder" }
  );
  const founderNames = ((founderToolsRes.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
  assert.ok(founderNames.includes("bizora_founder_report"), "Founder must see founder report tool");

  // Direct invocation by non-founder is rejected
  const denied = await handleMcpJsonRpc(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "bizora_founder_report", arguments: {} } },
    { db: null, role: "handler" }
  );
  assert.equal((denied.result as { isError?: boolean }).isError, true);
});
