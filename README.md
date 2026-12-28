# Bizora — Interactive Prototype

A fully clickable, multi-screen interactive prototype built directly from the 15 Stitch screens for the **Bizora** business services platform.

## Quick Start

Serve the folder with any static HTTP server:

```bash
python3 -m http.server 8080
```

Then open [http://localhost:8080](http://localhost:8080) in your browser.

## Included Screens

### Public & Onboarding
- `landing-page/PublicLandingPage.html` — Public Landing Page (with interactive *Try Bizora* creative generator, service packages, and language switcher)
- `auth-onboarding/AuthAndOnboarding.html` — Log In, Sign Up & Service Plan Selection
- `internal-portal/InternalTeamLogin.html` — Bizora Internal Team Sign In

### Client Portal (Aarav Textiles)
- `client-portal/ClientPortalDashboard.html` — Business Dashboard
- `client-portal/CustomerAIAssistant.html` — AI Business Assistant (Customer Portal)
- `client-portal/Approvals.html` — Social Media Content Approvals
- `client-portal/ContentCalendar.html` — Content Calendar (Weekly & Monthly views + content requests)
- `client-portal/Analytics.html` — Business Analytics
- `client-portal/Invoices.html` — Invoices & Billing
- `client-portal/CustomerSettings.html` — Account Settings

### Internal Service Provider Portal (Bizora Team)
- `internal-portal/InternalServiceDashboard.html` — Internal Service Provider Dashboard (Portfolio & Client drill-downs + live AI widget)
- `internal-portal/BizoraAIBusinessAssistant.html` — AI Business Assistant (Internal Portfolio AI)
- `internal-portal/InternalApprovals.html` — Internal Approvals & QA Queue
- `internal-portal/Governance.html` — Cost & Data Governance
- `internal-portal/InternalInvoices.html` — Internal Invoices & Payments
- `internal-portal/InternalSettings.html` — Internal Settings

## Prototype Features
- **Exact Stitch fidelity**: Preserves the Warm Minimal Editorial design system (`#FAF7F2` warm ivory, `#F0E9DF` soft beige, `#963D1D` deep terracotta, `Manrope` + `Red Hat Mono`).
- **End-to-end navigation**: Every sidebar link, CTA button, package button, and portal login flow connects seamlessly with zero dead links.
- **Deduplicated local assets**: All images and logos are stored locally under `assets/` with zero broken thumbnails.
- **Quick Screen Switcher**: Click the floating **Screens (16)** pill (or press `Shift + P`) on any screen to jump directly across Public, Client Portal, and Internal Portal views.
