# Bizora — Complete Solution Architecture Blueprint (Prototype v0.1 → Production Parity)

> [!IMPORTANT]
> **Scope:** Full-scope SMB Online Enablement Platform (first pilot: textile & bespoke brands), architected for **₹0 model spend** on free/test-tier infrastructure while preserving **config-driven production parity**, strict multi-tenancy, deterministic transactional integrity, and direct alignment with the existing 16-screen Warm Minimal Editorial UI prototype.

---

## 1. Executive Architecture Overview & Recommended Tech Stack

Bizora splits cleanly into **two strictly separated planes** backed by a single multi-tenant MongoDB Atlas database:

1. **Deterministic Transactional Plane:** Handles authentication, RBAC, offline-capable billing, inventory stock movements, online orders, returns/exchanges, courier/payment webhooks, approval timers, and analytics aggregations. **Zero LLM involvement** in prices, stock counts, bill deduplication, or logo asset lookup.
2. **Governed Agentic Plane:** Orchestrates 30 specialized work agents (27 active on Base) plus 1 isolated Founder Orchestrator. Every model invocation passes through **Governance → Unified Model Router → Provider Adapter**, logging token/image usage and calculating shadow production costs.

### Recommended Engineering Stack (Prototype Free/Test Tier → Production Swap)

| Architectural Layer | Prototype Stack (₹0 / Test Tier) | Free-Tier Limits to Verify Before Pilot | Production Swap Path (Config / Env Only) |
| :--- | :--- | :--- | :--- |
| **Frontend Web Apps** | Vite + React/TS (or incremental migration of the 16 Tailwind HTML screens) + Workbox PWA for Offline Billing, hosted on **Cloudflare Pages** | 500 builds/mo, unlimited static bandwidth, 20k files/site, 25MB max asset; Pages Functions 100k req/day | Cloudflare Pages Pro + custom client domains / wildcard subdomains (`*.bizora.in`) |
| **API Server & Agent Runtime** | **Node.js 22 + TypeScript + Fastify** modular monolith (strict Zod validation, shared schemas, embedded durable worker process) running locally / Render or Fly free tier during prototype | Verify sleep/cold-start policy & RAM cap (512MB) if hosted; local Node + Cloudflare Tunnel for zero-sleep pilot demos | Containerized Fastify API + dedicated Worker pods on ECS / Cloud Run / Fly.io |
| **Scheduler & Workflow Orchestration** | **Local n8n** (Docker) triggering signed API webhooks for cron schedules, approval timers, and external connectors | Unlimited local executions (bound only by host uptime & disk); ensure Docker volume backup | Managed n8n Cloud or BullMQ + Redis / AWS EventBridge Scheduler |
| **Database & Vector Search** | **MongoDB Atlas M0 (Free Shared Cluster)** with Atlas Vector Search (23 exact collections) | **512MB storage**, max **500 connections**, max **3 Atlas Search/Vector Search indexes** (verify exact M0 vector index limit & dimensions on cluster creation; use 1 consolidated `knowledge_chunks` vector index) | MongoDB Atlas M10+ dedicated cluster (zero schema change) |
| **Object / Media Storage** | Local disk / **Cloudflare R2 Free Tier** for uploaded photos, brand assets, VTracer SVGs, generated images | R2 Free: 10GB storage/mo, 1M Class A ops, 10M Class B ops, ₹0 egress | Cloudflare R2 / AWS S3 + CDN |
| **Routing / Checks / Short Text / Vision** | **Gemini Flash-Lite** (Google AI Studio free tier) | Verify exact current RPM / TPM / RPD limits; **free-tier inputs may be used by Google** → enforce strict anonymization | **Amazon Nova Micro & Nova Lite** (via Bedrock adapter in `model_routes`) |
| **Writing / Planning / Feedback / Page Code / Founder AI** | **Gemini 3.8 Flash** (Google AI Studio free tier) | Verify RPM / RPD caps; queue overflow jobs with UI delay banner | **Mistral Large 3** & **Claude Sonnet** (config switch in `model_routes`) |
| **Image Generation** | **FLUX.1 schnell** on **Cloudflare Workers AI** | **10,000 Neurons/day** free tier (~tens of FLUX images/day depending on steps/resolution); **cannot preserve real products** → original product photos preserved verbatim | **Gemini Images** or **Stability AI** |
| **Embeddings** | **Gemini Embedding** (`gemini-embedding-001` / current free model) | Verify RPM/RPD & native vector dimensions (e.g., 768 or 1536) | **Amazon Titan Text Embeddings V2** + automated versioned re-embedding job |
| **Logo Vectorization** | **VTracer** (open-source Rust CLI / WASM binary invoked by Logo Finisher sub-agent) | Local CPU only (no API limit); verify PNG→SVG output quality & SVG sanitization | **Recraft** API (evaluation candidate) |
| **External Integrations (Test Mode)** | Razorpay/Stripe Test Mode, Shiprocket/Delhivery Sandbox, WhatsApp Cloud API Test Number, Meta/IG/FB/YT/LI/Pin Test Accounts | Sandbox rate limits, WhatsApp 5 test recipient numbers, 24h session window, test tokens expire | Live credentials swapped via server-only secret manager |

---

## 2. High-Level System Architecture Diagram

```mermaid
flowchart TB
    subgraph Clients["Frontend Surfaces (Cloudflare Pages + PWA)"]
        PUB["Public Landing & Auth/Onboarding"]
        CP["Client Portal (Owner + Staff)"]
        PWA["Offline Billing & Stock PWA (IndexedDB + Sync)"]
        INT["Internal Ops Portal (Handler + Founder)"]
        FO_UI["Founder Orchestrator Console (Founder Only)"]
        STORE["Generated Client Storefront (End Customer)"]
    end

    subgraph Edge["API Gateway & Security Boundary (Fastify + TypeScript)"]
        AUTH["Auth & RBAC Middleware (JWT + 5 Roles)"]
        TENANT["Server Tenant Injector (client_id Enforcement)"]
        API_TX["Transactional REST API (Orders, Stock, Billing, Approvals)"]
        API_AI["Agent & Chat API (Streaming SSE + Job Status)"]
        API_FO["Founder Read-Only & Dispatch API (Strict Founder Guard)"]
    end

    subgraph Core["Bizora Backend Runtime"]
        TX_ENG["Deterministic Engines (Inventory Ledger, Approval State Machine, Dedupe)"]
        QUEUE["Priority Job Queue (High First, then FIFO + Backoff)"]
        ORCH["Work Orchestrator + 4 Managers + 25 Specialist Agents"]
        FO_AGT["Founder Orchestrator (Isolated Read-Only + 2-Step Confirm)"]
        GOV["Governance & Quota Engine (Retries, Escalation, Shadow Cost, Alerts)"]
        ROUTER["Unified Model Router (Config-Driven via model_routes)"]
        RAG["Scoped Hybrid Retriever (Exact DB Queries + Max-5 Vector RAG)"]
    end

    subgraph Sched["Local n8n Scheduler"]
        CRON["Cron Triggers (SEO, Blogs, Daily Summary)"]
        TIMERS["Approval Timers (3h Client Remind, 1h / 30m Auto-Publish)"]
        CONN["Billing Software Connector Adapter"]
    end

    subgraph Data["Data & Media Layer"]
        MONGO["MongoDB Atlas M0 (23 Collections + Tenant Indexes)"]
        VEC["Atlas Vector Search (knowledge_chunks, client_id Pre-Filter)"]
        OBJ["Media Store (Cloudflare R2 / Local Assets)"]
    end

    subgraph Ext["External Providers (Prototype Free / Test Mode)"]
        GEM["Google Gemini API (Flash-Lite, 3.8 Flash, Embedding)"]
        CF_AI["Cloudflare Workers AI (FLUX.1 schnell)"]
        VT["VTracer CLI (PNG to SVG)"]
        TEST_OPS["Test Adapters (Payments, Courier, WhatsApp, Social APIs)"]
    end

    PUB --> AUTH
    CP --> AUTH
    PWA --> AUTH
    INT --> AUTH
    FO_UI --> AUTH
    STORE --> AUTH

    AUTH --> TENANT
    TENANT --> API_TX
    TENANT --> API_AI
    TENANT --> API_FO

    API_TX --> TX_ENG
    API_AI --> QUEUE
    API_FO --> FO_AGT

    CRON --> API_TX
    TIMERS --> API_TX
    CONN --> API_TX

    TX_ENG --> MONGO
    TX_ENG --> TEST_OPS
    QUEUE --> ORCH
    ORCH --> RAG
    ORCH --> GOV
    FO_AGT --> MONGO
    FO_AGT --> QUEUE
    FO_AGT --> GOV

    RAG --> MONGO
    RAG --> VEC
    GOV --> ROUTER
    GOV --> MONGO

    ROUTER --> GEM
    ROUTER --> CF_AI
    ROUTER --> VT
    ORCH --> OBJ
    API_TX --> OBJ
```

