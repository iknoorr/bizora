import crypto from "node:crypto";
import type { Db } from "mongodb";
import { COLLECTIONS, type Role } from "@bizora/shared";
import { createNotification } from "./notifications.js";
import { sendWhatsAppApprovalMessage } from "./whatsapp-approvals.js";
import { sendApprovalEmail } from "./email-approvals.js";

export type DeliverableType =
  | "social_post"
  | "logo"
  | "brand_kit"
  | "website"
  | "website_update"
  | "blog"
  | "seo_change"
  | "review_reply"
  | "extra_quote";

export type ApprovalRuleType =
  | "daily_social"
  | "logo"
  | "brand_kit"
  | "website"
  | "website_update"
  | "seo_or_blog"
  | "review_reply"
  | "extra_request";

export type DecisionValue = "pending" | "approved" | "rejected";
export type FinalOutcome = "pending" | "published" | "held" | "stopped" | "revision_requested";

export interface CarouselSlide {
  slide_no: number;
  headline: string;
  body: string;
  image_url: string;
  visual_prompt?: string;
}

export interface CreateDraftApprovalInput {
  clientId: string;
  deliverableType: DeliverableType;
  ruleType?: ApprovalRuleType;
  platform: string;
  format: string;
  title: string;
  caption: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  carouselSlides?: CarouselSlide[] | null;
  scheduledFor?: string;
  createdBy: string;
  jobId?: string | null;
  roundNo?: number;
  quotedPriceInr?: number | null;
  websiteBlueprint?: Record<string, unknown> | null;
  brandPayload?: Record<string, unknown> | null;
  sentAt?: Date;
}

const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
const ONE_HOUR_MS = 1 * 60 * 60 * 1000;
const THIRTY_MINUTES_MS = 30 * 60 * 1000;
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export function inferRuleType(deliverableType: DeliverableType): ApprovalRuleType {
  switch (deliverableType) {
    case "social_post":
      return "daily_social";
    case "logo":
      return "logo";
    case "brand_kit":
      return "brand_kit";
    case "website":
      return "website";
    case "website_update":
      return "website_update";
    case "blog":
    case "seo_change":
      return "seo_or_blog";
    case "review_reply":
      return "review_reply";
    case "extra_quote":
      return "extra_request";
  }
}

export function maxRoundsForDeliverable(deliverableType: DeliverableType): number {
  switch (deliverableType) {
    case "logo":
      return 4;
    case "brand_kit":
      return 2;
    case "website":
      return 6;
    default:
      return 3;
  }
}

/**
 * Create a live draft + approval record in MongoDB and dispatch notifications.
 * Unposted drafts carry a 90-day TTL (`expires_at`). Posted content clears `expires_at` to null.
 */
