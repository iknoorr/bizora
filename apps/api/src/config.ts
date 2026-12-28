import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../../..");
export const EXTERNAL_ENV_PATH = "/Users/iknoorkaur/Desktop/Bizora/.env";

// Load external Bizora .env first (user-preferred path), then fall back to repo .env
const envPath = fs.existsSync(EXTERNAL_ENV_PATH)
  ? EXTERNAL_ENV_PATH
  : path.join(REPO_ROOT, ".env");
dotenv.config({ path: envPath });

function isConfiguredSecret(val: string | undefined): boolean {
  if (!val) return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (trimmed.includes("<username>") || trimmed.includes("<cluster>") || trimmed.startsWith("replace-with-")) {
    return false;
  }
  return true;
}

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || "127.0.0.1",
  nodeEnv: process.env.NODE_ENV || "development",
  mongodbUri: process.env.MONGODB_URI || "",
  mongodbDbName: process.env.MONGODB_DB_NAME || "bizora_prototype",
  jwtSecret: process.env.JWT_SECRET || "",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID || "",
  cloudflareApiToken: process.env.CLOUDFLARE_API_TOKEN || "",
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
  whatsappAccessToken: process.env.WHATSAPP_ACCESS_TOKEN || "",
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN || "bizora_wa_verify_2026",
  status: {
    mongodbConfigured: isConfiguredSecret(process.env.MONGODB_URI),
    jwtConfigured: isConfiguredSecret(process.env.JWT_SECRET),
    geminiConfigured: isConfiguredSecret(process.env.GEMINI_API_KEY),
    cloudflareConfigured:
      isConfiguredSecret(process.env.CLOUDFLARE_ACCOUNT_ID) &&
      isConfiguredSecret(process.env.CLOUDFLARE_API_TOKEN),
    whatsappConfigured:
      isConfiguredSecret(process.env.WHATSAPP_PHONE_NUMBER_ID) &&
      isConfiguredSecret(process.env.WHATSAPP_ACCESS_TOKEN)
  }
};