---

## 3. UI Prototype-to-Architecture Mapping

The workspace holds **16 clickable HTML screens** built with the Warm Minimal Editorial design system (`#FAF7F2` warm ivory, `#F0E9DF` soft beige, `#963D1D` deep terracotta, `Manrope` + `Red Hat Mono`, Tailwind config).

### 3.1 Existing 16 Prototype Screens → Roles, APIs & Collections

| # | Existing Prototype File | Target Roles | Primary Backend APIs | MongoDB Collections | PRD Alignment / Wiring Notes |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | [PublicLandingPage.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/landing-page/PublicLandingPage.html) | Public / Prospect | `POST /api/public/try-creative`, `GET /api/public/plans`, `POST /api/public/enquiries` | `model_routes`, `usage_ledger`, `events` | Wire *Try Bizora* demo to rate-limited Flash-Lite/FLUX; align setup fees & plan bullets (§3.3). |
| 2 | [AuthAndOnboarding.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/auth-onboarding/AuthAndOnboarding.html) | Client Owner, Client Staff | `POST /api/auth/login`, `POST /api/auth/signup`, `POST /api/clients/select-plan` | `users`, `clients`, `audit_log` | Plan selection is demo-only (nothing charged); redirect post-signup to new **Client Brief Intake** screen. |
| 3 | [InternalTeamLogin.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/internal-portal/InternalTeamLogin.html) | Founder, Handler | `POST /api/auth/internal/login` | `users`, `audit_log` | Role claim (`founder` vs `handler`) unlocks Founder-only routes (Website review gate, Extra pricing approval, Founder Orchestrator). |
| 4 | [ClientPortalDashboard.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/client-portal/ClientPortalDashboard.html) | Client Owner, Client Staff | `GET /api/client/dashboard`, `GET /api/client/sync-status` | `clients`, `products`, `orders`, `approvals`, `jobs` | Add persistent **"Sample Data"** badge + last inventory sync timestamp + rate-limit queue delay indicator. |
| 5 | [CustomerAIAssistant.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/client-portal/CustomerAIAssistant.html) | Client Owner, Client Staff | `POST /api/agent/chat`, `GET /api/agent/conversations` | `agent_messages`, `knowledge_chunks`, `products`, `orders` | Routes via `Greeting → Orchestrator → Inventory/Brand/Social/Website`. Strict tenant scope (`client_id` from JWT). |
| 6 | [Approvals.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/client-portal/Approvals.html) | Client Owner | `GET /api/approvals`, `POST /api/approvals/:id/decision` | `approvals`, `drafts`, `feedback`, `brand_assets` | Expand beyond social to cover Logo (3 options/4 rounds), Brand Kit (2 rounds), Full Website (6 rounds), Website Updates, and Extra Cost Quotes; show live 3h/1h countdown timer. |
| 7 | [ContentCalendar.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/client-portal/ContentCalendar.html) | Client Owner | `GET /api/content/calendar`, `POST /api/jobs/extra-request` | `drafts`, `approvals`, `jobs`, `events` | Enforce monthly plan caps (Base 8/4, Mid 12/6, High 20/12); "Request Extra" triggers the 4-step Extra Request pricing workflow. |
| 8 | [Analytics.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/client-portal/Analytics.html) | Client Owner | `GET /api/analytics/overview`, `GET /api/analytics/inventory` | `orders`, `returns`, `products`, `stock_movements`, `events` | Display 90-day shop + online sales, low-stock alerts, returns, lost parcel, last sync; gate restock/best-seller highlights to **High (Elite)** only; enforce **"Sample Data"** label on every chart/export. |
| 9 | [Invoices.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/client-portal/Invoices.html) | Client Owner | `GET /api/client/plan-billing`, `GET /api/client/extra-quotes` | `clients`, `approvals`, `audit_log` | Demo-only plan ledger + approved extra-request price records (no real payment capture in prototype). |
| 10 | [CustomerSettings.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/client-portal/CustomerSettings.html) | Client Owner | `GET/PATCH /api/client/profile`, `POST /api/client/staff-users`, `GET /api/client/consent` | `clients`, `users`, `audit_log` | Add Staff user invite (Client Staff role), written pilot anonymization consent badge, and channel connection status (test accounts). |
| 11 | [InternalServiceDashboard.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/internal-portal/InternalServiceDashboard.html) | Handler, Founder | `GET /api/internal/portfolio`, `GET /api/internal/jobs/queue` | `clients`, `jobs`, `approvals`, `events`, `notifications` | Display High-priority-first job queue, Handler escalations (after 2 retries), and brief gap indicators. |
| 12 | [BizoraAIBusinessAssistant.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/internal-portal/BizoraAIBusinessAssistant.html) | Handler, Founder | `POST /api/internal/agent/chat`, `POST /api/internal/trends`, `POST /api/internal/lessons` | `agent_messages`, `trends`, `feedback`, `platform_playbooks` | Handler context switcher stays strictly isolated per selected `client_id`. Add Handler controls to input Trend findings and author/delete General Lessons. |
| 13 | [InternalApprovals.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/internal-portal/InternalApprovals.html) | Handler, Founder | `GET /api/internal/approvals`, `POST /api/internal/approvals/:id/decision`, `POST /api/internal/extras/:id/price` | `approvals`, `drafts`, `jobs`, `audit_log` | Separate tabs for: Daily Social Dual-Approval, SEO/Blogs (Handler-only), Review Replies (Handler posts), Website Review (**Founder gate**), Extra Pricing (**Handler prices → Founder approves**). |
| 14 | [Governance.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/internal-portal/Governance.html) | Founder, Handler | `GET /api/governance/usage`, `GET /api/governance/alerts`, `GET/PATCH /api/governance/model-routes`, `DELETE /api/governance/lessons/:id` | `usage_ledger`, `model_routes`, `notifications`, `audit_log`, `feedback` | Wire **Prototype Free-Tier Usage + Shadow Production Cost** per client/agent against ₹900 / ₹1,800 / ₹4,200 text budgets + Model Router config panel + Lesson delete control. |
| 15 | [InternalInvoices.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/internal-portal/InternalInvoices.html) | Founder, Handler | `GET /api/internal/extras-ledger`, `GET /api/internal/plans` | `clients`, `approvals`, `audit_log` | Demo subscription overview + extra-request approval tracking. |
| 16 | [InternalSettings.html](file:///Users/iknoorkaur/Downloads/Vibe%20Coding%2017-12-26/internal-portal/InternalSettings.html) | Founder, Handler | `GET/PATCH /api/internal/model-routes`, `POST /api/internal/reindex-embeddings`, `GET/PATCH /api/internal/connectors` | `model_routes`, `clients`, `audit_log` | One-click Model Router provider swap + Trigger Versioned Re-Embedding + Connector & Test Account management. |

### 3.2 Exact 4 Missing PRD Screens to Build (Same Warm Minimal Editorial Design System)

| # | New Screen / Route | Allowed Roles | Core Functional Scope |
| :-: | :--- | :--- | :--- |
| **17** | **Offline Billing & Stock Entry PWA** (`/staff/billing` — `staff-portal/OfflineBillingPWA.html`) | Client Staff, Handler | Installable PWA with Service Worker + IndexedDB queue. Fast POS bill creation with `bill_number` (prevents double counting), offline status banner + pending sync badge, Stock-In / Adjustment entry, Return receipt & condition verification (`sellable` vs `damaged`). |
| **18** | **Client Brief Intake & Context File Viewer** (`/client/brief` & `/internal/briefs/:clientId`) | Client Owner, Handler | Structured business brief form + multi-photo uploader (shop/product/inspiration). Triggers `Context Generator` asynchronously; displays generated `context_versions` with explicit **Gaps Marked** badges (work proceeds without blocking approval). |
| **19** | **End-Customer Storefront & Order/Return Portal** (`/store/:clientSlug`, `/store/:clientSlug/orders/:orderNo`) | End Customer (Public / Order Token) | Renders generated client pages + exact-query product catalogue/prices/stock, test-mode checkout, live order tracking (with `Greeting` agent order-status lookup), and self-serve Return/Exchange request form (gated by plan: Base = wrong/damaged via Handler; Mid/High = full return/exchange). |
| **20** | **Founder Orchestrator Private Console** (`/internal/founder-orchestrator`) | **Founder ONLY** (HTTP 403 for all others) | Private chat + quick-report drawer backed by `Gemini 3.8 Flash`. Displays data freshness timestamp on every report card, explicitly states unrecorded metrics, and renders a mandatory **Confirm Task Dispatch** modal before enqueueing `origin: "founder"` jobs. |

### 3.3 Prototype-to-PRD Copy & Data Alignment Fixes Required

1. **Setup Fee Alignment (`PublicLandingPage.html` & `AuthAndOnboarding.html`):**
   - Existing prototype shows **₹30,000** (Essential) and **₹2,00,000** (Elite).
   - PRD §6 specifies **₹29,999** (Base / Essential) and **₹1,99,999** (High / Elite). Growth matches at **₹70,000**. Both UI and API will read from one shared `PLANS_CONFIG` source of truth.
2. **Plan Feature Copy Alignment (`PublicLandingPage.html`):**
   - Essential card currently says *"Up to 2 channels"* → align to PRD **3 channels (Instagram, Facebook, WhatsApp)**, **100 products**, **10 updates/mo**, **8 posts / 4 reels**.
   - Growth card currently says *"Offline Marketing: Campaign & print support"* → align to PRD (**Shoots/offline: No** on Base & Mid; **Yes** on High/Elite only).
3. **Mandatory `"Sample Data"` Labelling:**
   - Promote the `"Sample Data"` badge into a global layout banner + PDF/CSV export watermark whenever `response.meta.is_sample_data === true`.

---

## 4. Multi-Agent Topology (30 Work Agents + Founder Orchestrator)

### 4.1 Agent Pipeline Architecture

```mermaid
flowchart LR
    REQ["Client / Schedule / Founder Task"] --> CID["Server Injects client_id"]
    CID --> GRT["1. Greeting Agent"]
    GRT --> ORC["3. Work Orchestrator (High First, then FIFO)"]
    ORC --> MGR["Domain Managers (Brand / Website / Social / SEO)"]
    MGR --> AGT["Specialist Agent + Sub-Agents"]
    AGT --> RAG["Hybrid Context (Exact DB + Max-5 RAG)"]
    AGT --> GOV["6. Governance Agent (Quota + Retry + Shadow Cost)"]
    GOV --> MR["Unified Model Router"]
    MR --> LLM["Prototype / Prod Models"]
    LLM --> CHK["4. Feedback Check + 5. QA (Fact + Brand Checker)"]
    CHK --> APP["Approval Gate (Rule-Based)"]
    APP --> PUB["Publish / Deploy"]
    PUB --> LRN["Learn (Client-Scoped Lesson)"]
```

### 4.2 Complete 30-Agent Registry (+ Plan Gating & Model Profiles)

> [!NOTE]
> **PRD Count Reconciliation:** PRD §8 lists 29 named work agents while stating *"30 total; Base uses 27"*, and PRD §7 specifies *"Review replies: Agent drafts, handler posts"*. Registering **Review Reply Agent** as Agent #30 (under SEO Manager alongside Google Profile) yields **exact 30 total work agents**, and gating **YouTube**, **LinkedIn**, and **Pinterest** out of Base yields **exact 27 agents on Base**. Monthly Blogs (0 on Base, ~4 on Mid, 6 on High) run as a plan-gated workflow under **Copy** + **SEO On-Page**.

| # | Agent Name | Manager / Layer | Sub-Agents | Base (27) | Mid (28) | High (30) | Prototype Model Profile | Production Model Profile |
| :-: | :--- | :--- | :--- | :-: | :-: | :-: | :--- | :--- |
| 1 | **Greeting** | Frontline | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Micro / Lite |
| 2 | **Context Generator** | Onboarding | Brief Reader, Gap Finder | Yes | Yes | Yes | `reasoning` (3.8 Flash) + `vision` (Flash-Lite) | Mistral Large 3 / Sonnet + Nova Lite |
| 3 | **Orchestrator** | Control Plane | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 4 | **Feedback** | Quality Loop | None | Yes | Yes | Yes | `reasoning` (3.8 Flash) | Mistral Large 3 / Sonnet |
| 5 | **QA** | Quality Loop | Fact Checker, Brand Checker | Yes | Yes | Yes | `fast_check` (Flash-Lite); escalate `reasoning` (3.8 Flash) | Nova Lite; escalate Sonnet |
| 6 | **Governance** | Control Plane | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) + deterministic rules | Nova Micro + deterministic rules |
| 7 | **Inventory** *(Read-Only)* | Ops Intelligence | None | Yes | Yes | Yes | `fast_check` (Flash-Lite); `reasoning` (3.8 Flash) for analysis | Nova Lite; Mistral Large 3 / Sonnet |
| 8 | **Brand Manager** | Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 9 | **Website Manager** | Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 10 | **Social Manager** | Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 11 | **SEO Manager** | Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 12 | **Logo & Identity** | Brand Manager | Image Maker, Logo Finisher | Yes | Yes | Yes | `reasoning` (3.8 Flash) + `image_gen` (FLUX.1) + `vectorize` (VTracer) | Sonnet + Gemini/Stability + Recraft |
| 13 | **Brand Kit** | Brand Manager | None | Yes | Yes | Yes | `reasoning` (3.8 Flash) | Mistral Large 3 / Sonnet |
| 14 | **Page Builder** | Website Manager | Page Coder, Image Maker | Yes | Yes | Yes | `reasoning` (3.8 Flash) + `image_gen` (FLUX.1) | Claude Sonnet + Gemini/Stability |
| 15 | **Copy** *(+ Blogs on Mid/High)* | Website Manager | None | Yes | Yes | Yes | `reasoning` (3.8 Flash) | Mistral Large 3 / Sonnet |
| 16 | **Updates** | Website Manager | None | Yes | Yes | Yes | `reasoning` (3.8 Flash) | Claude Sonnet |
| 17 | **Catalogue** | Website Manager | Listing Writer, Photo Cleaner | Yes | Yes | Yes | `fast_check` (Flash-Lite) *(keeps original product photos)* | Nova Lite |
| 18 | **Content Planner** | Social Manager | Trend Researcher | Yes | Yes | Yes | `reasoning` (3.8 Flash) *(reads Handler-typed `trends`)* | Mistral Large 3 / Sonnet |
| 19 | **Instagram** | Social Manager | Post Writer, Image Maker | Yes | Yes | Yes | `reasoning` (3.8 Flash) + `image_gen` (FLUX.1) | Mistral Large 3 / Sonnet + Gemini/Stability |
| 20 | **Facebook** | Social Manager | Post Writer, Image Maker | Yes | Yes | Yes | `fast_check` (Flash-Lite) + `image_gen` (FLUX.1) | Nova Lite + Gemini/Stability |
| 21 | **WhatsApp** | Social Manager | Image Maker | Yes | Yes | Yes | `fast_check` (Flash-Lite) + `image_gen` (FLUX.1) | Nova Lite + Gemini/Stability |
| 22 | **YouTube** *(Scripts only)* | Social Manager | Image Maker | **No** | **Yes** | **Yes** | `reasoning` (3.8 Flash) + `image_gen` (FLUX.1) | Mistral Large 3 / Sonnet + Gemini/Stability |
| 23 | **LinkedIn** | Social Manager | Image Maker | **No** | **No** | **Yes** | `reasoning` (3.8 Flash) + `image_gen` (FLUX.1) | Mistral Large 3 / Sonnet + Gemini/Stability |
| 24 | **Pinterest** | Social Manager | Post Writer, Image Maker | **No** | **No** | **Yes** | `fast_check` (Flash-Lite) + `image_gen` (FLUX.1) | Nova Lite + Gemini/Stability |
| 25 | **Social Reporter** | Social Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 26 | **SEO Keywords** | SEO Manager | None | Yes | Yes | Yes | `reasoning` (3.8 Flash) | Mistral Large 3 / Sonnet |
| 27 | **SEO On-Page** | SEO Manager | None | Yes | Yes | Yes | `reasoning` (3.8 Flash) | Mistral Large 3 / Sonnet |
| 28 | **SEO Google Profile** | SEO Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 29 | **SEO Rank Report** | SEO Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) | Nova Lite |
| 30 | **Review Reply** *(from PRD §7)* | SEO Manager | None | Yes | Yes | Yes | `fast_check` (Flash-Lite) *(Agent drafts, Handler posts)* | Nova Lite |
| **FO** | **Founder Orchestrator** *(Separate)* | **Isolated Founder Plane** | None (Fixed Read-Only Tools + Confirmed Dispatch) | **Founder Only** | **Founder Only** | **Founder Only** | `founder_reasoning` (Gemini 3.8 Flash) | Claude Sonnet |