export async function createDraftAndApproval(db: Db, input: CreateDraftApprovalInput) {
  const sentAt = input.sentAt || new Date();
  const ruleType = input.ruleType || inferRuleType(input.deliverableType);
  const maxRounds = maxRoundsForDeliverable(input.deliverableType);
  const roundNo = Math.max(1, input.roundNo || 1);

  const draftId = `drf_${crypto.randomBytes(6).toString("hex")}`;
  const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;

  const draftDoc = {
    _id: draftId as never,
    client_id: input.clientId,
    job_id: input.jobId || null,
    deliverable_type: input.deliverableType,
    platform: input.platform,
    format: input.format,
    title: input.title,
    content: input.caption,
    website_blueprint: input.websiteBlueprint ?? null,
    brand_payload: input.brandPayload ?? null,
    carousel_slides: Array.isArray(input.carouselSlides) && input.carouselSlides.length > 0 ? input.carouselSlides : null,
    media_urls:
      Array.isArray(input.mediaUrls) && input.mediaUrls.length > 0
        ? input.mediaUrls
        : input.mediaUrl
          ? [input.mediaUrl]
          : [],
    scheduled_for: input.scheduledFor || sentAt.toISOString(),
    round_no: roundNo,
    max_rounds: maxRounds,
    qa_result: { passed: true, notes: "Ready for approval" },
    status: "pending_approval",
    published_at: null,
    created_by: input.createdBy,
    created_at: sentAt,
    updated_at: sentAt,
    expires_at: new Date(sentAt.getTime() + NINETY_DAYS_MS) // PRD §12: 90-day TTL on unposted drafts
  };

  const approvalDoc = {
    _id: approvalId as never,
    client_id: input.clientId,
    draft_id: draftId,
    deliverable_type: input.deliverableType,
    rule_type: ruleType,
    handler_decision: "pending" as DecisionValue,
    handler_decided_at: null as Date | null,
    handler_decided_by: null as string | null,
    handler_comment: null as string | null,
    client_decision: "pending" as DecisionValue,
    client_decided_at: null as Date | null,
    client_decided_by: null as string | null,
    client_comment: null as string | null,
    founder_decision: "pending" as DecisionValue,
    founder_decided_at: null as Date | null,
    founder_decided_by: null as string | null,
    founder_comment: null as string | null,
    quoted_price_inr: input.quotedPriceInr ?? null,
    sent_at: sentAt,
    client_reminded_at: null as Date | null,
    handler_reminded_at: null as Date | null,
    final_outcome: "pending" as FinalOutcome,
    resolution_case: null as string | null,
    resolved_at: null as Date | null,
    created_at: sentAt,
    updated_at: sentAt
  };

  await Promise.all([
    db.collection(COLLECTIONS.drafts).insertOne(draftDoc),
    db.collection(COLLECTIONS.approvals).insertOne(approvalDoc)
  ]);

  // Notify relevant approvers immediately (in-app + WhatsApp per PRD §2 & §7)
  if (ruleType === "daily_social" || ruleType === "website_update") {
    await Promise.all([
      createNotification(db, {
        clientId: input.clientId,
        recipientRole: "client_owner",
        severity: "info",
        title: `Approval Needed: ${input.title}`,
        body: `New ${input.platform} ${input.format} is ready for your review.`,
        dedupeKey: `apr_sent_client:${approvalId}`
      }),
      createNotification(db, {
        clientId: input.clientId,
        recipientRole: "handler",
        severity: "info",
        title: `Internal QA Needed: ${input.title}`,
        body: `Sent to both Handler and Client together (${input.platform}).`,
        dedupeKey: `apr_sent_handler:${approvalId}`
      }),
      sendWhatsAppApprovalMessage(db, {
        clientId: input.clientId,
        approvalId,
        recipientRole: "client_owner",
        messageType: "approval_request",
        platform: input.platform,
        title: `Approval Needed: ${input.title}`,
        body: `${input.platform} (${input.format})\n"${input.caption.slice(0, 220)}"\n\nReply APPROVE to publish or REJECT <your feedback> to request changes.`,
        dedupeKey: `wa_sent_client:${approvalId}`
      }),
      sendApprovalEmail(db, {
        clientId: input.clientId,
        approvalId,
        recipientRole: "client_owner",
        messageType: "approval_request",
        platform: input.platform,
        title: `Approval Needed: ${input.title}`,
        body: `${input.platform} • ${input.format}\n\n${input.caption}\n\nClick "Approve & Publish" or "Request Changes" below.`,
        dedupeKey: `eml_sent_client:${approvalId}`
      })
    ]);
  } else if (ruleType === "website") {
    await Promise.all([
      createNotification(db, {
        clientId: input.clientId,
        recipientRole: "founder",
        severity: "info",
        title: `Founder Website Review Needed: ${input.title}`,
        body: `Full website build (Round ${roundNo}/${maxRounds}) requires Founder sign-off before Client approval.`,
        dedupeKey: `apr_sent_founder:${approvalId}`
      }),
      sendApprovalEmail(db, {
        clientId: input.clientId,
        approvalId,
        recipientRole: "founder",
        messageType: "approval_request",
        platform: "Website",
        title: `Founder Website Review Needed: ${input.title}`,
        body: `A full website build (Round ${roundNo}/${maxRounds}) is ready for Founder review before it goes to the Client Owner.\n\n${input.caption.slice(0, 400)}`,
        dedupeKey: `eml_sent_founder:${approvalId}`
      })
    ]);
  } else if (ruleType === "seo_or_blog" || ruleType === "review_reply") {
    await createNotification(db, {
      clientId: input.clientId,
      recipientRole: "handler",
      severity: "info",
      title: `Handler Sign-Off Needed: ${input.title}`,
      body: `${input.deliverableType} draft is ready for Handler approval.`,
      dedupeKey: `apr_sent_handler:${approvalId}`
    });
  } else {
    await createNotification(db, {
      clientId: input.clientId,
      recipientRole: "client_owner",
      severity: "info",
      title: `Client Approval Needed: ${input.title}`,
      body: `${input.title} is ready for your approval.`,
      dedupeKey: `apr_sent_client:${approvalId}`
    });
  }

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: input.clientId,
    event_type: "approval.dispatched",
    entity_id: approvalId,
    payload: { draft_id: draftId, rule_type: ruleType, platform: input.platform, title: input.title },
    created_at: sentAt
  });

  return { draft: draftDoc, approval: approvalDoc };
}

