import assert from "node:assert/strict";
import { COLLECTIONS } from "@bizora/shared";
import { closeMongo, connectMongo } from "../db/index.js";
import { runBrandAgentChain } from "../ai/brand-chain.js";
import { recordApprovalDecision } from "../services/approval-engine.js";

async function runStage71Tests() {
  const db = await connectMongo();
  assert.ok(db, "MongoDB Atlas must be connected for Stage 7.1 tests");

  const clientId = "cli_aarav_textiles";
  const origClient = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
  assert.ok(origClient, "Aarav Textiles client required");

  const createdDraftIds: string[] = [];
  const createdApprovalIds: string[] = [];
  const createdJobIds: string[] = [];
  const createdAssetIds: string[] = [];

  try {
    // 1. LOGO AGENT (PRD §7: 3 options, 4 rounds, VTracer SVG, client approves)
    const logoRes = await runBrandAgentChain(db, {
      clientId,
      mode: "logo",
      direction: "Heritage handloom luxury with warm terracotta and charcoal",
      actorUserId: "usr_qa_handler",
      actorRole: "handler",
      autoDispatch: true
    });
    assert.equal(logoRes.ok, true, `Logo generation failed: ${JSON.stringify(logoRes)}`);
    if (!logoRes.ok || logoRes.mode !== "logo") throw new Error("unreachable");

    assert.equal(logoRes.options.length, 3, "Logo must generate EXACTLY 3 vector options (PRD §7)");
    assert.equal(logoRes.max_rounds, 4, "Logo max rounds must be 4 (PRD §7)");
    assert.ok(logoRes.approval?._id, "Logo must create an approval record");
    createdJobIds.push(logoRes.job_id);
    if (logoRes.draft?._id) createdDraftIds.push(String(logoRes.draft._id));
    if (logoRes.approval?._id) createdApprovalIds.push(String(logoRes.approval._id));

    for (const opt of logoRes.options) {
      assert.ok(opt.svg_url.startsWith("/api/media/ast_"), "Each logo option must be stored as /api/media/ SVG asset");
      const assetId = opt.svg_url.replace("/api/media/", "");
      createdAssetIds.push(assetId);
      const assetDoc = (await db.collection(COLLECTIONS.brandAssets).findOne({ _id: assetId as never })) as Record<string, unknown> | null;
      assert.equal(assetDoc?.mime_type, "image/svg+xml", "Logo asset must be pure vector SVG");
    }

    // Verify logo_vectorize logged in usage_ledger (PRD Test #8)
    const vecLogs = await db.collection(COLLECTIONS.usageLedger).countDocuments({
      client_id: clientId,
      job_id: logoRes.job_id,
      route_key: "logo_vectorize"
    });
    assert.equal(vecLogs, 3, "All 3 VTracer SVG vectorizations must be logged in usage_ledger");

    // Client Owner approves logo -> publishes & persists published_logo
    const decLogo = await recordApprovalDecision(db, {
      approvalId: String(logoRes.approval._id),
      actorUserId: "usr_aarav",
      actorRole: "client_owner",
      decision: "approved"
    });
    assert.equal(decLogo.ok, true);
    if (decLogo.ok) {
      assert.equal(decLogo.approval?.final_outcome, "published", "Client approval must finalize Logo as published");
    }
    const clientAfterLogo = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
    assert.ok(clientAfterLogo?.published_logo, "Approved logo must persist on client profile");
    console.log("PASS 1/2: Logo Agent generated 3 VTracer vector SVGs (max 4 rounds), logged usage_ledger, and published on Client approval.");

    // 2. BRAND KIT AGENT (PRD §7: 2 rounds, client approves)
    const kitRes = await runBrandAgentChain(db, {
      clientId,
      mode: "brand_kit",
      direction: "Warm minimal editorial craft",
      actorUserId: "usr_qa_handler",
      actorRole: "handler",
      autoDispatch: true
    });
    assert.equal(kitRes.ok, true, `Brand Kit generation failed: ${JSON.stringify(kitRes)}`);
    if (!kitRes.ok || kitRes.mode !== "brand_kit") throw new Error("unreachable");

    assert.equal(kitRes.max_rounds, 2, "Brand Kit max rounds must be 2 (PRD §7)");
    assert.equal(kitRes.brand_kit.swatches.length, 5, "Brand Kit must include 5 color swatches");
    assert.ok(kitRes.brand_kit.board_svg_url.startsWith("/api/media/ast_"), "Brand Kit board SVG must be saved");
    createdJobIds.push(kitRes.job_id);
    if (kitRes.draft?._id) createdDraftIds.push(String(kitRes.draft._id));
    if (kitRes.approval?._id) createdApprovalIds.push(String(kitRes.approval._id));
    createdAssetIds.push(kitRes.brand_kit.board_svg_url.replace("/api/media/", ""));

    const decKit = await recordApprovalDecision(db, {
      approvalId: String(kitRes.approval?._id),
      actorUserId: "usr_aarav",
      actorRole: "client_owner",
      decision: "approved"
    });
    assert.equal(decKit.ok, true);
    if (decKit.ok) {
      assert.equal(decKit.approval?.final_outcome, "published", "Client approval must finalize Brand Kit as published");
    }
    const clientAfterKit = await db.collection(COLLECTIONS.clients).findOne({ _id: clientId as never });
    assert.ok(clientAfterKit?.published_brand_kit, "Approved Brand Kit must persist on client profile");
    console.log("PASS 2/2: Brand Kit Agent generated 5-swatch palette + typography + SVG board (max 2 rounds) and published on Client approval.");

    console.log("\n✅ ALL STAGE 7.1 BRAND & LOGO VTRACER SVG ASSERTIONS PASSED!");
  } finally {
    if (createdDraftIds.length) await db.collection(COLLECTIONS.drafts).deleteMany({ _id: { $in: createdDraftIds as never[] } });
    if (createdApprovalIds.length) await db.collection(COLLECTIONS.approvals).deleteMany({ _id: { $in: createdApprovalIds as never[] } });
    if (createdJobIds.length) {
      await db.collection(COLLECTIONS.jobs).deleteMany({ _id: { $in: createdJobIds as never[] } });
      await db.collection(COLLECTIONS.usageLedger).deleteMany({ job_id: { $in: createdJobIds } });
    }
    if (createdAssetIds.length) await db.collection(COLLECTIONS.brandAssets).deleteMany({ _id: { $in: createdAssetIds as never[] } });
    await db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      {
        $set: {
          published_logo: origClient.published_logo ?? null,
          published_brand_kit: origClient.published_brand_kit ?? null
        }
      }
    );
    await closeMongo();
  }
}

runStage71Tests().catch((err) => {
  console.error("Stage 7.1 Test FAILED:", err);
  process.exit(1);
});