### Hard Operational Guardrails Built Into Agent Tools
- **Inventory Agent:** Has **read-only** repository methods (`getInventorySnapshot`, `getLowStockItems`, `getSalesVelocity`). Stock mutation functions are physically absent from its tool registry.
- **Catalogue / Photo Cleaner:** Enforces the FLUX prototype constraint — never passes real product SKUs into FLUX for regeneration; retains original uploaded product photos (crop/metadata cleanup only).
- **Trend Researcher:** Queries the `trends` collection populated by Handlers (optional free search adapter feature-flagged off by default).

---

## 5. Unified Model Router, Governor & Shadow Cost Architecture

### 5.1 Config-Driven Model Router (`model_routes` Collection)

Agents **never** import Gemini, Bedrock, or Cloudflare SDKs directly. They invoke `modelRouter.invoke({ routeKey, clientId, agentName, jobId, payload })`.

```json
{
  "_id": "route_reasoning",
  "route_key": "reasoning",
  "active_env": "prototype",
  "prototype": {
    "provider": "google_ai_studio",
    "model_id": "gemini-3.8-flash",
    "rate_limit": { "rpm": 15, "rpd": 1500, "tpm": 250000 },
    "unit_cost_inr": { "input_per_1m": 0, "output_per_1m": 0 }
  },
  "production": {
    "provider": "aws_bedrock",
    "model_id": "claude-sonnet-4-or-mistral-large-3",
    "unit_cost_inr": { "input_per_1m": 255.0, "output_per_1m": 1275.0 }
  },
  "embedding_config": null,
  "updated_by": "user_founder_01",
  "updated_at": "2026-12-28T07:00:00Z"
}
```