async function finalizeAsPublished(
  db: Db,
  approval: Record<string, unknown>,
  resolutionCase: string,
  now: Date
) {
  const approvalId = String(approval._id);
  const draftId = String(approval.draft_id);
  const clientId = String(approval.client_id);

  await db.collection(COLLECTIONS.approvals).updateOne(
    { _id: approvalId as never },
    {
      $set: {
        final_outcome: "published",
        resolution_case: resolutionCase,
        resolved_at: now,
        updated_at: now
      }
    }
  );

  // PRD §12: Posted content is kept permanently (expires_at = null)
  const draft = await db.collection(COLLECTIONS.drafts).findOneAndUpdate(
    { _id: draftId as never },
    {
      $set: {
        status: "published",
        published_at: now,
        expires_at: null,
        updated_at: now
      }
    },
    { returnDocument: "after" }
  );

  // Stage 6.1: When a Website or Website Update publishes, persist active website snapshot on client doc
  const dType = String(draft?.deliverable_type || approval.deliverable_type || "");
  if ((dType === "website" || dType === "website_update") && draft?.website_blueprint) {
    await db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      {
        $set: {
          published_website: {
            draft_id: draftId,
            approval_id: approvalId,
            title: String(draft.title || "Storefront"),
            published_at: now.toISOString(),
            round_no: Number(draft.round_no || 1),
            blueprint: draft.website_blueprint
          },
          updated_at: now
        }
      }
    );
  } else if (dType === "logo" && draft?.brand_payload) {
    // Stage 7.1: Persist approved vector SVG logo on client profile
    await db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      {
        $set: {
          published_logo: {
            draft_id: draftId,
            approval_id: approvalId,
            title: String(draft.title || "Logo"),
            published_at: now.toISOString(),
            round_no: Number(draft.round_no || 1),
            options: (draft.brand_payload as Record<string, unknown>).options || [],
            primary_svg_url: (Array.isArray(draft.media_urls) && draft.media_urls[0]) || null
          },
          updated_at: now
        }
      }
    );
  } else if (dType === "brand_kit" && draft?.brand_payload) {
    // Stage 7.1: Persist approved Brand Kit on client profile
    await db.collection(COLLECTIONS.clients).updateOne(
      { _id: clientId as never },
      {
        $set: {
          published_brand_kit: {
            draft_id: draftId,
            approval_id: approvalId,
            title: String(draft.title || "Brand Kit"),
            published_at: now.toISOString(),
            round_no: Number(draft.round_no || 1),
            brand_kit: (draft.brand_payload as Record<string, unknown>).brand_kit || null
          },
          updated_at: now
        }
      }
    );
  }

  // PRD §12: Schedule 7-day TTL purge on verbose job execution logs (keep compact approval record permanently!)
  const logExpiry = new Date(now.getTime() + SEVEN_DAYS_MS);
  if (draft?.job_id) {
    await db.collection(COLLECTIONS.agentMessages).updateMany(
      { client_id: clientId, job_id: draft.job_id },
      { $set: { expires_at: logExpiry } }
    );
  }

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: clientId,
    event_type: "approval.published",
    entity_id: approvalId,
    payload: { draft_id: draftId, resolution_case: resolutionCase },
    created_at: now,
    expires_at: logExpiry
  });

  await Promise.all([
    createNotification(db, {
      clientId,
      recipientRole: "client_owner",
      severity: "info",
      title: `Published: ${String(draft?.title || "Deliverable")}`,
      body: `Approved & published (${resolutionCase.replace(/_/g, " ")}).`,
      dedupeKey: `apr_pub:${approvalId}`
    }),
    sendWhatsAppApprovalMessage(db, {
      clientId,
      approvalId,
      recipientRole: "client_owner",
      messageType: "published_notice",
      platform: String(draft?.platform || "Social"),
      title: `Published: ${String(draft?.title || "Deliverable")}`,
      body: `Your ${String(draft?.platform || "social")} post is now approved and published.`,
      dedupeKey: `wa_pub:${approvalId}`
    }),
    sendApprovalEmail(db, {
      clientId,
      approvalId,
      recipientRole: "client_owner",
      messageType: "published_notice",
      platform: String(draft?.platform || "Social"),
      title: `Published: ${String(draft?.title || "Deliverable")}`,
      body: `Great news! Your ${String(draft?.platform || "social")} post "${String(draft?.title || "Deliverable")}" is now approved and marked Published.`,
      dedupeKey: `eml_pub:${approvalId}`
    })
  ]);
}

