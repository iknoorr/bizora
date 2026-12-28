import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS } from "@bizora/shared";
import { buildServer } from "./server.js";
import { connectMongo, getDb, initializeDatabase, seedDemoAccounts } from "./db/index.js";

async function loginAs(
  app: Awaited<ReturnType<typeof buildServer>>,
  email: string,
  password: string,
  internal = false
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: internal ? "/api/auth/internal/login" : "/api/auth/login",
    payload: { email, password }
  });
  assert.equal(res.statusCode, 200, `Login failed for ${email}: ${res.body}`);
  const setCookie = res.headers["set-cookie"];
  const raw = Array.isArray(setCookie) ? setCookie[0] : String(setCookie || "");
  return raw.split(";")[0];
}

test("Stage 4 Feature 4.2 (PRD Test #2 Social): Priority queue (High/Mid before Base), plan channel gating, Handler trends, 6-agent Social Chain, usage_ledger logging, and live Calendar", async () => {
  const db = await connectMongo();
  assert.ok(db, "MongoDB Atlas must be connected for Stage 4.2 verification");
  await initializeDatabase(db);
  await seedDemoAccounts(db);

  const app = await buildServer();
  const createdJobIds: string[] = [];
  const createdDraftIds: string[] = [];
  const createdApprovalIds: string[] = [];
  const createdTrendIds: string[] = [];

  try {
    const handlerCookie = await loginAs(app, "meera.iyer@bizora.in", "Bizora123", true);
    const aaravCookie = await loginAs(app, "aarav@aaravtextiles.in", "Bizora123", false);
    const priyaCookie = await loginAs(app, "priya@urbanthreads.in", "Bizora123", false);

    // 1. Plan Channel Gating (PRD §6):
    // Urban Threads (Base) -> YouTube & LinkedIn must be blocked with 403
    const baseYtBlocked = await app.inject({
      method: "POST",
      url: "/api/agents/social/run",
      headers: { cookie: priyaCookie },
      payload: { platform: "YouTube", topic: "Base YT test", run_now: false }
    });
    assert.equal(baseYtBlocked.statusCode, 403, "Base plan must block YouTube");

    const midLiBlocked = await app.inject({
      method: "POST",
      url: "/api/agents/social/run",
      headers: { cookie: aaravCookie },
      payload: { platform: "LinkedIn", topic: "Mid LI test", run_now: false }
    });
    assert.equal(midLiBlocked.statusCode, 403, "Mid plan must block LinkedIn");

    // 2. Handler-typed Trend (PRD §8 Prototype Limits)
    const trendRes = await app.inject({
      method: "POST",
      url: "/api/trends",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        topic: "Winter Handloom Layering",
        notes: "Highlight lightweight mulberry silk stoles over kurtas"
      }
    });
    assert.equal(trendRes.statusCode, 201, trendRes.body);
    createdTrendIds.push(trendRes.json().trend._id);

    // 3. Priority Queue ("High first, then first come" — PRD §7):
    // Clear any leftover queued jobs first, then queue Base (weight 10) FIRST and Mid (weight 20) SECOND
    await db.collection(COLLECTIONS.jobs).updateMany({ status: "queued" }, { $set: { status: "completed" } });

    const qBase = await app.inject({
      method: "POST",
      url: "/api/agents/social/run",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_urban_threads",
        platform: "Instagram",
        topic: "Base Queued First",
        run_now: false
      }
    });
    assert.equal(qBase.statusCode, 201);
    const baseJobId = qBase.json().job._id;
    createdJobIds.push(baseJobId);
    assert.equal(qBase.json().job.priority_weight, 10);

    const qMid = await app.inject({
      method: "POST",
      url: "/api/agents/social/run",
      headers: { cookie: handlerCookie },
      payload: {
        client_id: "cli_aarav_textiles",
        platform: "Instagram",
        topic: "Mid Queued Second — Should Run First",
        run_now: false
      }
    });
    assert.equal(qMid.statusCode, 201);
    const midJobId = qMid.json().job._id;
    createdJobIds.push(midJobId);
    assert.equal(qMid.json().job.priority_weight, 20);

    // Pop 1st job via Orchestrator -> MUST execute Mid (weight 20) before earlier Base (weight 10)!
    const pop1 = await app.inject({
      method: "POST",
      url: "/api/agents/orchestrator/process-next",
      headers: { cookie: handlerCookie },
      payload: {}
    });
    assert.equal(pop1.statusCode, 200, pop1.body);
    const p1 = pop1.json();
    assert.equal(p1.processed, true);
    assert.equal(p1.job._id, midJobId, "Higher-priority plan job MUST run before earlier lower-priority job");
    assert.equal(p1.trace.length, 6, "All 6 agents (orchestrator, social_manager, content_planner, instagram, feedback, qa) must run");
    assert.deepEqual(
      p1.trace.map((t: { agent: string }) => t.agent),
      ["orchestrator", "social_manager", "content_planner", "instagram", "feedback", "qa"]
    );
    createdDraftIds.push(p1.draft._id);
    createdApprovalIds.push(p1.approval._id);

    // Verify every single agent call was logged to usage_ledger (PRD Test #8)
    const usageDocs = await db.collection(COLLECTIONS.usageLedger).find({ job_id: midJobId }).toArray();
    assert.equal(usageDocs.length, 6, `Expected 6 usage_ledger entries for job ${midJobId}, got ${usageDocs.length}`);

    // Verify Handler trend was woven into caption/plan
    assert.match(String(p1.draft.content), /Winter Handloom Layering/i, "Content Planner/Instagram should use Handler-typed trend");

    // Verify draft appears in live Calendar API for Aarav
    const calRes = await app.inject({
      method: "GET",
      url: "/api/calendar",
      headers: { cookie: aaravCookie }
    });
    assert.equal(calRes.statusCode, 200);
    assert.ok(
      calRes.json().posts.some((p: { id: string }) => p.id === p1.draft._id),
      "Generated post must appear in live Content Calendar API"
    );

    // Pop 2nd job -> now runs Base job cleanly!
    const pop2 = await app.inject({
      method: "POST",
      url: "/api/agents/orchestrator/process-next",
      headers: { cookie: handlerCookie },
      payload: {}
    });
    assert.equal(pop2.statusCode, 200);
    assert.equal(pop2.json().job._id, baseJobId);
    createdDraftIds.push(pop2.json().draft._id);
    createdApprovalIds.push(pop2.json().approval._id);
  } finally {
    await app.close();
    const dbRef = getDb();
    if (dbRef) {
      await Promise.all([
        createdJobIds.length
          ? dbRef.collection(COLLECTIONS.jobs).deleteMany({ _id: { $in: createdJobIds as never[] } })
          : Promise.resolve(),
        createdJobIds.length
          ? dbRef.collection(COLLECTIONS.agentMessages).deleteMany({ job_id: { $in: createdJobIds } })
          : Promise.resolve(),
        createdJobIds.length
          ? dbRef.collection(COLLECTIONS.usageLedger).deleteMany({ job_id: { $in: createdJobIds } })
          : Promise.resolve(),
        createdDraftIds.length
          ? dbRef.collection(COLLECTIONS.drafts).deleteMany({ _id: { $in: createdDraftIds as never[] } })
          : Promise.resolve(),
        createdApprovalIds.length
          ? dbRef.collection(COLLECTIONS.approvals).deleteMany({ _id: { $in: createdApprovalIds as never[] } })
          : Promise.resolve(),
        createdApprovalIds.length
          ? dbRef
              .collection(COLLECTIONS.notifications)
              .deleteMany({ "whatsapp_payload.approval_id": { $in: createdApprovalIds } })
          : Promise.resolve(),
        createdTrendIds.length
          ? dbRef.collection(COLLECTIONS.trends).deleteMany({ _id: { $in: createdTrendIds as never[] } })
          : Promise.resolve()
      ]);
    }
  }
});