**Canonical `route_key` values:** `fast_check`, `vision`, `reasoning`, `founder_reasoning`, `image_gen`, `embeddings`, `logo_vectorize`.

### 5.2 Shadow Cost Ledger (`usage_ledger` Collection)

Every single model call (including retries and failed attempts with token counts) atomically writes one ledger document:

```json
{
  "_id": "ulg_01JH...",
  "client_id": "cli_aarav_textiles",
  "job_id": "job_01JH...",
  "agent_name": "instagram",
  "sub_agent": "post_writer",
  "route_key": "reasoning",
  "env_executed": "prototype",
  "prototype_model": "gemini-3.8-flash",
  "shadow_prod_model": "mistral-large-3",
  "metrics": {
    "input_tokens": 1820,
    "output_tokens": 410,
    "images_generated": 1,
    "db_docs_read": 5,
    "requests": 1,
    "latency_ms": 1420
  },
  "actual_cost_inr": 0.0,
  "shadow_prod_cost_inr": 0.94,
  "shadow_text_cost_inr": 0.62,
  "status": "success",
  "created_at": "2026-12-28T07:25:00Z"
}
```

### 5.3 Governance Rules: Rate Limits, Retries, Escalation & Budget Alerts

1. **Priority & Rate-Limit Aware Job Queue (`jobs` collection):**
   - Worker polls with deterministic sort: `{ priority_weight: -1, created_at: 1 }` where `High (Elite) = 30`, `Mid (Growth) = 20`, `Base (Essential) = 10` (PRD §7: *"High first, then first come"*).
   - Before calling a provider, Governor checks a sliding-window token/request bucket per `route_key`.
   - On approaching cap or receiving HTTP `429 / 503`: **does NOT burn a logic retry**. Transitions job to `status: "rate_limited_queued"`, sets `next_run_at = now + backoff(30s, 2m, 5m)`, and broadcasts an SSE/UI badge: *"Queued due to free-tier rate limit — retrying in 2m"*.
2. **2-Retry Ceiling → Handler Escalation:**
   - Logic/validation/QA/tool failures increment `attempt_count`.
   - `attempt_count <= 2`: exponential backoff retry with failure feedback appended.
   - `attempt_count > 2`: job transitions to `status: "escalated_to_handler"`, creates a high-priority `notifications` item for the assigned Handler, and writes an `events` record (`job.escalated`).
3. **Budget & Free-Tier Alerts to Founder:**
   - Monthly rolling aggregation of `shadow_text_cost_inr` per client compared against PRD §12 monthly text budgets:
     - **Base (Essential):** ₹900/mo
     - **Mid (Growth):** ₹1,800/mo
     - **High (Elite):** ₹4,200/mo
   - Threshold alerts pushed to Founder (`notifications` + `Governance.html`) at **75% (Warning)**, **90% (Critical)**, and **100% (Cap Reached)**, AND whenever daily free-tier RPM/RPD/Cloudflare Neurons utilization exceeds **80%**.

### 5.4 Versioned Re-Embedding Strategy (Gemini Embedding → Titan Text Embeddings V2)

Because vector spaces are incompatible across embedding models:
1. Every document in `knowledge_chunks` stores `embedding_model`, `embedding_version` (e.g., `v1_gemini_768`), `dimensions`, and `vector`.
2. `model_routes` (`route_key: "embeddings"`) stores `active_embedding_version`.
3. When switching to **Titan Text Embeddings V2**, an admin job (`POST /api/internal/reindex-embeddings`) runs in the background:
   - Reads raw `chunk_text` + metadata from `knowledge_chunks` (preserving `client_id` & `scope`).
   - Generates new embeddings via the target route into version `v2_titan_1024` and creates/verifies the matching Atlas Vector Search index.
   - Atomically flips `active_embedding_version` to `v2_titan_1024`, then purges old `v1` vectors. Zero search downtime and zero tenant cross-bleed.

---

## 6. Multi-Tenant Data Architecture & All 23 MongoDB Collections

### 6.1 Mandatory `client_id` Scoping Rule
- **Every tenant record MUST carry `client_id` injected exclusively by the server** from the authenticated user's session (or validated target `client_id` for Internal Handlers/Founder). Any `client_id` sent in a Client Owner/Staff/End-Customer request body is stripped and ignored.
- All database access flows through `TenantDB.forClient(clientId)` which automatically injects `{ client_id }` into every `find`, `update`, `delete`, `aggregate`, and `$vectorSearch` pre-filter.
- Only explicitly allowlisted global collections (`model_routes`, `platform_playbooks`) or Handler-authored general lessons (`scope: "global"`, `client_id: null`) may exist without a tenant `client_id`.