async function finalizeAsStopped(
  db: Db,
  approval: Record<string, unknown>,
  resolutionCase: string,
  actorRole: Role,
  comment: string | null,
  now: Date
) {
  const approvalId = String(approval._id);
  const draftId = String(approval.draft_id);
  const clientId = String(approval.client_id);

  await db.collection(COLLECTIONS.approvals).updateOne(
    { _id: approvalId as never },
    {
      $set: {
        final_outcome: "stopped",
        resolution_case: resolutionCase,
        resolved_at: now,
        updated_at: now
      }
    }
  );

  await db.collection(COLLECTIONS.drafts).updateOne(
    { _id: draftId as never },
    {
      $set: {
        status: "changes_requested",
        updated_at: now
      }
    }
  );

  // Save client-scoped feedback lesson so the Feedback agent learns from the rejection
  if (comment && comment.trim()) {
    await db.collection(COLLECTIONS.feedback).insertOne({
      _id: `fb_${crypto.randomBytes(6).toString("hex")}` as never,
      client_id: clientId,
      scope: "client",
      draft_id: draftId,
      author_role: actorRole,
      lesson_text: comment.trim(),
      deleted_at: null,
      deleted_by: null,
      created_at: now
    });
  }

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: clientId,
    event_type: "approval.stopped",
    entity_id: approvalId,
    payload: { draft_id: draftId, resolution_case: resolutionCase, actor_role: actorRole, comment: comment || null },
    created_at: now
  });

  await Promise.all([
    createNotification(db, {
      clientId,
      recipientRole: "handler",
      severity: "warn",
      title: `Stopped / Changes Requested`,
      body: comment ? `Feedback: "${comment}"` : `Approval ${approvalId} was rejected and stopped.`,
      dedupeKey: `apr_stop:${approvalId}`
    }),
    sendWhatsAppApprovalMessage(db, {
      clientId,
      approvalId,
      recipientRole: "client_owner",
      messageType: "stopped_notice",
      title: `Post Stopped — Revisions Requested`,
      body: comment
        ? `We have stopped publishing and saved your feedback: "${comment}".`
        : `Publishing was stopped as requested. Our team will revise the draft.`,
      dedupeKey: `wa_stop:${approvalId}`
    }),
    sendApprovalEmail(db, {
      clientId,
      approvalId,
      recipientRole: "client_owner",
      messageType: "stopped_notice",
      title: `Post Stopped — Revisions Requested`,
      body: comment
        ? `We have stopped publishing and saved your feedback for our team: "${comment}".`
        : `Publishing was stopped as requested. Our team will revise the draft and resend it for your approval.`,
      dedupeKey: `eml_stop:${approvalId}`
    })
  ]);
}

