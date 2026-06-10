(() => {
  "use strict";

  console.log("🧠 Companion Cube HUD loaded (cached-scan v8)");

  const OVERLAY_ID = "cc-hud-overlay";
  const OVERLAY_PILL_ID = "cc-hud-pill";

  const QUERY_BANDS = { mild: 2000, elevated: 8000, critical: 16000 };
  const FILE_BANDS = { mild: 5000, elevated: 15000, critical: 30000 };
  const CONTEXT_PCT_BANDS = { band1: 0.25, band2: 0.60, band3: 1.0 };

  const PLAN_MODEL_LIMITS = {
    free: { default: 27000 },
    go: { default: 54000, extended: 256000 },
    plus: { default: 54000, extended: 256000 },
    pro: { default: 128000, extended: 400000 },
    business: { default: 54000, extended: 256000 },
    enterprise: { default: 128000, extended: 256000 },
    unknown: { default: 128000 }
  };

  const VALID_PLANS = ["free", "go", "plus", "pro", "business", "enterprise"];
  const CHAT_CACHE_STORAGE_KEY = "cc_chatCaches";
  const MAX_CACHED_CHATS = 60;

  const EXTRA_OVERHEAD_ESTIMATE = 0;
  const UPDATE_DEBOUNCE_MS = 250;
  const TELEMETRY_MIN_INTERVAL_MS = 700;
  const DEFAULT_MODEL_NAME = "Unknown";

  const EARLIER_CUES = [
    "earlier", "previously", "from before", "above", "back to", "as i said",
    "like i said", "the first message", "initial instructions", "earlier in the chat",
    "earlier in the conversation", "from the beginning", "at the start",
    "in the first file", "in the earlier file", "go back", "refer back",
    "from above", "previous message", "previous turn", "earlier turn"
  ];

  const TURN_SELECTORS = [
    'article[data-testid^="conversation-turn-"]',
    "[data-message-author-role]",
    "article"
  ].join(",");

  const ATTACHMENT_SELECTORS = [
    "a[href]",
    "a[download]",
    '[data-testid*="attachment" i]',
    '[data-testid*="file" i]',
    '[class*="attachment" i]',
    '[class*="file" i]',
    "button[aria-label]",
    "div[aria-label]",
    "span[aria-label]",
    "div[title]",
    "span[title]"
  ].join(",");

  let showFiles = false;
  let overlayHidden = false;
  let updateTimer = null;
  let lastTelemetrySentAt = 0;
  let lastSnapshotHash = "";

  let lastAssistantText = "";
  let streamStartAt = null;
  let submitAt = null;
  let firstAssistantTokenAt = null;
  let submitSeq = 0;
  let mutationCountDuringStreaming = 0;
  let sessionTtftSamples = [];

  const seenTurns = new Map();
  let currentChatKey = null;
  let lastDetectedChatTitle = "";

  let scanInProgress = false;
  let scanCancelRequested = false;
  let scanStatusText = "Idle";

  let settings = { manualPlan: "plus" };
  let settingsLoaded = false;

  let chatCaches = {};
  let cacheLoadedForChatKey = null;
  let pendingCacheSave = null;

  function hashString(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = (h << 5) - h + str.charCodeAt(i);
      h |= 0;
    }
    return String(h);
  }

  function esc(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function bandFor(value, bands) {
    if (value >= bands.critical) return 3;
    if (value >= bands.elevated) return 2;
    if (value >= bands.mild) return 1;
    return 0;
  }

  function contextBandForPct(value) {
    if (value >= CONTEXT_PCT_BANDS.band2) return 3;
    if (value >= CONTEXT_PCT_BANDS.band1) return 2;
    if (value >= 0.10) return 1;
    return 0;
  }

  function warningCodeFromName(name) {
    switch (name) {
      case "load": return 1;
      case "positional": return 2;
      case "effective_context": return 3;
      default: return 0;
    }
  }

  function approxTokens(text) {
    if (!text) return 0;
    const cleaned = String(text).replace(/\s+/g, " ").trim();
    if (!cleaned) return 0;
    return Math.max(1, Math.ceil(cleaned.length / 4));
  }

  function parseMaybeSizeToBytes(text) {
    if (!text) return null;
    const match = String(text).match(/(\d+(?:\.\d+)?)\s*(kb|mb|gb|b)\b/i);
    if (!match) return null;
    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(value)) return null;
    if (unit === "b") return value;
    if (unit === "kb") return value * 1024;
    if (unit === "mb") return value * 1024 * 1024;
    if (unit === "gb") return value * 1024 * 1024 * 1024;
    return null;
  }

  function extensionWeight(ext) {
    const e = String(ext || "").toLowerCase();
    if (["txt", "md", "json", "xml", "yaml", "yml", "html", "js", "ts", "py", "sql", "csv", "tsv"].includes(e)) return 1 / 4;
    if (["pdf", "docx", "doc", "pptx", "ppt", "xlsx", "xls"].includes(e)) return 1 / 6;
    if (["png", "jpg", "jpeg", "gif", "webp"].includes(e)) return 0;
    return 1 / 5;
  }

  function estimateTokensFromBytes(bytes, ext) {
    if (!Number.isFinite(bytes) || bytes <= 0) return 0;
    return Math.round(bytes * extensionWeight(ext));
  }

  function titleCasePlan(plan) {
    const map = {
      free: "Free",
      go: "Go",
      plus: "Plus",
      pro: "Pro",
      business: "Business",
      enterprise: "Enterprise",
      unknown: "Unknown"
    };
    return map[plan] || plan;
  }

  function normalizePlan(value) {
    const v = String(value || "").toLowerCase().trim();
    return VALID_PLANS.includes(v) ? v : "plus";
  }

  function loadSettings() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(["cc_manualPlan", CHAT_CACHE_STORAGE_KEY], (result) => {
          settings.manualPlan = normalizePlan(result.cc_manualPlan || "plus");
          chatCaches = result[CHAT_CACHE_STORAGE_KEY] || {};
          settingsLoaded = true;
          resolve();
        });
      } catch (err) {
        console.warn("Failed to load settings/cache:", err);
        settingsLoaded = true;
        resolve();
      }
    });
  }

  function saveSettings() {
    try {
      chrome.storage.local.set({ cc_manualPlan: settings.manualPlan });
    } catch (err) {
      console.warn("Failed to save settings:", err);
    }
  }

  function trimChatCaches(obj) {
    const entries = Object.entries(obj);
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    return Object.fromEntries(entries.slice(0, MAX_CACHED_CHATS));
  }

  function scheduleCacheSave() {
    if (!currentChatKey) return;
    if (pendingCacheSave) clearTimeout(pendingCacheSave);

    pendingCacheSave = setTimeout(() => {
      pendingCacheSave = null;
      try {
        const turnsObj = {};
        for (const [id, turn] of seenTurns.entries()) {
          turnsObj[id] = {
            role: turn.role,
            text: turn.text,
            tokenCount: turn.tokenCount,
            lastSeenAt: turn.lastSeenAt
          };
        }

        chatCaches[currentChatKey] = {
          updatedAt: Date.now(),
          title: lastDetectedChatTitle || "",
          turns: turnsObj
        };

        chatCaches = trimChatCaches(chatCaches);

        chrome.storage.local.set({
          [CHAT_CACHE_STORAGE_KEY]: chatCaches
        });
      } catch (err) {
        console.warn("Failed to save chat cache:", err);
      }
    }, 500);
  }

  function hydrateSeenTurnsFromCache(chatKey) {
    seenTurns.clear();
    const cache = chatCaches[chatKey];
    if (!cache || !cache.turns) {
      cacheLoadedForChatKey = chatKey;
      return;
    }

    for (const [id, turn] of Object.entries(cache.turns)) {
      seenTurns.set(id, {
        turnId: id,
        role: turn.role,
        text: turn.text,
        tokenCount: turn.tokenCount,
        lastSeenAt: turn.lastSeenAt || Date.now()
      });
    }

    cacheLoadedForChatKey = chatKey;
  }

  function resetRuntimeStateOnly() {
    lastAssistantText = "";
    streamStartAt = null;
    submitAt = null;
    firstAssistantTokenAt = null;
    submitSeq = 0;
    mutationCountDuringStreaming = 0;
    sessionTtftSamples = [];
    lastSnapshotHash = "";
  }

  function switchToChat(chatKey, reason) {
    console.log("🔄 Switching chat cache:", reason, chatKey);
    currentChatKey = chatKey;
    resetRuntimeStateOnly();
    hydrateSeenTurnsFromCache(chatKey);
  }

  function getChatKey() {
    try {
      const url = new URL(window.location.href);
      return url.pathname || "unknown-chat";
    } catch {
      return window.location.pathname || "unknown-chat";
    }
  }

  function getVisibleChatTitle() {
    const titleCandidates = Array.from(
      document.querySelectorAll("h1, h2, header, [data-testid*='conversation' i], [data-testid*='chat-title' i]")
    )
      .map((el) => (el.textContent || "").trim())
      .filter(Boolean);

    return titleCandidates[0] || "";
  }

  function getOverlay() {
    let el = document.getElementById(OVERLAY_ID);
    if (el) return el;

    el = document.createElement("div");
    el.id = OVERLAY_ID;
    el.style.cssText = [
      "position:fixed",
      "top:14px",
      "right:14px",
      "z-index:2147483647",
      "width:390px",
      "max-height:85vh",
      "overflow:auto",
      "padding:12px 12px 10px",
      "border-radius:14px",
      "background:rgba(18,18,22,0.92)",
      "backdrop-filter:blur(14px)",
      "color:#fff",
      "font:12px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif",
      "box-shadow:0 10px 30px rgba(0,0,0,0.35)",
      "border:1px solid rgba(255,255,255,0.10)"
    ].join(";");

    el.addEventListener("pointerdown", (event) => {
      const target = event.target;
      if (!target) return;

      const filesBtn = target.closest("[data-ti-toggle-files]");
      const hideBtn = target.closest("[data-ti-hide]");
      const cacheBtn = target.closest("[data-ti-cache-full-chat]");
      const planBtn = target.closest("[data-ti-plan]");

      if (!filesBtn && !hideBtn && !cacheBtn && !planBtn) return;

      event.preventDefault();
      event.stopPropagation();

      if (filesBtn) {
        showFiles = !showFiles;
        scheduleUpdate();
        return;
      }

      if (hideBtn) {
        setOverlayHidden(true);
        return;
      }

      if (cacheBtn) {
        if (scanInProgress) {
          scanCancelRequested = true;
          scanStatusText = "Stopping…";
          scheduleUpdate();
        } else {
          cacheFullChat().catch((err) => {
            console.error("Cache full chat failed:", err);
            scanStatusText = "Scan failed";
            scheduleUpdate();
          });
        }
        return;
      }

      if (planBtn) {
        const selected = normalizePlan(planBtn.getAttribute("data-ti-plan"));
        settings.manualPlan = selected;
        saveSettings();
        scheduleUpdate();
      }
    });

    document.body.appendChild(el);
    return el;
  }

  function getOverlayPill() {
    let el = document.getElementById(OVERLAY_PILL_ID);
    if (el) return el;

    el = document.createElement("button");
    el.id = OVERLAY_PILL_ID;
    el.textContent = "CC";
    el.style.cssText = [
      "position:fixed",
      "top:14px",
      "right:14px",
      "z-index:2147483647",
      "padding:10px 12px",
      "border-radius:999px",
      "background:rgba(18,18,22,0.92)",
      "backdrop-filter:blur(14px)",
      "color:#fff",
      "font:12px/1 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif",
      "border:1px solid rgba(255,255,255,0.14)",
      "box-shadow:0 10px 30px rgba(0,0,0,0.35)",
      "cursor:pointer",
      "display:none"
    ].join(";");

    el.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setOverlayHidden(false);
    });

    document.body.appendChild(el);
    return el;
  }

  function setOverlayHidden(hidden) {
    overlayHidden = hidden;
    const overlay = getOverlay();
    const pill = getOverlayPill();
    overlay.style.display = hidden ? "none" : "block";
    pill.style.display = hidden ? "block" : "none";
  }

  function inferRole(turnEl) {
    const explicit = turnEl.getAttribute("data-message-author-role");
    if (explicit === "user" || explicit === "assistant") return explicit;

    const testId = turnEl.getAttribute("data-testid") || "";
    if (/user/i.test(testId)) return "user";
    if (/assistant/i.test(testId)) return "assistant";

    const labelish = [
      turnEl.getAttribute("aria-label") || "",
      turnEl.className || ""
    ].join(" ");

    if (/user/i.test(labelish)) return "user";
    if (/assistant/i.test(labelish)) return "assistant";
    return null;
  }

  function extractTurnText(turnEl) {
    const clone = turnEl.cloneNode(true);
    clone.querySelectorAll("button, svg, nav, style, script").forEach((n) => n.remove());
    return (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  function stableTurnId(el, role, text, index) {
    return (
      el.getAttribute("data-message-id") ||
      el.getAttribute("data-testid") ||
      `${role}-${hashString(text)}-${index}`
    );
  }

  function getTurns() {
    const nodes = Array.from(document.querySelectorAll(TURN_SELECTORS));

    const filtered = nodes.filter((node) => {
      if (!(node instanceof HTMLElement)) return false;
      const text = extractTurnText(node);
      const role = inferRole(node);
      return !!role && text.length > 0;
    });

    const deduped = [];
    const seen = new Set();

    filtered.forEach((node, index) => {
      const role = inferRole(node) || "unknown";
      const text = extractTurnText(node);
      const id = stableTurnId(node, role, text, index);
      if (seen.has(id)) return;
      seen.add(id);
      deduped.push({ el: node, id, role, text });
    });

    return deduped.map((item) => ({
      turnId: item.id,
      role: item.role,
      text: item.text,
      tokenCount: approxTokens(item.text),
      el: item.el
    }));
  }

  function getLatestUserTextareaText() {
    const textarea =
      document.querySelector("textarea") ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('[contenteditable="true"]');

    if (!textarea) return "";
    if (textarea instanceof HTMLTextAreaElement) return textarea.value.trim();
    return (textarea.innerText || textarea.textContent || "").trim();
  }

  function hasStopButton() {
    const labels = Array.from(document.querySelectorAll("button"))
      .map((b) => (b.getAttribute("aria-label") || b.textContent || "").trim().toLowerCase());

    return labels.some((txt) =>
      txt === "stop" ||
      txt === "stop generating" ||
      txt === "stop streaming" ||
      txt.includes("stop generating")
    );
  }

  function detectModel() {
    const texts = Array.from(document.querySelectorAll("button, span, div"))
      .slice(0, 500)
      .map((el) => (el.textContent || "").trim())
      .filter(Boolean)
      .join(" \n ");

    const modelMatch =
      texts.match(/\bGPT-5(?:\.\d+)?(?:\s+(?:Thinking|Pro|Instant|Mini|Nano))?\b/i) ||
      texts.match(/\bGPT-\d(?:\.\d+)?(?:\s+\w+)?\b/i) ||
      texts.match(/\bo\d(?:-[\w.]+)?\b/i);

    return modelMatch ? modelMatch[0].trim() : DEFAULT_MODEL_NAME;
  }

  function getContextLimit(plan, model) {
    const planConfig = PLAN_MODEL_LIMITS[plan] || PLAN_MODEL_LIMITS.unknown;
    const modelText = String(model || "").toLowerCase();

    if (plan === "pro") {
      if (modelText.includes("pro")) return planConfig.extended || planConfig.default;
      return planConfig.default;
    }

    if (["go", "plus", "business", "enterprise"].includes(plan)) {
      if (modelText.includes("thinking") || modelText.includes("extended") || modelText.includes("long")) {
        return planConfig.extended || planConfig.default;
      }
      return planConfig.default;
    }

    return planConfig.default;
  }

  function collectFilesFromTurn(turnEl) {
    const files = [];
    const seen = new Set();
    const nodes = turnEl.querySelectorAll(ATTACHMENT_SELECTORS);

    for (const node of nodes) {
      const text = [
        node.textContent || "",
        node.getAttribute("aria-label") || "",
        node.getAttribute("title") || "",
        node.getAttribute("download") || "",
        node.getAttribute("href") || ""
      ].join(" ").trim();

      if (!text || text.length > 400) continue;

      const fileMatch = text.match(/\b([^\\/:"*?<>|\n\r\t]{1,120})\.(pdf|docx|doc|xlsx|xls|csv|tsv|pptx|ppt|png|jpg|jpeg|gif|webp|zip|rar|7z|txt|md|rtf|json|xml|yaml|yml|html|js|ts|py|ipynb|sql|parquet)\b/i);
      if (!fileMatch) continue;

      const name = `${fileMatch[1]}.${fileMatch[2]}`;
      if (seen.has(name)) continue;
      seen.add(name);

      const ext = fileMatch[2].toLowerCase();
      const bytes = parseMaybeSizeToBytes(text);
      const estTokens = estimateTokensFromBytes(bytes, ext);

      files.push({ name, ext, bytes: bytes || null, estimatedTokens: estTokens });
    }

    return files;
  }

  function collectUserFiles(turns) {
    const out = [];
    const seen = new Set();

    for (const turn of turns) {
      if (turn.role !== "user") continue;
      const files = collectFilesFromTurn(turn.el);

      for (const file of files) {
        const key = `${file.name}|${file.bytes || 0}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(file);
      }
    }

    return out;
  }

  function countEarlierContextCues(text) {
    const lower = String(text || "").toLowerCase();
    let count = 0;
    for (const cue of EARLIER_CUES) {
      if (lower.includes(cue)) count++;
    }
    return count;
  }

  function inferStatus(turns, currentDraftText, latestAssistantTextNow) {
    const stopVisible = hasStopButton();

    if (stopVisible) {
      if (streamStartAt == null) streamStartAt = Date.now();
      return latestAssistantTextNow ? "writing" : "thinking";
    }

    if (currentDraftText) return "composing";
    if (latestAssistantTextNow && latestAssistantTextNow !== lastAssistantText) return "writing";
    if (turns.length === 0) return "idle";
    return "idle";
  }

  function resolveDominantWarning(loadBand, positionalBand, contextBand) {
    const candidates = [
      { name: "positional", band: positionalBand, priority: 3 },
      { name: "effective_context", band: contextBand, priority: 2 },
      { name: "load", band: loadBand, priority: 1 }
    ].filter((x) => x.band > 0);

    if (!candidates.length) return { dominantWarning: "none", dominantSeverity: 0 };

    candidates.sort((a, b) => {
      if (b.band !== a.band) return b.band - a.band;
      return b.priority - a.priority;
    });

    return {
      dominantWarning: candidates[0].name,
      dominantSeverity: candidates[0].band
    };
  }

  function maybeRecordLifecycle(status, currentAssistantTokens) {
    const now = Date.now();

    if (status === "writing" || status === "thinking") {
      if (submitAt == null) {
        submitAt = now;
        submitSeq += 1;
        mutationCountDuringStreaming = 0;
        firstAssistantTokenAt = null;
      }

      if (streamStartAt == null) streamStartAt = now;

      if (currentAssistantTokens > 0 && firstAssistantTokenAt == null) {
        firstAssistantTokenAt = now;
        const ttft = firstAssistantTokenAt - submitAt;
        if (Number.isFinite(ttft) && ttft >= 0) {
          sessionTtftSamples.push(ttft);
          sessionTtftSamples = sessionTtftSamples.slice(-12);
        }
      }
    } else if (streamStartAt != null && (status === "idle" || status === "composing")) {
      streamStartAt = null;
      submitAt = null;
      firstAssistantTokenAt = null;
      mutationCountDuringStreaming = 0;
    }
  }

  function updateSeenTurnCache(turns) {
    let changed = false;
    for (const turn of turns) {
      const existing = seenTurns.get(turn.turnId);
      if (!existing || existing.text !== turn.text) {
        seenTurns.set(turn.turnId, {
          turnId: turn.turnId,
          role: turn.role,
          text: turn.text,
          tokenCount: turn.tokenCount,
          lastSeenAt: Date.now()
        });
        changed = true;
      } else {
        existing.lastSeenAt = Date.now();
      }
    }
    if (changed) scheduleCacheSave();
  }

  function maybeResetForChatBoundary(turns) {
    const newChatKey = getChatKey();
    const newTitle = getVisibleChatTitle();

    if (currentChatKey == null) {
      switchToChat(newChatKey, "init");
      lastDetectedChatTitle = newTitle;
      return;
    }

    if (newChatKey !== currentChatKey) {
      lastDetectedChatTitle = newTitle;
      switchToChat(newChatKey, "url-changed");
      return;
    }

    if (cacheLoadedForChatKey !== newChatKey) {
      switchToChat(newChatKey, "cache-mismatch");
      return;
    }

    const mountedIds = new Set(turns.map((t) => t.turnId));

    let overlapCount = 0;
    for (const id of mountedIds) {
      if (seenTurns.has(id)) overlapCount++;
    }

    const overlapRatio = mountedIds.size > 0 ? overlapCount / mountedIds.size : 1;
    const userTurns = turns.filter((t) => t.role === "user");

    const looksFreshBySize = turns.length <= 2;
    const looksFreshByContent =
      userTurns.length <= 1 &&
      turns.length <= 3 &&
      overlapRatio < 0.2 &&
      seenTurns.size > 0;

    const titleChangedHard =
      newTitle &&
      lastDetectedChatTitle &&
      newTitle !== lastDetectedChatTitle &&
      overlapRatio < 0.3 &&
      turns.length <= 4;

    if (looksFreshBySize && looksFreshByContent) {
      lastDetectedChatTitle = newTitle;
      switchToChat(newChatKey, "fresh-chat-dom-detected");
      return;
    }

    if (titleChangedHard) {
      lastDetectedChatTitle = newTitle;
      switchToChat(newChatKey, "title-shift-detected");
      return;
    }

    if (newTitle) lastDetectedChatTitle = newTitle;
  }

  function findScrollableChatContainer() {
    const candidates = Array.from(document.querySelectorAll("main, section, div"));
    const scored = candidates
      .map((el) => {
        const style = window.getComputedStyle(el);
        const scrollableY = /(auto|scroll)/.test(style.overflowY);
        const height = el.clientHeight || 0;
        const scrollHeight = el.scrollHeight || 0;

        const score =
          (scrollableY ? 4 : 0) +
          (scrollHeight > height + 300 ? 4 : 0) +
          (height > 300 ? 1 : 0) +
          (el.contains(document.querySelector("textarea")) ? 0 : 1);

        return { el, score, height, scrollHeight };
      })
      .filter((x) => x.score >= 5)
      .sort((a, b) => b.score - a.score || b.scrollHeight - a.scrollHeight);

    return scored[0]?.el || document.scrollingElement || document.documentElement;
  }

  async function collectAtCurrentPosition() {
    if (scanCancelRequested) return;
    const turns = getTurns();
    maybeResetForChatBoundary(turns);
    updateSeenTurnCache(turns);
    scheduleUpdate();
  }

  async function cacheFullChat() {
    if (scanInProgress) return;

    scanInProgress = true;
    scanCancelRequested = false;
    scanStatusText = "Scanning…";
    scheduleUpdate();

    try {
      const scroller = findScrollableChatContainer();
      const originalTop = scroller.scrollTop;
      const viewport = Math.max(300, scroller.clientHeight || window.innerHeight || 600);
      const step = Math.max(220, Math.floor(viewport * 0.82));
      const settleMs = 420;

      await collectAtCurrentPosition();

      let noGrowthAtTop = 0;
      let previousSize = seenTurns.size;

      for (let i = 0; i < 120; i++) {
        if (scanCancelRequested) break;

        const before = scroller.scrollTop;
        const nextTop = Math.max(0, before - step);
        scroller.scrollTop = nextTop;
        await sleep(settleMs);
        await collectAtCurrentPosition();

        const reachedTop = scroller.scrollTop <= 2 || nextTop === before;
        const grew = seenTurns.size > previousSize;
        previousSize = seenTurns.size;

        if (reachedTop) {
          if (!grew) noGrowthAtTop++;
          else noGrowthAtTop = 0;
          if (noGrowthAtTop >= 3) break;
        }
      }

      if (!scanCancelRequested) {
        for (let i = 0; i < 3; i++) {
          if (scanCancelRequested) break;
          scroller.scrollTop = 0;
          await sleep(settleMs);
          await collectAtCurrentPosition();
        }
      }

      let noGrowthAtBottom = 0;
      previousSize = seenTurns.size;

      if (!scanCancelRequested) {
        for (let i = 0; i < 140; i++) {
          if (scanCancelRequested) break;

          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const before = scroller.scrollTop;
          const nextTop = Math.min(maxTop, before + step);
          scroller.scrollTop = nextTop;
          await sleep(settleMs);
          await collectAtCurrentPosition();

          const newMaxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const reachedBottom =
            Math.abs(scroller.scrollTop - newMaxTop) <= 2 || nextTop === before;

          const grew = seenTurns.size > previousSize;
          previousSize = seenTurns.size;

          if (reachedBottom) {
            if (!grew) noGrowthAtBottom++;
            else noGrowthAtBottom = 0;
            if (noGrowthAtBottom >= 4) break;
          }
        }
      }

      if (!scanCancelRequested) {
        for (let i = 0; i < 4; i++) {
          if (scanCancelRequested) break;
          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          scroller.scrollTop = maxTop;
          await sleep(settleMs);
          await collectAtCurrentPosition();
        }
      }

      scroller.scrollTop = originalTop;
      await sleep(300);
      await collectAtCurrentPosition();

      scanStatusText = scanCancelRequested ? "Stopped" : "Cached";
      scheduleUpdate();
      await update();
    } finally {
      scanInProgress = false;
      scanCancelRequested = false;
      setTimeout(() => {
        if (!scanInProgress) {
          scanStatusText = "Idle";
          scheduleUpdate();
        }
      }, 1500);
    }
  }

  function renderPlanButtons(activePlan) {
    return VALID_PLANS.map((plan) => {
      const active = activePlan === plan;
      return `
        <button data-ti-plan="${plan}" style="
          cursor:pointer;
          padding:6px 8px;
          border-radius:8px;
          border:1px solid ${active ? "rgba(0,200,255,0.8)" : "rgba(255,255,255,0.18)"};
          background:${active ? "rgba(0,200,255,0.18)" : "rgba(255,255,255,0.08)"};
          color:#fff;
          font-size:12px;
        ">${titleCasePlan(plan)}</button>
      `;
    }).join("");
  }

  function renderOverlay(snapshot) {
    const overlay = getOverlay();
    const pill = getOverlayPill();

    overlay.style.display = overlayHidden ? "none" : "block";
    pill.style.display = overlayHidden ? "block" : "none";

    if (overlayHidden) return;

    const filesList = snapshot.files.map((f) => {
      const sizeText = f.bytes ? `${Math.round(f.bytes / 1024)} KB` : "size unknown";
      const tokenText = f.estimatedTokens ? `${f.estimatedTokens.toLocaleString()} tok est` : "tok unknown";
      return `<div style="margin-top:4px;"><span style="opacity:.9">${esc(f.name)}</span><div style="opacity:.65">${esc(sizeText)} · ${esc(tokenText)}</div></div>`;
    }).join("");

    const loadLabel = ["none", "mild", "elevated", "critical"][snapshot.warnLoad] || "none";
    const posLabel = ["none", "mild", "elevated", "critical"][snapshot.warnPos] || "none";
    const ctxLabel = ["none", "mild", "elevated", "critical"][snapshot.warnCtx] || "none";

    const pctText = `${(snapshot.contextPct * 100).toFixed(2)}%`;
    const barWidth = clamp(snapshot.contextPct * 100, 0, 100);
    const cacheAgeText = snapshot.cacheUpdatedAt
      ? new Date(snapshot.cacheUpdatedAt).toLocaleString()
      : "Not yet cached";

    overlay.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:6px;">
        <div style="font-size:13px; font-weight:700;">Companion Cube HUD</div>
        <div style="display:flex; gap:6px;">
          <button data-ti-cache-full-chat style="
            cursor:pointer;
            padding:4px 8px;
            border-radius:8px;
            border:1px solid rgba(255,255,255,0.22);
            background:rgba(255,255,255,0.08);
            color:#fff;
            font-size:12px;
          ">${scanInProgress ? "Stop scan" : "Cache full chat"}</button>
          <button data-ti-hide style="
            cursor:pointer;
            padding:4px 8px;
            border-radius:8px;
            border:1px solid rgba(255,255,255,0.22);
            background:rgba(255,255,255,0.08);
            color:#fff;
            font-size:12px;
          ">Hide</button>
        </div>
      </div>

      <div><strong>Model:</strong> ${esc(snapshot.modelId)}</div>
      <div style="opacity:.7;"><strong>Plan:</strong> ${esc(titleCasePlan(snapshot.accountPlan))}</div>

      <div style="margin-top:8px;">
        <div style="opacity:.75; margin-bottom:6px;">Select your plan</div>
        <div style="display:flex; flex-wrap:wrap; gap:6px;">
          ${renderPlanButtons(snapshot.accountPlan)}
        </div>
      </div>

      <div style="opacity:.55; margin-top:6px;"><strong>Chat key:</strong> ${esc(snapshot.chatKey)}</div>
      <div style="opacity:.55;"><strong>Scan:</strong> ${esc(scanStatusText)}</div>
      <div style="opacity:.55;"><strong>Cache:</strong> ${esc(cacheAgeText)}</div>

      <hr style="opacity:.20; margin:8px 0;" />

      <div><strong>Status:</strong> ${esc(snapshot.status)}</div>
      <div style="opacity:.7;">Mounted turns: ${snapshot.turns} · Observed turns: ${snapshot.sessionSeenTurnCount}</div>

      <hr style="opacity:.20; margin:8px 0;" />

      <div><strong>Mounted tokens:</strong> ${snapshot.visibleTokensMounted.toLocaleString()}</div>
      <div style="opacity:.7;"><strong>Observed chat tokens:</strong> ${snapshot.sessionTokensSeen.toLocaleString()}</div>
      <div style="opacity:.7;">User: ${snapshot.sessionUserTokensSeen.toLocaleString()} · Assistant: ${snapshot.sessionAssistantTokensSeen.toLocaleString()}</div>
      <div style="opacity:.7;">Hidden est: ${snapshot.hiddenTokensEstimated.toLocaleString()}</div>
      <div style="opacity:.7;">Estimated pressure: ${snapshot.estimatedTotalTokens.toLocaleString()}</div>

      <div style="margin-top:6px;">
        <div style="opacity:.75;">Context: ${snapshot.estimatedTotalTokens.toLocaleString()} / ${snapshot.contextLimit.toLocaleString()} (${pctText})</div>
        <div style="height:8px; background:rgba(255,255,255,0.14); border-radius:999px; overflow:hidden; margin-top:4px;">
          <div style="height:100%; width:${barWidth}%; background:rgba(0,200,255,0.75);"></div>
        </div>
      </div>

      <hr style="opacity:.20; margin:8px 0;" />

      <div><strong>Current prompt:</strong> ${snapshot.currentUserPromptTokens.toLocaleString()} tok</div>
      <div><strong>Files:</strong> ${snapshot.fileCount} · ${snapshot.fileEstimatedTokensTotal.toLocaleString()} tok est</div>
      <div style="opacity:.7;">Largest file: ${snapshot.largestFileEstimatedTokens.toLocaleString()} tok est</div>

      <hr style="opacity:.20; margin:8px 0;" />

      <div><strong>Warnings</strong></div>
      <div style="opacity:.8;">Load: ${loadLabel}</div>
      <div style="opacity:.8;">Positional: ${posLabel}</div>
      <div style="opacity:.8;">Effective context: ${ctxLabel}</div>
      <div style="opacity:.8;">Dominant: ${esc(snapshot.warnDominant)} (${snapshot.warnSeverity})</div>
      <div style="opacity:.8;">Tired start: ${snapshot.tiredStart ? "yes" : "no"}</div>

      <hr style="opacity:.20; margin:8px 0;" />

      <div style="display:flex; align-items:center; justify-content:space-between; gap:10px;">
        <div><strong>User files:</strong> ${snapshot.fileCount}</div>
        <button data-ti-toggle-files style="
          cursor:pointer;
          padding:4px 8px;
          border-radius:8px;
          border:1px solid rgba(255,255,255,0.22);
          background:rgba(255,255,255,0.08);
          color:#fff;
          font-size:12px;
        ">${showFiles ? "Hide" : "Show"}</button>
      </div>

      ${
        showFiles
          ? `<div style="opacity:.8; margin-top:6px;">${filesList || "<div>No user-shared files detected.</div>"}</div>`
          : `<div style="opacity:.6; margin-top:6px;">Observed chat tokens load from cache automatically when available.</div>`
      }
    `;
  }

  async function sendTelemetry(snapshot) {
    const now = Date.now();
    const telemetryHash = hashString(JSON.stringify([
      snapshot.chatKey,
      snapshot.status,
      snapshot.visibleTokensMounted,
      snapshot.sessionTokensSeen,
      snapshot.estimatedTotalTokens,
      snapshot.currentUserPromptTokens,
      snapshot.fileEstimatedTokensTotal,
      snapshot.warnLoad,
      snapshot.warnPos,
      snapshot.warnCtx,
      snapshot.warnDominant,
      snapshot.warnSeverity,
      snapshot.tiredStart,
      snapshot.turns,
      snapshot.sessionSeenTurnCount,
      snapshot.accountPlan
    ]));

    if (telemetryHash === lastSnapshotHash && now - lastTelemetrySentAt < TELEMETRY_MIN_INTERVAL_MS) {
      return;
    }

    lastSnapshotHash = telemetryHash;
    lastTelemetrySentAt = now;

    const payload = {
      snapshot: {
        chatKey: snapshot.chatKey,
        status: snapshot.status,
        modelId: snapshot.modelId,
        accountPlan: snapshot.accountPlan,

        visibleTokensMounted: snapshot.visibleTokensMounted,
        visibleTokens: snapshot.visibleTokensMounted,

        sessionTokensSeen: snapshot.sessionTokensSeen,
        sessionUserTokensSeen: snapshot.sessionUserTokensSeen,
        sessionAssistantTokensSeen: snapshot.sessionAssistantTokensSeen,

        hiddenTokensEstimated: snapshot.hiddenTokensEstimated,
        estimatedTotalTokens: snapshot.estimatedTotalTokens,
        contextPct: snapshot.contextPct,
        contextLimit: snapshot.contextLimit,

        turns: snapshot.turns,
        sessionSeenTurnCount: snapshot.sessionSeenTurnCount,
        userTurnCount: snapshot.userTurnCount,
        assistantTurnCount: snapshot.assistantTurnCount,

        currentUserPromptTokens: snapshot.currentUserPromptTokens,
        fileEstimatedTokensTotal: snapshot.fileEstimatedTokensTotal,
        largestFileEstimatedTokens: snapshot.largestFileEstimatedTokens,
        fileCount: snapshot.fileCount,

        activeResponseMs: snapshot.activeResponseMs,
        submitToFirstTokenMs: snapshot.submitToFirstTokenMs,
        tokensPerSec: snapshot.tokensPerSec,
        mutationCountDuringStreaming,

        earlierContextCueCount: snapshot.earlierContextCueCount,
        refersToEarlierContext: snapshot.refersToEarlierContext,
        olderContextDistanceScore: snapshot.olderContextDistanceScore,

        tiredStart: snapshot.tiredStart ? 1 : 0,
        warnLoad: snapshot.warnLoad,
        warnPos: snapshot.warnPos,
        warnCtx: snapshot.warnCtx,
        warnDominant: snapshot.warnDominant,
        warnDominantCode: warningCodeFromName(snapshot.warnDominant),
        warnSeverity: snapshot.warnSeverity,

        submitSeq,
        updatedAt: Date.now()
      },
      device: {
        s: snapshot.status,
        model: snapshot.modelId,
        tok: snapshot.sessionTokensSeen,
        est: snapshot.estimatedTotalTokens,
        pct: Number(snapshot.contextPct.toFixed(3)),

        turns: snapshot.sessionSeenTurnCount,
        pt: snapshot.currentUserPromptTokens,
        ft: snapshot.fileEstimatedTokensTotal,
        files: snapshot.fileCount,

        rt: snapshot.activeResponseMs,
        ttft: snapshot.submitToFirstTokenMs,
        tps: snapshot.tokensPerSec,

        ts0: snapshot.tiredStart ? 1 : 0,
        wl: snapshot.warnLoad,
        wp: snapshot.warnPos,
        wc: snapshot.warnCtx,
        wd: warningCodeFromName(snapshot.warnDominant),
        ws: snapshot.warnSeverity,

        seq: submitSeq,
        ts: Date.now()
      }
    };

    try {
      chrome.runtime.sendMessage({ type: "chat-status", payload });
    } catch (err) {
      console.warn("Telemetry send failed:", err);
    }
  }

  function computeSnapshot() {
    const turns = getTurns();

    maybeResetForChatBoundary(turns);
    updateSeenTurnCache(turns);

    const userTurnsMounted = turns.filter((t) => t.role === "user");
    const assistantTurnsMounted = turns.filter((t) => t.role === "assistant");

    const mountedUserTokens = userTurnsMounted.reduce((sum, t) => sum + t.tokenCount, 0);
    const mountedAssistantTokens = assistantTurnsMounted.reduce((sum, t) => sum + t.tokenCount, 0);
    const visibleTokensMounted = mountedUserTokens + mountedAssistantTokens;

    const seenTurnArray = Array.from(seenTurns.values());
    const sessionUserTokensSeen = seenTurnArray.filter((t) => t.role === "user").reduce((sum, t) => sum + t.tokenCount, 0);
    const sessionAssistantTokensSeen = seenTurnArray.filter((t) => t.role === "assistant").reduce((sum, t) => sum + t.tokenCount, 0);
    const sessionTokensSeen = sessionUserTokensSeen + sessionAssistantTokensSeen;

    const model = detectModel();
    const effectivePlan = settings.manualPlan;
    const contextLimit = getContextLimit(effectivePlan, model);

    const currentDraftText = getLatestUserTextareaText();
    const currentUserPromptTokens = approxTokens(currentDraftText);

    const files = collectUserFiles(turns);
    const fileEstimatedTokensTotal = files.reduce((sum, f) => sum + (f.estimatedTokens || 0), 0);
    const largestFileEstimatedTokens = files.reduce((max, f) => Math.max(max, f.estimatedTokens || 0), 0);
    const fileCount = files.length;

    const hiddenTokensEstimated = EXTRA_OVERHEAD_ESTIMATE;
    const estimatedTotalTokens = sessionTokensSeen + hiddenTokensEstimated;
    const contextPct = contextLimit > 0 ? estimatedTotalTokens / contextLimit : 0;

    const latestAssistantTextNow = assistantTurnsMounted.length
      ? assistantTurnsMounted[assistantTurnsMounted.length - 1].text
      : "";

    const latestAssistantTokensNow = assistantTurnsMounted.length
      ? assistantTurnsMounted[assistantTurnsMounted.length - 1].tokenCount
      : 0;

    const status = inferStatus(turns, currentDraftText, latestAssistantTextNow);

    if (status === "writing" || status === "thinking") mutationCountDuringStreaming++;

    maybeRecordLifecycle(status, latestAssistantTokensNow);

    let submitToFirstTokenMs = null;
    let activeResponseMs = null;
    let tokensPerSec = null;

    if (submitAt != null) activeResponseMs = Date.now() - submitAt;
    if (submitAt != null && firstAssistantTokenAt != null) submitToFirstTokenMs = firstAssistantTokenAt - submitAt;

    if (streamStartAt != null && latestAssistantTokensNow > 0) {
      const elapsedSec = (Date.now() - streamStartAt) / 1000;
      if (elapsedSec > 0.1) tokensPerSec = Number((latestAssistantTokensNow / elapsedSec).toFixed(2));
    }

    const queryLoadBand = bandFor(currentUserPromptTokens, QUERY_BANDS);
    const fileLoadBand = bandFor(fileEstimatedTokensTotal, FILE_BANDS);
    const contextLoadBand = contextBandForPct(contextPct);

    const loadScore =
      queryLoadBand * 0.45 +
      fileLoadBand * 0.30 +
      contextLoadBand * 0.25;

    let warnLoad = 0;
    if (loadScore >= 2.4) warnLoad = 3;
    else if (loadScore >= 1.4) warnLoad = 2;
    else if (loadScore >= 0.7) warnLoad = 1;

    const sessionMedianTtft = median(sessionTtftSamples);
    if (
      sessionMedianTtft != null &&
      submitToFirstTokenMs != null &&
      submitToFirstTokenMs > sessionMedianTtft * 1.75 &&
      warnLoad > 0
    ) {
      warnLoad = Math.min(3, warnLoad + 1);
    }

    const latestUserTurnText = userTurnsMounted.length
      ? userTurnsMounted[userTurnsMounted.length - 1].text
      : currentDraftText;

    const earlierContextCueCount = countEarlierContextCues(latestUserTurnText);
    const refersToEarlierContext = earlierContextCueCount > 0;

    let olderContextDistanceScore = 0;
    if (seenTurnArray.length >= 12) olderContextDistanceScore += 1;
    if (seenTurnArray.length >= 24) olderContextDistanceScore += 1;
    if (contextPct >= 0.25) olderContextDistanceScore += 1;
    if (contextPct >= 0.60) olderContextDistanceScore += 1;
    if (fileEstimatedTokensTotal >= FILE_BANDS.elevated) olderContextDistanceScore += 1;

    const longnessGate =
      currentUserPromptTokens >= QUERY_BANDS.mild ||
      fileEstimatedTokensTotal >= FILE_BANDS.mild ||
      contextPct >= 0.25 ||
      seenTurnArray.length >= 12;

    let warnPos = 0;
    if (refersToEarlierContext && longnessGate) {
      let score = 0;
      score += Math.min(2, earlierContextCueCount);
      score += olderContextDistanceScore;
      score += warnLoad >= 2 ? 1 : 0;

      if (score >= 5) warnPos = 3;
      else if (score >= 3) warnPos = 2;
      else warnPos = 1;
    } else {
      const extremeLongInput =
        currentUserPromptTokens >= QUERY_BANDS.elevated ||
        fileEstimatedTokensTotal >= FILE_BANDS.elevated;

      if (extremeLongInput) {
        if (
          currentUserPromptTokens >= QUERY_BANDS.critical ||
          fileEstimatedTokensTotal >= FILE_BANDS.critical
        ) {
          warnPos = 3;
        } else {
          warnPos = 2;
        }
      }
    }

    let warnCtx = 0;
    if (contextPct >= 0.60) warnCtx = 3;
    else if (contextPct >= 0.25) warnCtx = 2;
    else if (contextPct >= 0.10) warnCtx = 1;

    const seenUserTurnCount = seenTurnArray.filter((t) => t.role === "user").length;
    const tiredStart =
      seenUserTurnCount === 1 &&
      (
        currentUserPromptTokens >= QUERY_BANDS.elevated ||
        fileEstimatedTokensTotal >= FILE_BANDS.elevated
      );

    const { dominantWarning, dominantSeverity } = resolveDominantWarning(
      warnLoad,
      warnPos,
      warnCtx
    );

    lastAssistantText = latestAssistantTextNow;

    return {
      chatKey: currentChatKey || getChatKey(),
      status,
      modelId: model,
      accountPlan: effectivePlan,
      cacheUpdatedAt: chatCaches[currentChatKey || getChatKey()]?.updatedAt || null,

      visibleTokensMounted,
      sessionTokensSeen,
      sessionUserTokensSeen,
      sessionAssistantTokensSeen,
      hiddenTokensEstimated,
      estimatedTotalTokens,
      contextPct,
      contextLimit,

      turns: turns.length,
      sessionSeenTurnCount: seenTurnArray.length,
      userTurnCount: userTurnsMounted.length,
      assistantTurnCount: assistantTurnsMounted.length,

      currentUserPromptTokens,
      fileEstimatedTokensTotal,
      largestFileEstimatedTokens,
      fileCount,
      files,

      activeResponseMs,
      submitToFirstTokenMs,
      tokensPerSec,

      earlierContextCueCount,
      refersToEarlierContext,
      olderContextDistanceScore,

      tiredStart,
      warnLoad,
      warnPos,
      warnCtx,
      warnDominant: dominantWarning,
      warnSeverity: dominantSeverity
    };
  }

  async function update() {
    if (!settingsLoaded) return;
    const snapshot = computeSnapshot();
    renderOverlay(snapshot);
    await sendTelemetry(snapshot);
  }

  function scheduleUpdate() {
    if (updateTimer) return;
    updateTimer = setTimeout(async () => {
      updateTimer = null;
      try {
        await update();
      } catch (err) {
        console.error("HUD update failed:", err);
      }
    }, UPDATE_DEBOUNCE_MS);
  }

  async function bootstrap() {
    await loadSettings();

    currentChatKey = getChatKey();
    lastDetectedChatTitle = getVisibleChatTitle();
    switchToChat(currentChatKey, "bootstrap");

    getOverlay();
    getOverlayPill();
    setOverlayHidden(false);

    scheduleUpdate();

    const observer = new MutationObserver(() => {
      scheduleUpdate();
    });

    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });

    let lastHref = location.href;
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        scheduleUpdate();
      } else {
        scheduleUpdate();
      }
    }, 1500);
  }

  bootstrap();
})();