### 6.2 All 23 Exact PRD Collections

| Group | # | Collection | Key Fields (Always includes `client_id` except noted) | Critical Indexes & TTL Retention |
| :--- | :-: | :--- | :--- | :--- |
| **Tenant & Access** | 1 | `clients` | `_id` (`client_id`), `slug`, `display_name`, `plan_tier` (`base`/`mid`/`high`), `status`, `is_sample_data`, `consent_doc_ref`, `anonymized_flag`, `last_inventory_sync_at`, `connector_config` | Unique `{ slug: 1 }`; `{ plan_tier: 1, status: 1 }` |
| | 2 | `users` | `_id`, `client_id` (`null` for Founder/Handler), `email`, `password_hash`, `role` (5 enum roles), `assigned_client_ids[]`, `active` | Unique `{ email: 1 }`; `{ client_id: 1, role: 1 }` |
| **Onboarding & Knowledge** | 3 | `briefs` | `_id`, `client_id`, `submitted_by`, `raw_answers`, `uploaded_photo_refs[]`, `quarantine_status`, `created_at` | `{ client_id: 1, created_at: -1 }` |
| | 4 | `context_versions` | `_id`, `client_id`, `version_no`, `brief_id`, `structured_profile`, `gaps[]` (explicitly marked), `is_active`, `created_at` | `{ client_id: 1, is_active: 1 }`, `{ client_id: 1, version_no: -1 }` |
| | 5 | `knowledge_chunks` | `_id`, `client_id` (`null` only if `scope: "global"`), `scope` (`client`/`global`), `source_type` (`brief`/`lesson`/`playbook`), `chunk_text`, `embedding_model`, `embedding_version`, `vector[]` | **Atlas Vector Search Index** on `vector` with mandatory pre-filters `client_id`, `scope`, `embedding_version` |
| | 6 | `brand_assets` | `_id`, `client_id`, `asset_type` (`logo_svg`/`logo_png`/`palette`/`typography`/`brand_kit`), `storage_url`, `round_no`, `status` (`draft`/`approved`), `is_primary` | `{ client_id: 1, asset_type: 1, is_primary: 1 }` |
| **Commerce & Inventory** | 7 | `products` | `_id`, `client_id`, `sku`, `title`, `price_inr`, `stock_available`, `stock_reserved`, `stock_damaged`, `low_stock_threshold`, `original_photo_urls[]`, `is_sample_data`, `active` | Unique `{ client_id: 1, sku: 1 }`; `{ client_id: 1, stock_available: 1 }` |
| | 8 | `stock_movements` | `_id`, `client_id`, `product_id`, `sku`, `bill_number`, `order_id`, `return_id`, `movement_type` (`sale_shop`/`reserve`/`dispatch`/`restock`/`damaged`/`lost_in_transit`/`stock_in`/`adjustment`), `delta_available`, `delta_reserved`, `delta_damaged`, `source` (`offline_pwa`/`connector`/`web_order`/`handler`), `idempotency_key`, `created_at` | **Unique Partial Index** `{ client_id: 1, bill_number: 1, sku: 1 }` (where `bill_number` exists — stops double counting); Unique `{ client_id: 1, idempotency_key: 1 }` |
| | 9 | `orders` | `_id`, `client_id`, `order_no`, `channel` (`shop`/`online`), `bill_number`, `items[]`, `total_inr`, `payment_mode` (`prepaid`/`cod`/`test`), `status` (`confirmed`/`packed`/`dispatched`/`delivered`/`cod_undelivered`/`lost_in_transit`/`cancelled`), `courier_awb`, `is_sale_recognized`, `is_sample_data`, `created_at` | Unique `{ client_id: 1, order_no: 1 }`; Unique partial `{ client_id: 1, bill_number: 1 }`; `{ client_id: 1, created_at: -1 }` |
| | 10 | `returns` | `_id`, `client_id`, `order_id`, `return_type` (`return`/`exchange`/`wrong_damaged`/`cod_rto`), `items[]`, `verification_status` (`pending`/`verified_sellable`/`verified_damaged`), `refund_status` (`none`/`initiated`/`completed`), `replacement_order_id`, `verified_by`, `created_at` | `{ client_id: 1, order_id: 1 }`; `{ client_id: 1, verification_status: 1 }` |
| **Agents & Approvals** | 11 | `jobs` | `_id`, `client_id`, `origin` (`client`/`handler`/`schedule`/`founder`), `domain`, `agent_name`, `priority_weight` (30/20/10), `status` (`queued`/`rate_limited_queued`/`running`/`completed`/`escalated_to_handler`/`failed`), `attempt_count`, `next_run_at`, `payload`, `created_at` | `{ status: 1, next_run_at: 1, priority_weight: -1, created_at: 1 }` |
| | 12 | `drafts` | `_id`, `client_id`, `job_id`, `deliverable_type` (`logo`/`brand_kit`/`website`/`website_update`/`social_post`/`blog`/`seo_change`/`review_reply`/`extra_quote`), `round_no`, `max_rounds`, `content`, `media_urls[]`, `qa_result`, `status`, `published_at`, `expires_at` | `{ client_id: 1, deliverable_type: 1, status: 1 }`; **TTL Index** on `expires_at` (**90 days** for unposted drafts; `expires_at: null` for posted content so posted content is kept!) |
| | 13 | `approvals` | `_id`, `client_id`, `draft_id`, `rule_type`, `handler_decision`, `handler_decided_at`, `client_decision`, `client_decided_at`, `founder_decision`, `founder_decided_at`, `quoted_price_inr`, `sent_at`, `client_reminded_at`, `handler_reminded_at`, `final_outcome` (`pending`/`published`/`held`/`stopped`/`revision_requested`) | `{ final_outcome: 1, sent_at: 1 }`; `{ client_id: 1, rule_type: 1, final_outcome: 1 }` (Compact record kept permanently per PRD §12) |
| | 14 | `agent_messages` | `_id`, `client_id`, `session_id`, `job_id`, `agent_name`, `role`, `content`, `tool_calls[]`, `created_at`, `expires_at` | `{ client_id: 1, session_id: 1, created_at: 1 }`; **TTL Index** on `expires_at` (**7 days after publish** for posted execution logs per PRD §12) |
| | 15 | `events` | `_id`, `client_id`, `event_type`, `entity_id`, `payload`, `created_at`, `expires_at` | `{ client_id: 1, event_type: 1, created_at: -1 }`; TTL on verbose posted trace events (7 days) |
| | 16 | `notifications` | `_id`, `client_id`, `recipient_user_id`, `recipient_role`, `channel` (`in_app`/`whatsapp_test`/`email_test`), `severity` (`info`/`warn`/`critical`), `title`, `body`, `read_at`, `created_at` | `{ recipient_user_id: 1, read_at: 1, created_at: -1 }` |
| **Marketing, SEO & Learning** | 17 | `feedback` | `_id`, `client_id` (`null` only if `scope: "global"`), `scope` (`client`/`global`), `draft_id`, `author_role`, `lesson_text`, `deleted_at`, `deleted_by`, `created_at` | `{ client_id: 1, deleted_at: 1 }` (Only Handler writes `global`; Handler or Founder can delete) |
| | 18 | `keywords` | `_id`, `client_id`, `term`, `intent`, `current_rank`, `previous_rank`, `checked_at` | `{ client_id: 1, term: 1 }` |
| | 19 | `trends` | `_id`, `client_id`, `topic`, `source` (`handler_manual`/`free_search`), `notes`, `entered_by`, `valid_until`, `created_at` | `{ client_id: 1, valid_until: -1 }` |
| | 20 | `platform_playbooks` | `_id`, `client_id` (`null` global), `platform` (`instagram`/`facebook`/`whatsapp`/`youtube`/`linkedin`/`pinterest`), `rules`, `format_specs`, `updated_at` | Unique `{ platform: 1 }` |
| **Governance & Audit** | 21 | `usage_ledger` | `_id`, `client_id`, `job_id`, `agent_name`, `route_key`, `prototype_model`, `shadow_prod_model`, `metrics`, `actual_cost_inr`, `shadow_prod_cost_inr`, `shadow_text_cost_inr`, `created_at` | `{ client_id: 1, created_at: -1 }`; `{ agent_name: 1, created_at: -1 }` |
| | 22 | `model_routes` | `_id`, `route_key`, `active_env`, `prototype`, `production`, `embedding_config`, `updated_by`, `updated_at` | Unique `{ route_key: 1 }` (Global config) |
| | 23 | `audit_log` | `_id`, `client_id`, `actor_user_id`, `actor_role`, `action`, `resource_type`, `resource_id`, `diff_summary`, `ip`, `created_at` | `{ client_id: 1, created_at: -1 }`; `{ actor_user_id: 1, created_at: -1 }` (Append-only) |