async function finalizeAsHeld(
  db: Db,
  approval: Record<string, unknown>,
  resolutionCase: string,
  now: Date
) {
  const approvalId = String(approval._id);
  const draftId = String(approval.draft_id);
  const clientId = String(approval.client_id);

  await db.collection(COLLECTIONS.approvals).updateOne(
    { _id: approvalId as never },
    {
      $set: {
        final_outcome: "held",
        resolution_case: resolutionCase,
        resolved_at: now,
        updated_at: now
      }
    }
  );

  await db.collection(COLLECTIONS.drafts).updateOne(
    { _id: draftId as never },
    {
      $set: {
        status: "held",
        updated_at: now
      }
    }
  );

  await db.collection(COLLECTIONS.events).insertOne({
    client_id: clientId,
    event_type: "approval.held",
    entity_id: approvalId,
    payload: { draft_id: draftId, resolution_case: resolutionCase },
    created_at: now
  });

  await createNotification(db, {
    clientId,
    recipientRole: "handler",
    severity: "warn",
    title: `Post Held — No Approval Received`,
    body: `Neither Handler nor Client replied within 4 hours for approval ${approvalId}. Held for manual Handler action.`,
    dedupeKey: `apr_held:${approvalId}`
  });
}

/**
 * Record an approval decision from an authenticated user and advance the PRD state machine.
 */
