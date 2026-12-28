import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");

const STATIC_ENTRIES = [
  "index.html",
  "status-dashboard.html",
  "assets",
  "auth-onboarding",
  "client-portal",
  "internal-portal",
  "landing-page",
  "shared",
  "staff-portal",
  "storefront"
];

fs.rmSync(publicDir, { recursive: true, force: true });
fs.mkdirSync(publicDir, { recursive: true });

let copiedCount = 0;
for (const entry of STATIC_ENTRIES) {
  const src = path.join(rootDir, entry);
  const dest = path.join(publicDir, entry);
  if (!fs.existsSync(src)) continue;
  fs.cpSync(src, dest, { recursive: true });
  copiedCount += 1;
}

console.log(`[prepare-vercel] Copied ${copiedCount} static frontend entries into public/`);