### 6.3 Hybrid Retrieval Boundary: Exact Queries vs. Scoped Vector RAG

| Data Domain | Retrieval Mechanism | Strict Architectural Rule |
| :--- | :--- | :--- |
| **Product Prices, Stock Levels, SKUs** | **Exact MongoDB Query** (`products`, `stock_movements`) | **NEVER retrieved from RAG or recalled by LLM.** Always live query filtered by `client_id`. |
| **Order Status, Bills, Returns, Courier AWB** | **Exact MongoDB Query** (`orders`, `returns`) | Deterministic lookup by `{ client_id, order_no }` or `{ client_id, bill_number }`. |
| **Approved Logos, Brand Hex Colors, Plan Limits** | **Exact MongoDB Query** (`brand_assets`, `clients`) | Exact primary asset lookup; zero hallucinated hex codes or URLs. |
| **Brand Voice, Brief Narrative, Past Lessons, Playbooks** | **Atlas `$vectorSearch` RAG** (`knowledge_chunks`) | **Max `limit: 5` chunks.** Pre-filter strictly enforces `{ $or: [{ client_id: ctx.clientId, scope: "client" }, { scope: "global" }], embedding_version: activeVersion }`. |

---

## 7. Core State Machines & Workflows

### 7.1 Daily Social Post Dual-Approval 5-Case Timer State Machine

```mermaid
stateDiagram-v2
    [*] --> SentToBoth : "Daily Batch Dispatched (t = 0h)"

    SentToBoth --> Published : "Case 1 - Both Handler and Client Approve"
    SentToBoth --> Stopped : "Case 5 - Either Handler or Client Says No"
    SentToBoth --> HandlerOnlyApproved : "Handler Approves First"
    SentToBoth --> ClientOnlyApproved : "Client Approves First"
    SentToBoth --> ClientReminded_NoHandler : "t = 3h Both Silent (Remind Client)"

    HandlerOnlyApproved --> Published : "Client Approves before t = 3h"
    HandlerOnlyApproved --> Stopped : "Client Says No"
    HandlerOnlyApproved --> ClientReminded_HandlerYes : "t = 3h Client Silent (Remind Client)"

    ClientReminded_HandlerYes --> Published : "Case 2 - t = 4h (1h After Remind) Auto-Publish"
    ClientReminded_HandlerYes --> Published : "Client Approves"
    ClientReminded_HandlerYes --> Stopped : "Client Says No"

    ClientOnlyApproved --> Published : "Handler Approves before Reminder"
    ClientOnlyApproved --> Stopped : "Handler Says No"
    ClientOnlyApproved --> HandlerReminded_ClientYes : "Remind Handler Immediately"

    HandlerReminded_ClientYes --> Published : "Case 3 - +30m Handler Silent Auto-Publish"
    HandlerReminded_ClientYes --> Published : "Handler Approves"
    HandlerReminded_ClientYes --> Stopped : "Handler Says No"

    ClientReminded_NoHandler --> Held : "Case 4 - t = 4h Both Still Silent (Hold)"
    ClientReminded_NoHandler --> ClientOnlyApproved : "Client Approves"
    ClientReminded_NoHandler --> HandlerOnlyApproved : "Handler Approves"
    ClientReminded_NoHandler --> Stopped : "Either Says No"

    Published --> [*] : "Schedule 7-Day Log Purge (Keep Approval Record)"
    Held --> [*] : "Await Manual Handler Action"
    Stopped --> [*] : "Route Feedback to Agent (If Round Permits)"
```

#### Deliverable Approval Rules Matrix (Enforced by `ApprovalRuleEngine`)

| Deliverable Type | Options / Rounds Cap | Required Approvers & Sequence | Special Rules |
| :--- | :--- | :--- | :--- |
| **Logo** | 3 options, max 4 rounds | Client Owner approves | VTracer SVG generated on approved vector candidate |
| **Brand Kit** | Max 2 rounds | Client Owner approves | Locks `brand_assets` primary tokens |
| **Website (Full Build)** | Max 6 rounds | **Founder reviews** → **Client Owner approves whole site** | Cannot bypass Founder review in prototype |
| **Website Updates** | Within monthly quota (10/20/40) | Sent to Handler & Client together; **Client Owner approves** | Counts against plan monthly update allowance |
| **Daily Social Posts** | 1 daily batch | Sent to Handler & Client together | Exact 5-case timer matrix above (driven by n8n polling every 5m) |
| **SEO Changes & Blogs** | Per schedule / plan | **Handler only** | Blogs gated to Mid (~4/mo) & High (6/mo) |
| **Review Replies** | Per incoming review | Agent drafts → **Handler posts** | Agent never auto-posts replies |
| **Extra Requests** | Out-of-plan | 1. Client notified of extra cost → 2. **Handler prices** → 3. **Founder approves price** → 4. **Client Owner accepts** | Job created only after Step 4 |

### 7.2 Inventory, Orders, Returns, Exchange & Lost-in-Transit Stock Ledger State Machine

Every stock change is an **immutable append-only entry** in `stock_movements` wrapped in an atomic update on `products` (`stock_available`, `stock_reserved`, `stock_damaged`).

```mermaid
stateDiagram-v2
    [*] --> OrderConfirmed : "Online Order Confirmed (Reserve Stock)"
    OrderConfirmed --> Packed : "Marked Packed (Auto-Book Test Courier)"
    Packed --> Dispatched : "Dispatched (Reduce Stock, Clear Reserve)"

    Dispatched --> Delivered : "Delivered (Recognize Sale)"
    Dispatched --> CODUndelivered : "Unpaid or Undelivered COD (Treat as Return)"
    Dispatched --> LostInTransit : "Courier Marks Lost (Stock Reduced Once, NOT a Sale)"

    Delivered --> ReturnRequested : "Return or Exchange Requested (Plan-Gated)"
    CODUndelivered --> StaffVerification : "Physical Check by Client Staff"
    ReturnRequested --> StaffVerification : "Physical Check by Client Staff"

    StaffVerification --> RefundThenRestock : "Verified Sellable (Refund Initiated -> Restock Available)"
    StaffVerification --> DamagedUnsellable : "Verified Damaged (Move to Damaged Bucket, Not Sellable)"
    StaffVerification --> ExchangeRestock : "Exchange Verified (Restock Item + Dispatch Replacement)"

    LostInTransit --> [*]
    RefundThenRestock --> [*]
    DamagedUnsellable --> [*]
    ExchangeRestock --> [*]
```

