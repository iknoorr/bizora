import type { Db } from "mongodb";
import { COLLECTIONS, PLANS_CONFIG, type Role } from "@bizora/shared";

export interface McpToolDefinition {
  name: string;
  description: string;
  readOnly: boolean;
  allowedRoles: Role[];
  inputSchema: Record<string, unknown>;
}

export interface McpCallContext {
  db: Db | null;
  role: Role;
  clientId?: string;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export const BIZORA_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "bizora_get_client_context",
    description: "Fetch exact client profile and active context file (with marked gaps) for a single client_id.",
    readOnly: true,
    allowedRoles: ["founder", "handler", "client_owner", "client_staff"],
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "Target client ID (overridden by server session for non-internal users)" }
      }
    }
  },
  {
    name: "bizora_query_inventory",
    description: "Exact read-only MongoDB query for products, prices, stock levels, and low-stock alerts (never edits stock).",
    readOnly: true,
    allowedRoles: ["founder", "handler", "client_owner", "client_staff"],
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string" },
        low_stock_only: { type: "boolean" },
        limit: { type: "number", maximum: 100 }
      }
    }
  },
  {
    name: "bizora_query_orders",
    description: "Exact read-only MongoDB query for orders, bill numbers, returns, and lost-in-transit status.",
    readOnly: true,
    allowedRoles: ["founder", "handler", "client_owner", "client_staff", "end_customer"],
    inputSchema: {
      type: "object",
      properties: {
        order_no: { type: "string" },
        status: { type: "string" },
        limit: { type: "number", maximum: 50 }
      }
    }
  },
  {
    name: "bizora_get_brand_assets",
    description: "Exact query for approved logos, brand colors, and primary brand kit assets (never RAG-guessed).",
    readOnly: true,
    allowedRoles: ["founder", "handler", "client_owner"],
    inputSchema: {
      type: "object",
      properties: {
        asset_type: { type: "string" }
      }
    }
  },
  {
    name: "bizora_search_knowledge",
    description: "Scoped RAG passage search hard-capped at max 5 chunks for this client + global handler playbooks.",
    readOnly: true,
    allowedRoles: ["founder", "handler", "client_owner"],
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "number", minimum: 1, maximum: 5 }
      }
    }
  },
  {
    name: "bizora_list_approvals",
    description: "List deliverables and daily social post approval states (including 5-case timer metadata).",
    readOnly: true,
    allowedRoles: ["founder", "handler", "client_owner"],
    inputSchema: {
      type: "object",
      properties: {
        final_outcome: { type: "string" }
      }
    }
  },
  {
    name: "bizora_log_usage",
    description: "Record an AI model invocation in usage_ledger with shadow production cost and budget cap checks.",
    readOnly: false,
    allowedRoles: ["founder", "handler"],
    inputSchema: {
      type: "object",
      required: ["agent_name", "route_key", "input_tokens", "output_tokens"],
      properties: {
        agent_name: { type: "string" },
        route_key: { type: "string" },
        input_tokens: { type: "number" },
        output_tokens: { type: "number" },
        images_generated: { type: "number" }
      }
    }
  },
  {
    name: "bizora_founder_report",
    description: "Founder-only fixed read-only cross-client report across jobs, approvals, orders, errors, and shadow costs.",
    readOnly: true,
    allowedRoles: ["founder"],
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "Optional filter for a specific client" }
      }
    }
  }
];

function resolveScopedClientId(ctx: McpCallContext, args: Record<string, unknown>): string | null {
  // Non-internal roles ALWAYS use server-injected clientId — never trust tool arguments
  if (ctx.role !== "founder" && ctx.role !== "handler") {
    return ctx.clientId || null;
  }
  const argCid = typeof args.client_id === "string" && args.client_id.trim() ? args.client_id.trim() : null;
  return argCid || ctx.clientId || null;
}