export async function recordApprovalDecision(
  db: Db,
  params: {
    approvalId: string;
    actorUserId: string;
    actorRole: Role;
    decision: "approved" | "rejected";
    comment?: string | null;
    now?: Date;
  }
) {
  const now = params.now || new Date();
  const approval = (await db
    .collection(COLLECTIONS.approvals)
    .findOne({ _id: params.approvalId as never })) as Record<string, unknown> | null;

  if (!approval) {
    return { ok: false as const, status: 404, error: "Approval record not found." };
  }

  const currentOutcome = String(approval.final_outcome || "pending");
  if (currentOutcome !== "pending" && currentOutcome !== "held") {
    return {
      ok: false as const,
      status: 409,
      error: `Approval is already finalized as "${currentOutcome}".`
    };
  }

  const ruleType = String(approval.rule_type || "daily_social") as ApprovalRuleType;
  const role = params.actorRole;

  // Enforce PRD role gates per rule_type
  if (ruleType === "website" && role === "handler") {
    return {
      ok: false as const,
      status: 403,
      error: "Full website builds require Founder review — Handlers cannot approve full websites."
    };
  }
  if (ruleType === "website" && role === "client_owner" && approval.founder_decision !== "approved") {
    return {
      ok: false as const,
      status: 403,
      error: "Full website builds require Founder review before Client Owner approval."
    };
  }
  if ((ruleType === "seo_or_blog" || ruleType === "review_reply") && role !== "handler" && role !== "founder") {
    return {
      ok: false as const,
      status: 403,
      error: "Only a Handler can approve SEO changes, blogs, or review replies."
    };
  }

  const updateFields: Record<string, unknown> = { updated_at: now };

  if (role === "client_owner") {
    updateFields.client_decision = params.decision;
    updateFields.client_decided_at = now;
    updateFields.client_decided_by = params.actorUserId;
    if (params.comment) updateFields.client_comment = params.comment;
  } else if (role === "handler") {
    updateFields.handler_decision = params.decision;
    updateFields.handler_decided_at = now;
    updateFields.handler_decided_by = params.actorUserId;
    if (params.comment) updateFields.handler_comment = params.comment;
  } else if (role === "founder") {
    if (ruleType === "website" || ruleType === "extra_request") {
      updateFields.founder_decision = params.decision;
      updateFields.founder_decided_at = now;
      updateFields.founder_decided_by = params.actorUserId;
      if (params.comment) updateFields.founder_comment = params.comment;
    } else {
      // Founder can also act as internal QA fallback for daily_social / seo if stepping in
      updateFields.handler_decision = params.decision;
      updateFields.handler_decided_at = now;
      updateFields.handler_decided_by = params.actorUserId;
      if (params.comment) updateFields.handler_comment = params.comment;
    }
  } else {
    return { ok: false as const, status: 403, error: `Role "${role}" cannot decide on approvals.` };
  }

  // Reopen a held item if Handler manually approves it later
  if (currentOutcome === "held" && params.decision === "approved") {
    updateFields.final_outcome = "pending";
  }

  const updated = (await db.collection(COLLECTIONS.approvals).findOneAndUpdate(
    { _id: params.approvalId as never },
    { $set: updateFields },
    { returnDocument: "after" }
  )) as Record<string, unknown>;

  // Case 5 (All rules): ANY rejection immediately stops publication!
  if (params.decision === "rejected") {
    const caseCode =
      ruleType === "daily_social"
        ? "case_5_rejected_stopped"
        : `rejected_by_${role}`;
    await finalizeAsStopped(db, updated, caseCode, role, params.comment || null, now);
  } else if (ruleType === "daily_social") {
    const handlerYes = updated.handler_decision === "approved";
    const clientYes = updated.client_decision === "approved";

    if (handlerYes && clientYes) {
      // Case 1: Both Handler and Client say Yes -> Publish immediately!
      await finalizeAsPublished(db, updated, "case_1_both_approved", now);
    } else if (clientYes && !handlerYes && !updated.handler_reminded_at) {
      // Case 3 trigger: Client approved first -> Remind Handler immediately; 30m countdown begins!
      await db.collection(COLLECTIONS.approvals).updateOne(
        { _id: params.approvalId as never },
        { $set: { handler_reminded_at: now, updated_at: now } }
      );
      await Promise.all([
        createNotification(db, {
          clientId: String(updated.client_id),
          recipientRole: "handler",
          severity: "warn",
          title: `Handler Reminder (30m Auto-Publish Window)`,
          body: `Client approved post ${params.approvalId}. Review within 30 minutes or it will auto-publish.`,
          dedupeKey: `apr_rem_handler:${params.approvalId}`
        }),
        sendWhatsAppApprovalMessage(db, {
          clientId: String(updated.client_id),
          approvalId: params.approvalId,
          recipientRole: "handler",
          messageType: "handler_reminder_30m",
          title: `Handler Reminder (30m Window)`,
          body: `Client approved post ${params.approvalId}. Approve or stop within 30 minutes before auto-publish.`,
          dedupeKey: `wa_rem_handler:${params.approvalId}`
        }),
        sendApprovalEmail(db, {
          clientId: String(updated.client_id),
          approvalId: params.approvalId,
          recipientRole: "handler",
          messageType: "handler_reminder_30m",
          title: `Handler Reminder (30-Min Auto-Publish Window)`,
          body: `The Client Owner approved post ${params.approvalId}. Please approve or request changes within 30 minutes before it auto-publishes.`,
          dedupeKey: `eml_rem_handler:${params.approvalId}`
        })
      ]);
      await db.collection(COLLECTIONS.events).insertOne({
        client_id: String(updated.client_id),
        event_type: "approval.handler_reminded",
        entity_id: params.approvalId,
        payload: { reason: "client_approved_first" },
        created_at: now
      });
    }
  } else if (ruleType === "seo_or_blog" || ruleType === "review_reply") {
    if (updated.handler_decision === "approved") {
      await finalizeAsPublished(db, updated, "handler_approved", now);
    }
  } else if (ruleType === "logo" || ruleType === "brand_kit" || ruleType === "website_update") {
    if (updated.client_decision === "approved") {
      await finalizeAsPublished(db, updated, "client_approved", now);
    }
  } else if (ruleType === "website") {
    if (updated.founder_decision === "approved" && updated.client_decision === "approved") {
      await finalizeAsPublished(db, updated, "founder_and_client_approved", now);
    } else if (role === "founder" && updated.founder_decision === "approved" && updated.client_decision === "pending") {
      // Founder passed the Website Review Gate -> notify Client Owner via in-app + Email for final whole-site approval!
      const websiteDraft = await db
        .collection(COLLECTIONS.drafts)
        .findOne({ _id: String(updated.draft_id) as never });
      const siteTitle = String(websiteDraft?.title || "Your New Website");
      await Promise.all([
        createNotification(db, {
          clientId: String(updated.client_id),
          recipientRole: "client_owner",
          severity: "info",
          title: `Website Ready for Your Final Approval: ${siteTitle}`,
          body: `Bizora's Founder has reviewed and approved your website build. Open Approvals to preview all pages and give your final approval.`,
          dedupeKey: `apr_web_client:${params.approvalId}`
        }),
        sendApprovalEmail(db, {
          clientId: String(updated.client_id),
          approvalId: params.approvalId,
          recipientRole: "client_owner",
          messageType: "approval_request",
          platform: "Website",
          title: `Website Ready for Your Final Approval: ${siteTitle}`,
          body: `Bizora's Founder has completed quality review of "${siteTitle}". Please review the live preview and click Approve & Publish or Request Changes.`,
          dedupeKey: `eml_web_client:${params.approvalId}`
        })
      ]);
    }
  }

  const finalApproval = await db
    .collection(COLLECTIONS.approvals)
    .findOne({ _id: params.approvalId as never });
  const finalDraft = await db
    .collection(COLLECTIONS.drafts)
    .findOne({ _id: String(approval.draft_id) as never });

  return { ok: true as const, approval: finalApproval, draft: finalDraft };
}