| Event | `stock_available` | `stock_reserved` | `stock_damaged` | Sale Recognized? | Side Effects |
| :--- | :-: | :-: | :-: | :-: | :--- |
| **Shop Sale (Offline PWA / Connector)** | `-qty` | `0` | `0` | Yes | Deduplicated by `{ client_id, bill_number, sku }` |
| **Order Confirmed (Online)** | `-qty` | `+qty` | `0` | Pending | Prevents overselling |
| **Marked Packed** | `0` | `0` | `0` | Pending | Auto-books courier in test mode (`courier_awb`) |
| **Dispatched** | `0` | `-qty` | `0` | Pending | Permanent inventory deduction |
| **Delivered** | `0` | `0` | `0` | **Yes** | Revenue counted in analytics |
| **Unpaid / Undelivered COD** | `0` (until check) | `0` | `0` | **No** | Creates `returns` (`cod_rto`); restock only after Staff verification |
| **Lost in Transit** | `0` *(already reduced at dispatch)* | `0` | `0` | **No** (`is_sale_recognized: false`) | Stock stays reduced once; flagged in analytics |
| **Return Verified Sellable (Mid/High)** | `+qty` | `0` | `0` | Reversed | Staff verifies → refund initiated → then restock |
| **Return Verified Damaged** | `0` | `0` | `+qty` | Reversed | Marked **not sellable** |
| **Exchange (Mid/High)** | `+old_qty` (on verify); `-new_qty` (on dispatch) | `0` | `0` | Netted | Replacement order follows standard reserve → pack → dispatch |

### 7.3 Offline Billing PWA Sync & Idempotent Deduplication Sequence

```mermaid
sequenceDiagram
    participant Staff as "Client Staff (Offline PWA)"
    participant IDB as "IndexedDB Local Queue"
    participant SW as "Service Worker / Sync Manager"
    participant API as "Fastify API (Tenant Scoped)"
    participant DB as "MongoDB Atlas (orders + stock_movements)"

    Staff->>IDB: Create Bill (bill_number: "AT-2026-1042", items[])
    IDB-->>Staff: Saved Offline (Status: Pending Sync)
    Note over Staff,IDB: Device loses internet; Staff may accidentally re-submit same bill
    SW->>SW: Network Reconnects ("online" event)
    SW->>API: POST /api/billing/sync (JWT + batch with idempotency_key & bill_number)
    API->>API: Inject client_id from JWT (Ignore client-supplied client_id)
    API->>DB: Insert stock_movements with Unique Index {client_id, bill_number, sku}
    alt First Time Seeing bill_number
        DB-->>API: Insert OK -> Decrement products.stock_available atomically
        API-->>SW: 200 OK { bill_number: "AT-2026-1042", status: "synced" }
    else Duplicate bill_number (Acceptance Test #4)
        DB-->>API: E11000 Duplicate Key Error
        API-->>SW: 200 OK { bill_number: "AT-2026-1042", status: "duplicate_ignored", stock_reduced: false }
    end
    SW->>IDB: Mark Bill Synced & Update Last Sync Timestamp
    IDB-->>Staff: UI Badge Updates ("Synced • 0 Pending")
```

### 7.4 Founder Orchestrator Read-Only Reporting & Two-Step Confirmed Dispatch

```mermaid
sequenceDiagram
    participant User as "Authenticated User"
    participant Guard as "Founder Route Guard"
    participant FO as "Founder Orchestrator (Gemini 3.8 Flash)"
    participant Tools as "Fixed Read-Only Query Service"
    participant DB as "MongoDB Atlas"
    participant WorkQ as "Work Orchestrator Queue (jobs)"

    User->>Guard: POST /api/founder-orchestrator/message
    alt User Role != "founder"
        Guard-->>User: 403 Forbidden ("Founder access only")
    else User Role == "founder"
        Guard->>FO: Forward Prompt + Founder Session
        FO->>Tools: Call Fixed Query (e.g. getClientPendingWork, getShadowCosts)
        Tools->>DB: Read-Only Aggregation (No Write Permissions)
        DB-->>Tools: Results + max(updated_at) timestamp
        Tools-->>FO: Structured Data + data_as_of Timestamp (or "NOT_RECORDED")
        FO-->>User: Report with Latest Data Timestamp (Explicitly notes unrecorded fields)

        Note over User,FO: When Founder requests an operational task
        FO-->>User: Repeat Task Back + Request Explicit Confirmation (Creates confirmation_token)
        User->>Guard: POST /api/founder-orchestrator/confirm { confirmation_token }
        Guard->>WorkQ: Insert Job { origin: "founder", client_id, status: "queued" }
        Note right of WorkQ: Subject to normal QA, Governance & Client Approvals
        WorkQ-->>User: Job Queued (Job ID + Status Link)
    end
```

---

## 8. Security, RBAC Matrix & Prompt-Injection Defenses

### 8.1 5-Role RBAC Matrix

| Capability / Resource | Founder | Handler | Client Owner | Client Staff | End Customer |
| :--- | :-: | :-: | :-: | :-: | :-: |
| **Founder Orchestrator** | Read + Confirmed Dispatch | **Denied (403)** | **Denied (403)** | **Denied (403)** | **Denied (403)** |
| **Review Full Websites** | **Required Gate** | View / Prep | Final Client Approve | Denied | View Published Only |
| **Extra Requests Pricing** | **Approve Price** | **Set Price** | Request + Final Yes/No | Denied | Denied |
| **Cost Alerts & Model Router** | Full Access + Alerts | View Usage / Routes | Denied | Denied | Denied |
| **Delete Lessons (`feedback`)** | **Yes** | **Yes** | Denied | Denied | Denied |
| **Write General Lessons** | Denied *(Handler per PRD)* | **Yes** (`scope: "global"`) | Denied | Denied | Denied |
| **Take Tasks / Review & Post / SEO / Blogs / Replies** | View / Dispatch Task | **Yes** | Denied | Denied | Denied |
| **Submit / Fill Client Brief** | View | **Yes** | **Yes** | Denied | Denied |
| **Approve Brand / Social / Site Updates** | View | Dual-Approve (Social) | **Yes** | Denied | Denied |
| **View Business Analytics** | All Clients | Assigned Clients | Own Client Only | Own Stock/Returns Only | Denied |
| **Offline Billing & Stock Entry** | View | **Yes** (Any Assigned Client) | View | **Yes** (Own Client Only) | Denied |
| **Verify Returns (Sellable/Damaged)** | View | **Yes** | View | **Yes** (Own Client Only) | Request Only (Plan-Gated) |
| **Place Orders & Check Status** | View | View | View | View | **Yes** (Own Order Only) |

### 8.2 Multi-Tenancy, Secrets & Prompt-Injection Controls

1. **Ironclad Tenant Isolation:**
   - Server-signed `HttpOnly; SameSite=Lax; Secure` JWT cookies carry `{ sub, role, client_id }`.
   - `TenantRepository` refuses to execute queries on tenant collections without an explicit `clientId` context; automated CI test creates Client A & Client B and asserts zero cross-read across REST, SSE, and `$vectorSearch`.
2. **Prompt-Injection Defense ("Uploads Are Data, Never Instructions"):**
   - All client briefs, OCR outputs, product descriptions, review texts, and filenames are wrapped in untrusted data delimiters (`<untrusted_data source="client_upload">...</untrusted_data>`) with explicit system instructions forbidding execution of directives inside those tags.
   - `Brief Reader` and `Photo Cleaner` run with **zero tool-calling permissions** and output strictly validated Zod JSON schemas (any unknown keys or script tags rejected).
   - File uploads undergo MIME + magic-byte verification, max size limits (5MB), EXIF metadata stripping (prevents GPS/PII leakage), and SVG DOM sanitization (blocks `<script>` / `onload` in VTracer outputs).
3. **Secrets & Data Governance Hygiene:**
   - **Zero secrets in frontend bundles.** All Gemini, Cloudflare Workers AI, MongoDB, and sandbox credentials live strictly in server environment variables.
   - **Pilot Privacy Gate:** Before uploading any real pilot inventory, `clients.consent_doc_ref` must be set and an ingestion scrubber strips real business names, personal names, phone numbers, and payment identifiers before any text/image reaches Google free-tier APIs (which may use free-tier inputs).
   - **Sample Data Enforcement:** Fabricated 90-day sales records carry `is_sample_data: true`; API responses propagate `meta.is_sample_data = true` so every UI screen and report renders a prominent `"Sample Data"` banner.

