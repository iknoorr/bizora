(function () {
  "use strict";

  const STATE_KEY = "bizora_prototype_state_v1";

  const SCREENS = [
    {
      group: "Build Progress & Setup",
      items: [
        { label: "Build & Connection Dashboard", tag: "Live Status", path: "../status-dashboard.html", file: "status-dashboard.html" }
      ]
    },
    {
      group: "Public & Onboarding",
      items: [
        { label: "Public Landing Page", tag: "Website", path: "../landing-page/PublicLandingPage.html", file: "PublicLandingPage.html" },
        { label: "End-Customer Storefront", tag: "Screen #19", path: "/store/aarav-textiles", file: "Storefront.html" },
        { label: "Log In, Sign Up & Plan Selection", tag: "Auth", path: "../auth-onboarding/AuthAndOnboarding.html", file: "AuthAndOnboarding.html" },
        { label: "Internal Team Login", tag: "Team Auth", path: "../internal-portal/InternalTeamLogin.html", file: "InternalTeamLogin.html" }
      ]
    },
    {
      group: "Client Portal",
      items: [
        { label: "Business Dashboard", tag: "Overview", path: "../client-portal/ClientPortalDashboard.html", file: "ClientPortalDashboard.html" },
        { label: "Business Brief & Context File", tag: "Brief / RAG", path: "../client-portal/BriefIntake.html", file: "BriefIntake.html" },
        { label: "Offline Shop Billing & Stock", tag: "Stage 2 PWA", path: "../staff-portal/OfflineBillingPWA.html", file: "OfflineBillingPWA.html" },
        { label: "AI Business Assistant", tag: "Customer AI", path: "../client-portal/CustomerAIAssistant.html", file: "CustomerAIAssistant.html" },
        { label: "Approvals", tag: "Content QA", path: "../client-portal/Approvals.html", file: "Approvals.html" },
        { label: "Content Calendar", tag: "Schedule", path: "../client-portal/ContentCalendar.html", file: "ContentCalendar.html" },
        { label: "Business Analytics", tag: "KPIs", path: "../client-portal/Analytics.html", file: "Analytics.html" },
        { label: "Invoices & Billing", tag: "Finance", path: "../client-portal/Invoices.html", file: "Invoices.html" },
        { label: "Account Settings", tag: "Settings", path: "../client-portal/CustomerSettings.html", file: "CustomerSettings.html" }
      ]
    },
    {
      group: "Internal Service Provider Portal",
      items: [
        { label: "Service Provider Dashboard", tag: "Portfolio", path: "../internal-portal/InternalServiceDashboard.html", file: "InternalServiceDashboard.html" },
        { label: "AI Business Assistant", tag: "Internal AI", path: "../internal-portal/BizoraAIBusinessAssistant.html", file: "BizoraAIBusinessAssistant.html" },
        { label: "Internal Approvals", tag: "QA Queue", path: "../internal-portal/InternalApprovals.html", file: "InternalApprovals.html" },
        { label: "Governance", tag: "Cost & Data", path: "../internal-portal/Governance.html", file: "Governance.html" },
        { label: "Internal Invoices & Payments", tag: "Receivables", path: "../internal-portal/InternalInvoices.html", file: "InternalInvoices.html" },
        { label: "Internal Settings", tag: "Workspace", path: "../internal-portal/InternalSettings.html", file: "InternalSettings.html" }
      ]
    }
  ];

  function loadState() {
    try {
      return JSON.parse(localStorage.getItem(STATE_KEY) || "{}");
    } catch (_) {
      return {};
    }
  }

  function saveState(patch) {
    try {
      const next = Object.assign(loadState(), patch);
      localStorage.setItem(STATE_KEY, JSON.stringify(next));
      return next;
    } catch (_) {
      return patch;
    }
  }

  function showProtoToast(msg) {
    let el = document.getElementById("bz-proto-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "bz-proto-toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function getCurrentFile() {
    const parts = window.location.pathname.split("/");
    return parts[parts.length - 1] || "";
  }

  // 1. Wire AuthAndOnboarding URL query parameters (?mode=signup|onboarding&plan=essential|growth|elite|custom)
  function enhanceAuthOnboarding() {
    const file = getCurrentFile();
    if (file !== "AuthAndOnboarding.html") return;

    const params = new URLSearchParams(window.location.search);
    const mode = params.get("mode");
    const plan = params.get("plan");

    if (mode && typeof window.switchMode === "function") {
      if (mode === "signup" || mode === "onboarding" || mode === "signin") {
        window.switchMode(mode);
      }
    }

    // Plan radio visual selection + query param preselection
    const onboardingPanel = document.getElementById("panel-onboarding");
    if (onboardingPanel) {
      const planRadios = onboardingPanel.querySelectorAll('input[type="radio"][name="plan"]');
      const updatePlanBorders = () => {
        planRadios.forEach((radio) => {
          const card = radio.closest("label");
          if (!card) return;
          if (radio.checked) {
            card.classList.remove("border", "border-light-outline-variant", "bg-light-surface-container-lowest");
            card.classList.add("border-2", "border-light-primary", "bg-light-surface-container-low");
          } else {
            card.classList.remove("border-2", "border-light-primary", "bg-light-surface-container-low");
            card.classList.add("border", "border-light-outline-variant", "bg-light-surface-container-lowest");
          }
        });
      };

      planRadios.forEach((radio) => {
        radio.addEventListener("change", () => {
          updatePlanBorders();
          const titleEl = radio.closest("label")?.querySelector(".font-title");
          if (titleEl) {
            saveState({ selectedPlan: titleEl.textContent.trim() + " Plan" });
          }
        });
      });

      if (plan && planRadios.length >= 3) {
        const planMap = {
          essential: { idx: 0, label: "Bizora Essential Plan" },
          starter: { idx: 0, label: "Bizora Essential Plan" },
          growth: { idx: 1, label: "Bizora Growth Plan" },
          elite: { idx: 2, label: "Bizora Elite Plan" }
        };
        if (planMap[plan]) {
          planRadios[planMap[plan].idx].checked = true;
          updatePlanBorders();
          saveState({ selectedPlan: planMap[plan].label });
        } else if (plan === "custom") {
          showProtoToast("Custom package builder ready — select your services below");
        }
      }
    }

    // Wire Forgot password link cleanly
    const resetLink = document.querySelector('a[href="#reset"]');
    if (resetLink) {
      resetLink.addEventListener("click", (e) => {
        e.preventDefault();
        showProtoToast("Password reset link sent to your work email");
      });
    }

    // Wire live Log In form -> POST /api/auth/login
    const signinForm = document.getElementById("signin-form");
    if (signinForm) {
      signinForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errEl = document.getElementById("signin-error");
        const submitBtn = document.getElementById("signin-submit");
        const email = document.getElementById("signin-email")?.value?.trim() || "";
        const password = document.getElementById("signin-password")?.value || "";
        if (errEl) errEl.hidden = true;
        if (submitBtn) submitBtn.disabled = true;
        try {
          const res = await fetch("/api/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password })
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            if (errEl) {
              errEl.textContent = data.error || "Invalid email or password.";
              errEl.hidden = false;
            }
            if (submitBtn) submitBtn.disabled = false;
            return;
          }
          window.location.href = "../client-portal/ClientPortalDashboard.html";
        } catch (_) {
          window.location.href = "../client-portal/ClientPortalDashboard.html";
        }
      });
    }

    // Wire live Sign Up form -> POST /api/auth/signup
    const signupForm = document.getElementById("signup-form");
    if (signupForm) {
      signupForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errEl = document.getElementById("signup-error");
        const submitBtn = document.getElementById("signup-submit");
        const fullName = document.getElementById("signup-name")?.value?.trim() || "";
        const businessName = document.getElementById("signup-business")?.value?.trim() || "";
        const email = document.getElementById("signup-email")?.value?.trim() || "";
        const password = document.getElementById("signup-password")?.value || "";
        if (errEl) errEl.hidden = true;
        if (submitBtn) submitBtn.disabled = true;
        try {
          const res = await fetch("/api/auth/signup", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fullName, businessName, email, password, planTier: "mid" })
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            if (errEl) {
              errEl.textContent = data.error || "Could not create account.";
              errEl.hidden = false;
            }
            if (submitBtn) submitBtn.disabled = false;
            return;
          }
          saveState({
            businessName,
            ownerName: fullName,
            selectedPlan: data.plan?.displayName ? data.plan.displayName + " Plan" : "Bizora Growth Plan"
          });
          showProtoToast("Account created! Choose your package below.");
          if (typeof window.switchMode === "function") window.switchMode("onboarding");
          if (submitBtn) submitBtn.disabled = false;
        } catch (_) {
          if (typeof window.switchMode === "function") window.switchMode("onboarding");
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }

    // Wire live Plan Selection form -> POST /api/clients/select-plan
    const onboardingForm = document.getElementById("onboarding-form");
    if (onboardingForm) {
      onboardingForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const selectedRadio = onboardingForm.querySelector('input[type="radio"][name="plan"]:checked');
        const planSlug = selectedRadio?.value || "growth";
        const checkedServices = Array.from(
          onboardingForm.querySelectorAll('input[type="checkbox"]:checked')
        ).map((cb) => cb.closest("label")?.textContent?.trim() || "");
        try {
          const res = await fetch("/api/clients/select-plan", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ plan: planSlug, selectedServices: checkedServices })
          });
          if (res.ok) {
            const data = await res.json();
            if (data.plan?.displayName) {
              saveState({ selectedPlan: data.plan.displayName + " Plan" });
            }
          }
        } catch (_) {}
        window.location.href = "../client-portal/ClientPortalDashboard.html";
      });
    }
  }

  // 2. Apply live authenticated MongoDB session (or saved demo overrides) inside Client Portal screens
  async function applySharedPortalState() {
    const state = loadState();
    const path = window.location.pathname;

    // Wire Logout links to clear live HttpOnly cookie cleanly
    document.querySelectorAll('a[href*="InternalTeamLogin.html"], a[href*="AuthAndOnboarding.html"]').forEach((link) => {
      if (/logout/i.test(link.textContent || "")) {
        link.addEventListener("click", async (e) => {
          e.preventDefault();
          try {
            await fetch("/api/auth/logout", { method: "POST" });
          } catch (_) {}
          window.location.href = link.getAttribute("href");
        });
      }
    });

    let liveBizName = null;
    let livePlanName = state.selectedPlan || null;
    let liveUserName = null;

    try {
      const res = await fetch("/api/auth/me");
      if (res.ok) {
        const data = await res.json();
        if (data.authenticated) {
          liveUserName = data.user?.name || null;
          liveBizName = data.client?.displayName || null;
          if (data.plan?.displayName) {
            livePlanName = data.plan.displayName + " Plan";
          }
        }
      }
    } catch (_) {}

    if (!path.includes("/client-portal/")) return;

    const sidebar = document.getElementById("portal-sidebar");
    if (sidebar) {
      sidebar.querySelectorAll("span, p").forEach((el) => {
        const text = el.textContent.trim();
        if (liveBizName && text === "Aarav Textiles") {
          el.textContent = liveBizName;
        }
        if (livePlanName && (text === "Bizora Growth Plan" || text === "All-in-One Growth Plan")) {
          el.textContent = livePlanName;
        }
      });
    }

    if (liveBizName) {
      const bizInitials = liveBizName
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((p) => p[0].toUpperCase())
        .join("");
      document.querySelectorAll("header span, main span, main p, aside span").forEach((el) => {
        if (el.children.length === 0) {
          const t = el.textContent;
          if (t.trim() === "Aarav Textiles") el.textContent = liveBizName;
          else if (t.trim() === "AT" && bizInitials) el.textContent = bizInitials;
          else if (t.includes("Aarav Textiles")) el.textContent = t.replaceAll("Aarav Textiles", liveBizName);
        }
      });
    }

    if (liveUserName) {
      const firstName = liveUserName.split(/\s+/)[0] || liveUserName;
      const initials = liveUserName
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((p) => p[0].toUpperCase())
        .join("");

      document.querySelectorAll("header span, header p, header div").forEach((el) => {
        if (el.children.length === 0) {
          const t = el.textContent.trim();
          if (t === "Aarav Mehta") el.textContent = liveUserName;
          if (t === "AM" && initials) el.textContent = initials;
        }
      });

      document.querySelectorAll("main p, main h1, main span").forEach((el) => {
        if (el.children.length === 0) {
          const t = el.textContent;
          if (t.includes("Welcome back, Aarav.")) {
            el.textContent = t.replace("Welcome back, Aarav.", `Welcome back, ${firstName}.`);
          }
          if (livePlanName && t.trim() === "Bizora Growth") {
            el.textContent = livePlanName.replace(/\s+Plan$/, "");
          }
        }
      });
    }
  }

  // 3. Build unobtrusive Prototype Navigator Edge Pull-Tab + Drawer
  function mountPrototypeNavigator() {
    const currentFile = getCurrentFile();

    const totalScreens = SCREENS.reduce((acc, g) => acc + g.items.length, 0);
    const fab = document.createElement("button");
    fab.id = "bz-proto-fab";
    fab.type = "button";
    fab.setAttribute("aria-label", "Open Bizora Screen Navigator");
    fab.innerHTML = `<span class="bz-dot"></span><span>Screens (${totalScreens})</span>`;

    const backdrop = document.createElement("div");
    backdrop.id = "bz-proto-backdrop";

    const drawer = document.createElement("aside");
    drawer.id = "bz-proto-drawer";
    drawer.setAttribute("aria-label", "Bizora Prototype Screen Navigator");

    const groupsHtml = SCREENS.map((group) => {
      const linksHtml = group.items
        .map((item) => {
          const active = item.file === currentFile ? " active" : "";
          return `<a class="bz-screen-link${active}" href="${item.path}">
            <span>${item.label}</span>
            <span class="bz-screen-tag">${item.tag}</span>
          </a>`;
        })
        .join("");
      return `<div>
        <div class="bz-group-label">${group.group}</div>
        <div class="bz-screen-list">${linksHtml}</div>
      </div>`;
    }).join("");

    drawer.innerHTML = `
      <div class="bz-drawer-head">
        <div class="bz-drawer-title">
          <strong>Bizora Platform</strong>
          <span>${totalScreens} live &amp; portal screens</span>
        </div>
        <button type="button" class="bz-drawer-close" id="bz-proto-close" aria-label="Close navigator">×</button>
      </div>
      <div class="bz-drawer-body">${groupsHtml}</div>
      <div class="bz-drawer-foot">
        <span>Shortcut: <kbd>Shift + P</kbd></span>
        <button type="button" class="bz-reset-btn" id="bz-proto-reset">Reset Demo</button>
      </div>
    `;

    document.body.appendChild(fab);
    document.body.appendChild(backdrop);
    document.body.appendChild(drawer);

    function openDrawer() {
      backdrop.classList.add("open");
      drawer.classList.add("open");
    }

    function closeDrawer() {
      backdrop.classList.remove("open");
      drawer.classList.remove("open");
    }

    fab.addEventListener("click", openDrawer);
    backdrop.addEventListener("click", closeDrawer);
    drawer.querySelector("#bz-proto-close").addEventListener("click", closeDrawer);
    drawer.querySelector("#bz-proto-reset").addEventListener("click", () => {
      try {
        localStorage.removeItem(STATE_KEY);
      } catch (_) {}
      closeDrawer();
      showProtoToast("Demo state reset");
      setTimeout(() => window.location.reload(), 450);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && drawer.classList.contains("open")) {
        closeDrawer();
      }
      if (e.shiftKey && (e.key === "P" || e.key === "p") && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) {
        e.preventDefault();
        if (drawer.classList.contains("open")) closeDrawer();
        else openDrawer();
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    enhanceAuthOnboarding();
    applySharedPortalState();
    mountPrototypeNavigator();
  });
})();
