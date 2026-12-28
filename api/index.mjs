import { buildServer } from "../apps/api/dist/server.js";
import { connectMongo, seedDemoAccounts } from "../apps/api/dist/db/index.js";
import { initializeDatabase } from "../apps/api/dist/db/init-indexes.js";

let readyAppPromise = null;

async function getReadyApp() {
  if (!readyAppPromise) {
    readyAppPromise = (async () => {
      const db = await connectMongo();
      if (db) {
        await initializeDatabase(db);
        await seedDemoAccounts(db);
      }
      const app = await buildServer({ serverless: true });
      await app.ready();
      return app;
    })().catch((err) => {
      readyAppPromise = null;
      throw err;
    });
  }
  return readyAppPromise;
}

export default async function handler(req, res) {
  const app = await getReadyApp();
  app.server.emit("request", req, res);
}