---

## 9. Repository Folder Structure & Stage 1–7 Execution Roadmap

### 9.1 Recommended Monorepo Layout

```text
bizora/
├── apps/
│   ├── api/                        # Fastify + TS API server (Transactional + Auth + Founder API)
│   │   └── src/
│   │       ├── middleware/         # auth.ts, rbac.ts, tenantScope.ts, sampleDataHeader.ts
│   │       ├── modules/            # auth, clients, briefs, inventory, orders, returns, approvals, analytics, governance, founder
│   │       ├── db/                 # mongo.ts, tenantRepo.ts, indexes.ts (all 23 collections)
│   │       └── server.ts
│   ├── worker/                     # Durable Job Queue + 30 Agents + Model Router + Governor
│   │   └── src/
│   │       ├── router/             # modelRouter.ts, adapters/{gemini,cloudflareFlux,vtracer,bedrockStub}.ts
│   │       ├── governor/           # quotaBucket.ts, shadowCost.ts, retryEscalator.ts
│   │       ├── rag/                # retriever.ts (max-5), reindexer.ts (versioned)
│   │       └── agents/             # orchestrator, founderOrchestrator, managers/, specialists/
│   └── web/                        # Frontend on Cloudflare Pages (16 migrated screens + 4 new screens)
│       ├── public/                 # PWA manifest + service-worker.js (Offline Billing)
│       └── src/                    # Warm Minimal Editorial Tailwind tokens + IndexedDB sync client
├── packages/
│   └── shared/                     # Shared TypeScript types, Zod schemas, PLANS_CONFIG, RBAC matrix
├── infra/
│   └── n8n/                        # Exported n8n JSON workflows (SEO 3-4d, Weekly/Monthly, Daily Summary, Approval Timers)
└── scripts/
    ├── init-indexes.ts             # Creates all 23 collection indexes + TTL + Vector Search definition
    └── seed-sample-dataset.ts      # 90-day textile dataset (best sellers, slow items, returns, 1 lost parcel, 1 low-stock)
```

### 9.2 Stage 1–7 Build Order Mapped to Schedules & All 8 PRD Acceptance Tests

| Stage | PRD Est. | Core Deliverables | Automated Schedules Wired | PRD Acceptance Tests Satisfied |
| :--- | :-: | :--- | :--- | :--- |
| **Stage 1** | **22h** | MongoDB Atlas M0 (23 collections + indexes + TTL), Auth/RBAC (5 roles) & `TenantRepository`, Unified Model Router (`model_routes`), Governor + Shadow Cost (`usage_ledger` + alerts), Scoped RAG (max-5 + versioned embeddings), Brief Intake + Context Generator (gaps marked, nothing invented), Notification service | — | **Test #1** (Brief → Client file, nothing invented), **Test #3** (Client B cannot read Client A), **Test #8** (Every model call logged in `usage_ledger`) |
| **Stage 2** | **36h** | Fastify Transactional API (Products, Stock Movements, Orders, Returns, Billing Sync), Offline-First Billing & Stock PWA (IndexedDB + Service Worker + `bill_number` dedupe), Client/Staff dashboards wired | — | **Test #4** (Same bill twice → stock reduces once), **Test #5** (Offline bill syncs on reconnect) |
| **Stage 3** | **6h** | Anonymized textile pilot inventory loader + 90-day fabricated sample sales generator (shop + online, best sellers, slow items, returns, **1 lost parcel**, **1 low-stock item**), global `"Sample Data"` banner enforcement | — | Baseline validation across Analytics, Inventory & Governance |
| **Stage 4** | *Est. after S1* | Approval Engine (all deliverable rules + 5-case daily social timer state machine), n8n timer workflows, Social Manager + Content Planner + IG/FB/WA (+ YT/LI/Pin plan-gated) + Social Reporter + `Approvals.html` & `InternalApprovals.html` live wiring | Daily Social approval checks (5m n8n poll), Daily Client Summary | **Test #2 (Social)**, **Test #7** (All 5 daily social approval timing scenarios pass) |
| **Stage 5** | **26h** | Billing Software Connector adapter (1 connector tailored to pilot's billing tool, pushing idempotent `bill_number` batches via n8n/webhook into `/api/billing/sync`) | Connector polling / webhook sync | Production parity for software-billed pilots |
| **Stage 6** | *Est. after S2* | Website Manager + Page Builder + Copy + Updates + Catalogue, Founder Website Review gate, End-Customer Storefront (`/store/:slug`), Online Checkout (test mode), Auto-Courier booking on Packed (test mode), Return/Exchange/Lost-in-Transit ledger & Staff verification UI | — | **Test #2 (Website)**, **Test #6** (Return, damaged return, exchange & lost parcel stock effects match §10 exactly) |
| **Stage 7** | *Est. after S4* | Brand Manager + Logo & Identity (FLUX + VTracer) + Brand Kit, SEO Manager + Keywords + On-Page + Google Profile + Rank Report + Review Reply, Read-Only Inventory Agent, Analytics highlights (Elite), **Founder Orchestrator Private Console** | SEO Manager (every 3–4 days), Keywords (monthly), On-Page/GBP/Rank/Blogs (weekly) | **Test #2 (Brand & SEO)** + **Founder Orchestrator Done-When** (Accurate pending report with timestamp, 1 confirmed `origin: "founder"` task, 403 refusal for non-founder) |

### 9.3 Immediate Stage 1 Kickoff Plan (22-Hour Breakdown — Ready to Code)

1. **Hours 0–4 — Monorepo, Shared Contracts & MongoDB Foundation:**
   - Initialize workspace (`packages/shared`, `apps/api`, `apps/worker`).
   - Encode `PLANS_CONFIG` (₹29,999 / ₹70,000 / ₹1,99,999 setup; exact quotas & text budgets ₹900 / ₹1,800 / ₹4,200) and Zod schemas for all 23 collections.
   - Run `scripts/init-indexes.ts` on MongoDB Atlas M0 (including `{ client_id, bill_number, sku }` unique partial index, 90-day draft TTL, 7-day log TTL, and `knowledge_chunks` Atlas Vector Search index with `client_id` pre-filter).
2. **Hours 4–8 — Auth, 5-Role RBAC & Ironclad Tenant Scoping:**
   - Build JWT cookie auth, `requireRole(...)` middleware, and `TenantRepository` wrapper.
   - Write automated **Cross-Tenant Isolation Test (Acceptance Test #3)** proving Client B receives 403/empty on Client A documents and vector chunks.
3. **Hours 8–14 — Unified Model Router, Governor & Shadow Cost Ledger:**
   - Seed `model_routes` with Gemini Flash-Lite, Gemini 3.8 Flash, Gemini Embedding, FLUX.1 schnell (CF Workers AI), and VTracer.
   - Implement sliding-window rate limiter, `jobs` priority queue (`High > Mid > Base`, then FIFO), 2-retry → Handler escalation, and atomic `usage_ledger` writes with shadow production pricing + Founder threshold alerts.
   - Write **Cost Log Test (Acceptance Test #8)**.
4. **Hours 14–19 — Versioned Scoped RAG & Context Generator Pipeline:**
   - Build `knowledge_chunks` ingestion + `$vectorSearch` retriever hard-capped at `limit: 5` with `client_id` + `embedding_version` pre-filter.
   - Build Brief Intake endpoint + upload sanitizer + `Context Generator` (`Brief Reader` + `Gap Finder` using Flash-Lite for photos, 3.8 Flash for structured synthesis) with strict prompt-injection delimiters and zero-invention Zod validation.
   - Write **Brief-to-Client-File Test (Acceptance Test #1)**.
5. **Hours 19–22 — Notification Service & Stage 1 Verification:**
   - Implement `notifications` service (in-app feed + test WhatsApp/email adapter stub) for cost alerts, Handler escalations, and brief-ready events.
   - Verify all 3 Stage 1 acceptance tests pass end-to-end before entering Stage 2 (36h API + Offline Billing PWA).