export async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpCallContext
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const def = BIZORA_MCP_TOOLS.find((t) => t.name === name);
  if (!def) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: `Unknown MCP tool: ${name}` }) }]
    };
  }

  if (!def.allowedRoles.includes(ctx.role)) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: `Access denied: role "${ctx.role}" cannot invoke "${name}".`
          })
        }
      ]
    };
  }

  if (!ctx.db) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: "MongoDB Atlas is not connected yet. Connect MongoDB on the Status Dashboard first."
          })
        }
      ]
    };
  }

  const db = ctx.db;

  if (name === "bizora_founder_report") {
    const filter = typeof args.client_id === "string" && args.client_id ? { client_id: args.client_id } : {};
    const [clients, pendingApprovals, openJobs, orders, usageCount] = await Promise.all([
      db.collection(COLLECTIONS.clients).countDocuments(),
      db.collection(COLLECTIONS.approvals).countDocuments({ ...filter, final_outcome: "pending" }),
      db.collection(COLLECTIONS.jobs).countDocuments({ ...filter, status: { $in: ["queued", "rate_limited_queued", "running"] } }),
      db.collection(COLLECTIONS.orders).countDocuments(filter),
      db.collection(COLLECTIONS.usageLedger).countDocuments(filter)
    ]);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            data_as_of: new Date().toISOString(),
            scope: filter.client_id || "all_clients",
            summary: { clients, pendingApprovals, openJobs, orders, usageLedgerEntries: usageCount },
            unrecordedNotice: "Metrics not stored in MongoDB are explicitly reported as not recorded."
          })
        }
      ]
    };
  }

  const clientId = resolveScopedClientId(ctx, args);
  if (!clientId) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: "Missing server-scoped client_id." }) }]
    };
  }

  if (name === "bizora_get_client_context") {
    const [clientDoc, activeContext] = await Promise.all([
      db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never }),
      db.collection(COLLECTIONS.contextVersions).findOne({ client_id: clientId, is_active: true })
    ]);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ client_id: clientId, client: clientDoc, activeContext })
        }
      ]
    };
  }

  if (name === "bizora_query_inventory") {
    const query: Record<string, unknown> = { client_id: clientId };
    if (typeof args.sku === "string" && args.sku.trim()) query.sku = args.sku.trim();
    if (args.low_stock_only === true) {
      query.$expr = { $lte: ["$stock_available", "$low_stock_threshold"] };
    }
    const limit = Math.min(Number(args.limit) || 50, 100);
    const items = await db.collection(COLLECTIONS.products).find(query).limit(limit).toArray();
    return {
      content: [{ type: "text", text: JSON.stringify({ client_id: clientId, count: items.length, items }) }]
    };
  }

  if (name === "bizora_query_orders") {
    const query: Record<string, unknown> = { client_id: clientId };
    if (typeof args.order_no === "string" && args.order_no.trim()) query.order_no = args.order_no.trim();
    if (typeof args.status === "string" && args.status.trim()) query.status = args.status.trim();
    const limit = Math.min(Number(args.limit) || 25, 50);
    const orders = await db.collection(COLLECTIONS.orders).find(query).sort({ created_at: -1 }).limit(limit).toArray();
    return {
      content: [{ type: "text", text: JSON.stringify({ client_id: clientId, count: orders.length, orders }) }]
    };
  }

  if (name === "bizora_get_brand_assets") {
    const query: Record<string, unknown> = { client_id: clientId };
    if (typeof args.asset_type === "string" && args.asset_type.trim()) query.asset_type = args.asset_type.trim();
    const assets = await db.collection(COLLECTIONS.brandAssets).find(query).toArray();
    return {
      content: [{ type: "text", text: JSON.stringify({ client_id: clientId, count: assets.length, assets }) }]
    };
  }

  if (name === "bizora_search_knowledge") {
    const q = typeof args.query === "string" ? args.query.trim() : "";
    const limit = Math.min(Math.max(1, Number(args.limit) || 5), 5);
    const baseScope = {
      $or: [
        { client_id: clientId, scope: "client" },
        { client_id: null, scope: "global" }
      ]
    };
    const filter = q
      ? { $and: [baseScope, { chunk_text: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") }] }
      : baseScope;
    const passages = await db
      .collection(COLLECTIONS.knowledgeChunks)
      .find(filter, { projection: { vector: 0 } })
      .limit(limit)
      .toArray();
    return {
      content: [{ type: "text", text: JSON.stringify({ client_id: clientId, max_passages: 5, passages }) }]
    };
  }

  if (name === "bizora_list_approvals") {
    const query: Record<string, unknown> = { client_id: clientId };
    if (typeof args.final_outcome === "string" && args.final_outcome.trim()) {
      query.final_outcome = args.final_outcome.trim();
    }
    const approvals = await db.collection(COLLECTIONS.approvals).find(query).sort({ sent_at: -1 }).limit(50).toArray();
    return {
      content: [{ type: "text", text: JSON.stringify({ client_id: clientId, count: approvals.length, approvals }) }]
    };
  }

  if (name === "bizora_log_usage") {
    const inputTokens = Math.max(0, Number(args.input_tokens) || 0);
    const outputTokens = Math.max(0, Number(args.output_tokens) || 0);
    const imagesGenerated = Math.max(0, Number(args.images_generated) || 0);
    const routeKey = String(args.route_key || "fast_check");
    const route = await db.collection(COLLECTIONS.modelRoutes).findOne({ route_key: routeKey });
    const prodRates = (route?.production as Record<string, Record<string, number>> | undefined)?.unit_cost_inr || {};
    const shadowTextCostInr =
      (inputTokens / 1_000_000) * (prodRates.input_per_1m || 5.1) +
      (outputTokens / 1_000_000) * (prodRates.output_per_1m || 20.4);
    const shadowImageCostInr = imagesGenerated * (prodRates.per_image || 3.4);

    const entry = {
      client_id: clientId,
      agent_name: String(args.agent_name || "unknown"),
      route_key: routeKey,
      env_executed: "prototype",
      metrics: { input_tokens: inputTokens, output_tokens: outputTokens, images_generated: imagesGenerated, requests: 1 },
      actual_cost_inr: 0,
      shadow_text_cost_inr: Number(shadowTextCostInr.toFixed(4)),
      shadow_prod_cost_inr: Number((shadowTextCostInr + shadowImageCostInr).toFixed(4)),
      plan_caps_inr: {
        base: PLANS_CONFIG.base.textBudgetCapInr,
        mid: PLANS_CONFIG.mid.textBudgetCapInr,
        high: PLANS_CONFIG.high.textBudgetCapInr
      },
      created_at: new Date()
    };
    const res = await db.collection(COLLECTIONS.usageLedger).insertOne(entry);
    return {
      content: [{ type: "text", text: JSON.stringify({ ok: true, id: res.insertedId, ...entry }) }]
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: "Unhandled MCP tool" }) }]
  };
}

export async function handleMcpJsonRpc(req: JsonRpcRequest, ctx: McpCallContext): Promise<JsonRpcResponse> {
  const id = req.id ?? null;

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "bizora-mcp-server", version: "0.1.0" }
      }
    };
  }

  if (req.method === "tools/list") {
    const visibleTools = BIZORA_MCP_TOOLS.filter((t) => t.allowedRoles.includes(ctx.role)).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema
    }));
    return { jsonrpc: "2.0", id, result: { tools: visibleTools } };
  }

  if (req.method === "tools/call") {
    const params = req.params || {};
    const name = String(params.name || "");
    const args = (params.arguments as Record<string, unknown>) || {};
    const result = await executeMcpTool(name, args, ctx);
    return { jsonrpc: "2.0", id, result };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` }
  };
}
