import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  BIZORA_MCP_TOOLS,
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  type JsonRpcRequest
} from "@bizora/mcp";
import { getDb, getMongoHealth } from "../db/index.js";
import { requireAuth, type SessionUser } from "../middleware/auth.js";

type AuthedReq = FastifyRequest & { sessionUser?: SessionUser };

export async function registerMcpRoutes(app: FastifyInstance): Promise<void> {
  // Public inspector for Status Dashboard
  app.get("/api/mcp/status", async () => {
    const dbHealth = getMongoHealth();
    return {
      ok: true,
      serverName: "bizora-mcp-server",
      protocolVersion: MCP_PROTOCOL_VERSION,
      transports: ["stdio (apps/mcp/dist/stdio-server.js)", "http-jsonrpc (POST /api/mcp/rpc)"],
      databaseState: dbHealth.state,
      toolCount: BIZORA_MCP_TOOLS.length,
      tools: BIZORA_MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        readOnly: t.readOnly,
        allowedRoles: t.allowedRoles
      }))
    };
  });

  // Authenticated MCP JSON-RPC 2.0 endpoint — enforces session role & server-injected client_id
  app.post(
    "/api/mcp/rpc",
    { preHandler: requireAuth(["founder", "handler", "client_owner", "client_staff", "end_customer"]) },
    async (req, reply) => {
      const user = (req as AuthedReq).sessionUser!;
      const body = req.body as JsonRpcRequest;
      if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
        return reply.status(400).send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" }
        });
      }
      const res = await handleMcpJsonRpc(body, {
        db: getDb(),
        role: user.role,
        clientId: user.clientId
      });
      return res;
    }
  );
}
