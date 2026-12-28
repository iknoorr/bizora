import { MongoClient, type Db } from "mongodb";
import { config } from "../config.js";

let client: MongoClient | null = null;
let db: Db | null = null;
let lastError: string | null = null;

export interface MongoHealth {
  state: "connected" | "not_configured" | "error";
  dbName: string;
  error?: string;
}

export async function connectMongo(): Promise<Db | null> {
  if (db) return db;

  if (!config.status.mongodbConfigured) {
    lastError = "MONGODB_URI is not configured in .env yet";
    return null;
  }

  try {
    client = new MongoClient(config.mongodbUri, {
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: process.env.VERCEL === "1" ? 5 : 20
    });
    await client.connect();
    db = client.db(config.mongodbDbName);
    await db.command({ ping: 1 });
    lastError = null;
    return db;
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    client = null;
    db = null;
    return null;
  }
}

export function getDb(): Db | null {
  return db;
}

export function getMongoHealth(): MongoHealth {
  if (db) {
    return { state: "connected", dbName: config.mongodbDbName };
  }
  if (!config.status.mongodbConfigured) {
    return {
      state: "not_configured",
      dbName: config.mongodbDbName,
      error: "Copy .env.example to .env and add your MongoDB Atlas M0 MONGODB_URI."
    };
  }
  return {
    state: "error",
    dbName: config.mongodbDbName,
    error: lastError || "Unable to connect to MongoDB Atlas"
  };
}

export async function closeMongo(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

export async function reconnectMongo(newUri: string, dbName?: string): Promise<{ db: Db | null; error?: string }> {
  await closeMongo();
  config.mongodbUri = newUri.trim();
  if (dbName && dbName.trim()) {
    config.mongodbDbName = dbName.trim();
  }
  config.status.mongodbConfigured = true;
  const connected = await connectMongo();
  if (!connected) {
    return { db: null, error: lastError || "Could not connect to MongoDB Atlas" };
  }
  return { db: connected };
}
