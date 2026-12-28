import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { MongoClient, type Db } from "mongodb";
import type { Role } from "@bizora/shared";
import { handleMcpJsonRpc, type JsonRpcRequest } from "./registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const externalEnv = "/Users/iknoorkaur/Desktop/Bizora/.env";
dotenv.config({
  path: fs.existsSync(externalEnv) ? externalEnv : path.resolve(__dirname, "../../../.env")
});

async function startStdioServer() {
  let db: Db | null = null;
  let client: MongoClient | null = null;
  const uri = process.env.MONGODB_URI || "";
  const dbName = process.env.MONGODB_DB_NAME || "bizora_prototype";

  if (uri.startsWith("mongodb+srv://") || uri.startsWith("mongodb://")) {
    try {
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
      await client.connect();
      db = client.db(dbName);
    } catch (err) {
      console.error("[bizora-mcp] MongoDB connection warning:", err instanceof Error ? err.message : String(err));
    }
  }

  const role = (process.env.MCP_DEFAULT_ROLE as Role) || "handler";
  const clientId = process.env.MCP_DEFAULT_CLIENT_ID || undefined;

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      if (req.method === "notifications/initialized") return;
      const res = await handleMcpJsonRpc(req, { db, role, clientId });
      process.stdout.write(JSON.stringify(res) + "\n");
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" }
        }) + "\n"
      );
    }
  });

  rl.on("close", async () => {
    if (client) await client.close();
  });
}

startStdioServer();