/**
 * Evaluate all pending `daily_social` approval timers (Cases 2, 3, and 4 from PRD §7 & §13 Test #7).
 * Designed to run on a 5-minute cron schedule OR via `/api/approvals/process-timers` with optional `now` override for deterministic testing.
 */
export async function processDailySocialTimers(
  db: Db,
  options?: { now?: Date; clientId?: string; approvalId?: string }
) {
  const now = options?.now || new Date();
  const query: Record<string, unknown> = {
    rule_type: "daily_social",
    final_outcome: "pending"
  };
  if (options?.clientId) query.client_id = options.clientId;
  if (options?.approvalId) query._id = options.approvalId as never;

  const pendingApprovals = await db.collection(COLLECTIONS.approvals).find(query).toArray();

  const summary = {
    evaluated: pendingApprovals.length,
    remindedClient: [] as string[],
    publishedCase2: [] as string[],
    publishedCase3: [] as string[],
    heldCase4: [] as string[]
  };

  for (const apr of pendingApprovals) {
    const id = String(apr._id);
    const clientId = String(apr.client_id);
    const sentAtMs = new Date(String(apr.sent_at || apr.created_at)).getTime();
    const elapsedSinceSent = now.getTime() - sentAtMs;

    const handlerYes = apr.handler_decision === "approved";
    const clientYes = apr.client_decision === "approved";
    const handlerPending = apr.handler_decision === "pending";
    const clientPending = apr.client_decision === "pending";

    // Case 3: Client said Yes, Handler silent -> after 30 minutes from handler_reminded_at, auto-publish!
    if (clientYes && handlerPending) {
      const remMs = apr.handler_reminded_at
        ? new Date(String(apr.handler_reminded_at)).getTime()
        : apr.client_decided_at
          ? new Date(String(apr.client_decided_at)).getTime()
          : sentAtMs;

      if (!apr.handler_reminded_at) {
        await db.collection(COLLECTIONS.approvals).updateOne(
          { _id: id as never },
          { $set: { handler_reminded_at: new Date(remMs), updated_at: now } }
        );
      }
      if (now.getTime() - remMs >= THIRTY_MINUTES_MS) {
        await finalizeAsPublished(db, apr, "case_3_client_approved_handler_timeout", now);
        summary.publishedCase3.push(id);
      }
      continue;
    }

    // Cases 2 & 4: Client has NOT replied yet (clientPending)
    if (clientPending) {
      // Step A: At t >= 3h, if client not yet reminded -> send Client reminder!
      if (!apr.client_reminded_at && elapsedSinceSent >= THREE_HOURS_MS) {
        const remindAt = new Date(sentAtMs + THREE_HOURS_MS);
        await db.collection(COLLECTIONS.approvals).updateOne(
          { _id: id as never },
          { $set: { client_reminded_at: remindAt, updated_at: now } }
        );
        await Promise.all([
          createNotification(db, {
            clientId,
            recipientRole: "client_owner",
            severity: "warn",
            title: `Reminder: Daily Social Post Awaiting Your Approval`,
            body: handlerYes
              ? `Your Handler approved this post. Reply within 1 hour or it will publish automatically.`
              : `Please review your daily social post within 1 hour (otherwise it will be held).`,
            dedupeKey: `apr_rem_client:${id}`
          }),
          sendWhatsAppApprovalMessage(db, {
            clientId,
            approvalId: id,
            recipientRole: "client_owner",
            messageType: "reminder_3h",
            title: `3-Hour Reminder: Post Awaiting Your Approval`,
            body: handlerYes
              ? `Your Bizora Handler has approved this post. Reply APPROVE or REJECT <reason> within 1 hour (otherwise it will publish automatically).`
              : `Reminder: Please reply APPROVE or REJECT <reason> within 1 hour (otherwise this post will be held).`,
            dedupeKey: `wa_rem_client:${id}`
          }),
          sendApprovalEmail(db, {
            clientId,
            approvalId: id,
            recipientRole: "client_owner",
            messageType: "reminder_3h",
            title: `3-Hour Reminder: Post Awaiting Your Approval`,
            body: handlerYes
              ? `Your Bizora Handler has approved this post. Click Approve or Request Changes within 1 hour (otherwise it will publish automatically).`
              : `Reminder: Please click Approve or Request Changes within 1 hour (otherwise this post will be held for manual review).`,
            dedupeKey: `eml_rem_client:${id}`
          })
        ]);
        await db.collection(COLLECTIONS.events).insertOne({
          client_id: clientId,
          event_type: "approval.client_reminded",
          entity_id: id,
          payload: { handler_approved: handlerYes },
          created_at: now
        });
        summary.remindedClient.push(id);
        apr.client_reminded_at = remindAt;
      }

      // Step B: At 1h after client reminder (t >= 4h), finalize Case 2 (publish) or Case 4 (hold)!
      if (apr.client_reminded_at) {
        const clientRemMs = new Date(String(apr.client_reminded_at)).getTime();
        if (now.getTime() - clientRemMs >= ONE_HOUR_MS) {
          if (handlerYes) {
            // Case 2: Handler approved, Client silent 1h after 3h reminder -> Auto-Publish!
            await finalizeAsPublished(db, apr, "case_2_handler_approved_client_timeout", now);
            summary.publishedCase2.push(id);
          } else {
            // Case 4: Neither Handler nor Client replied -> HOLD (never auto-publish!)
            await finalizeAsHeld(db, apr, "case_4_both_silent_held", now);
            summary.heldCase4.push(id);
          }
        }
      }
    }
  }

  return { now: now.toISOString(), ...summary };
}
