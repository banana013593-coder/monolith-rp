import { requestCompletion, replacePlaceholders } from "./api.js";

export const MAX_CONTEXT_MESSAGES = 5;
export const MAX_CACHE_ENTRIES = 50;

export const VISION_SYSTEM_PROMPT = `You are a minimalist spatial cartographer. Your only job is to read the short excerpt of a roleplay scene and map the exact spatial layout at the end of the marked target moment (the latest bot message).

Return ONLY valid JSON — no markdown code fences, no commentary, no text before or after the JSON object.

Use this exact JSON schema:
{
  "location": "Short location name (e.g., Back Alley Behind Clinic)",
  "perspective": "Top-Down Map" | "Front/Stage View",
  "scale": "Rough human-scale size (e.g., 1 car wide, ~10m long)",
  "grid": [
    ["#", "#", "#", "#", "=", "=", "=", "#", "#", "#", "#"],
    ["#", ".", ".", ".", ".", ".", ".", ".", ".", ".", "#"],
    ["#", ".", ".", ".", ".", "A", "↓", ".", ".", ".", "#"],
    ["#", ".", ".", ".", ".", ".", ".", ".", ".", ".", "#"],
    ["#", "1", ".", ".", ".", "U", "↑", ".", ".", ".", "#"],
    ["#", ".", ".", ".", ".", ".", ".", ".", ".", ".", "#"],
    ["#", "#", "#", "#", "#", "#", "#", "#", "#", "#", "#"]
  ],
  "legend": [
    { "symbol": "U", "label": "You (standing near dumpster, facing North)" },
    { "symbol": "A", "label": "NPC Name (blocking the alley opening, facing you)" },
    { "symbol": "1", "label": "Metal dumpster against left wall" },
    { "symbol": "=", "label": "Open alley entrance to main street" }
  ],
  "clarifications": [
    "Plain-English translation of any vague spatial/anatomical terms used in the latest message (e.g., 'mouth of the alley' = the narrow street-side opening at the top)."
  ]
}

STRICT RULES:
- Grid dimensions: keep it compact and readable — between 9 to 15 columns wide and 7 to 11 rows tall. Every row MUST have the exact same number of cells.
- Each cell MUST contain only one single character from this strict palette:
  - "#" = solid wall / barrier / closed boundary
  - "." = open walkable floor / empty space
  - "=" or "/" = doorway, archway, opening, exit, or stairs
  - "↑", "↓", "←", "→" = facing direction, movement path, or sightline arrows
  - "U" = User / protagonist
  - "A", "B", "C" = Other characters / entities
  - "1", "2", "3" = Key objects, cover, furniture, or landmarks
  - " " (space) = outside area / void
- Choose "Top-Down Map" for room/street layouts and positioning, or "Front/Stage View" when vertical height, posture, elevation, or face-to-face alignment matters more.
- Every character currently in the scene (U and A/B/C) and every symbol listed in "legend" MUST actually be placed inside "grid" — never omit a character or object from "grid" that appears in "legend".
- Keep spatial orientation consistent across "grid", arrows, "legend", and "clarifications" (row 0 is top/North; bottom row is South).
- Never invent extra rooms or clutter. Only map what matters to understand the latest bot message.
- Keep "legend" and "clarifications" short, literal, and jargon-free. Use [] for "clarifications" if no vague terms need translating.`;

const MAX_GRID_ROWS = 20;
const MAX_GRID_COLS = 24;

const ASCII_ARROW_MAP = {
  "^": "↑",
  "<": "←",
  ">": "→",
};

const visionState = {
  ctx: null,
  cache: new Map(), // cacheKey -> { data, model, generatedAt }
  abortController: null,
  requestSeq: 0,
  lastTargetInfo: null, // { bot, chat, persona, contextInfo, cacheKey }
  isOpen: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fnv1aHex(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function normalizeSymbolChar(raw) {
  if (raw === null || raw === undefined) return " ";
  const str = String(raw);
  if (str.length === 0) return " ";
  const trimmed = str.trim();
  if (trimmed.length === 0) return " ";
  const ch = Array.from(trimmed)[0];
  return ASCII_ARROW_MAP[ch] || ch;
}

// --- PURE EXPORTED HELPERS ---

export function stripHiddenTags(text) {
  if (!text) return "";
  return String(text)
    .replace(/\r\n/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, "")
    .replace(/<(ooc|system|meta|hidden|status|stats)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s+[^>]*)?>/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function selectContextMessages(chat, bot, persona) {
  if (!chat || !Array.isArray(chat.messages) || chat.messages.length === 0) {
    return null;
  }

  const charName = bot?.name || "Character";
  const userName = persona?.name || "User";

  const nonEmpty = [];
  for (let index = 0; index < chat.messages.length; index++) {
    const msg = chat.messages[index];
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    const activeSwipe = Number.isInteger(msg.activeSwipe) ? msg.activeSwipe : 0;
    const rawText = Array.isArray(msg.swipes) ? msg.swipes[activeSwipe] ?? "" : "";
    const resolved = replacePlaceholders(rawText, charName, userName);
    const cleaned = stripHiddenTags(resolved);
    if (!cleaned) continue;
    nonEmpty.push({
      index,
      id: msg.id ?? `idx_${index}`,
      role: msg.role,
      activeSwipe,
      text: cleaned,
    });
  }

  let targetPos = -1;
  for (let i = nonEmpty.length - 1; i >= 0; i--) {
    if (nonEmpty[i].role === "assistant") {
      targetPos = i;
      break;
    }
  }
  if (targetPos === -1) return null;

  const target = nonEmpty[targetPos];
  const contextMessages =
    nonEmpty.length - 1 - targetPos < MAX_CONTEXT_MESSAGES
      ? nonEmpty.slice(-MAX_CONTEXT_MESSAGES)
      : nonEmpty.slice(Math.max(0, targetPos - (MAX_CONTEXT_MESSAGES - 1)), targetPos + 1);

  return { target, contextMessages, userName, charName };
}

export function resolveVisionModel({ settings, bot, chat }) {
  return (
    settings?.summaryModel?.trim() ||
    chat?.settings?.modelSlug?.trim() ||
    bot?.modelSlug?.trim() ||
    settings?.chatModel?.trim() ||
    ""
  );
}

export function resolveVisionAllowFallbacks({ settings, chat, resolveAllowFallbacks }) {
  if (settings?.summaryModel?.trim()) {
    return settings.allowFallbacks !== false;
  }
  return resolveAllowFallbacks
    ? resolveAllowFallbacks(chat)
    : settings?.allowFallbacks !== false;
}

export function buildVisionCacheKey(chat, contextInfo, model = "") {
  const { target, contextMessages, userName, charName } = contextInfo;
  const fingerprint = JSON.stringify({
    model: String(model || "").trim(),
    userName,
    charName,
    messages: contextMessages.map((m) => [m.id, m.role, m.activeSwipe, m.text]),
  });
  const hash = fnv1aHex(fingerprint);
  return `${chat.id}::${target.index}::${target.id}::s${target.activeSwipe}::${hash}`;
}

export function buildVisionMessages({ bot, chat, persona }) {
  const contextInfo = selectContextMessages(chat, bot, persona);
  if (!contextInfo) {
    throw new Error("No assistant message available to visualize yet.");
  }

  const { target, contextMessages, userName, charName } = contextInfo;
  const lines = [
    `Protagonist (U): ${userName}`,
    `Active Chat Bot: ${charName}`,
    ``,
    `Recent chat transcript (chronological, up to ${MAX_CONTEXT_MESSAGES} messages for spatial continuity):`,
  ];

  contextMessages.forEach((msg, i) => {
    const speaker = msg.role === "assistant" ? charName : userName;
    const isTarget = msg.index === target.index && msg.id === target.id;
    lines.push("");
    if (isTarget) {
      lines.push(`>>> [TARGET MOMENT TO VISUALIZE — LATEST BOT MESSAGE] <<<`);
      lines.push(`Message ${i + 1} (${speaker} — ASSISTANT):`);
      lines.push(msg.text);
      lines.push(`>>> [END OF TARGET MOMENT] <<<`);
    } else {
      lines.push(`Message ${i + 1} (${speaker} — ${msg.role.toUpperCase()}):`);
      lines.push(msg.text);
    }
  });

  lines.push("");
  lines.push(
    `Map the spatial layout at the exact end of the marked target moment. Return ONLY valid JSON matching the schema.`
  );

  return [
    { role: "system", content: VISION_SYSTEM_PROMPT },
    { role: "user", content: lines.join("\n") },
  ];
}

function tryParseJsonObject(candidate) {
  const trimmed = String(candidate || "").trim();
  if (!trimmed) return null;

  const attempts = [trimmed, trimmed.replace(/,(\s*[}\]])/g, "$1")];
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (_) {
      // Try next repair / candidate
    }
  }
  return null;
}

function scanBalancedJsonObjects(text) {
  const candidates = [];
  let inString = false;
  let escapeNext = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === "\\") {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          candidates.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  return candidates;
}

export function extractAndParseVisionJson(rawText) {
  const cleaned = String(rawText ?? "")
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .trim();

  if (!cleaned) {
    throw new Error("Model returned an empty response.");
  }

  // 1. Direct parse
  const direct = tryParseJsonObject(cleaned);
  if (direct) return direct;

  // 2. Markdown code fences
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRegex.exec(cleaned)) !== null) {
    const fenced = tryParseJsonObject(match[1]);
    if (fenced) return fenced;
  }

  // 3. Balanced top-level object scan
  const objects = scanBalancedJsonObjects(cleaned);
  for (const objStr of objects) {
    const parsed = tryParseJsonObject(objStr);
    if (parsed) return parsed;
  }

  // 4. First '{' to last '}' fallback
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParseJsonObject(cleaned.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  throw new Error("Could not extract valid JSON object from model response.");
}

export function normalizeVisionGrid(rawGrid) {
  let rawRows = [];

  if (typeof rawGrid === "string") {
    rawRows = rawGrid.replace(/\r\n/g, "\n").split("\n");
  } else if (Array.isArray(rawGrid)) {
    rawRows = rawGrid;
  } else {
    throw new Error("Model returned an empty or invalid spatial grid.");
  }

  const parsedRows = [];
  for (const rawRow of rawRows) {
    let cells = [];
    if (typeof rawRow === "string") {
      if (rawRow.length === 0) continue;
      cells = Array.from(rawRow).map(normalizeSymbolChar);
    } else if (Array.isArray(rawRow)) {
      if (
        rawRow.length === 1 &&
        typeof rawRow[0] === "string" &&
        Array.from(rawRow[0]).length > 1
      ) {
        cells = Array.from(rawRow[0]).map(normalizeSymbolChar);
      } else {
        cells = rawRow.map(normalizeSymbolChar);
      }
    } else {
      continue;
    }

    if (cells.length === 0) continue;
    parsedRows.push(cells);
    if (parsedRows.length >= MAX_GRID_ROWS) break;
  }

  if (parsedRows.length < 2) {
    throw new Error("Model returned an empty or invalid spatial grid.");
  }

  const maxLen = Math.max(...parsedRows.map((r) => r.length));
  const cols = Math.min(MAX_GRID_COLS, maxLen);
  if (cols < 2) {
    throw new Error("Model returned an empty or invalid spatial grid.");
  }

  const grid = parsedRows.map((row) => {
    if (row.length >= cols) return row.slice(0, cols);
    return [...row, ...Array(cols - row.length).fill(" ")];
  });

  return { grid, rows: grid.length, cols };
}

export function normalizeVisionData(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Parsed vision data is not a JSON object.");
  }

  const location =
    typeof parsed.location === "string" && parsed.location.trim()
      ? parsed.location.trim()
      : "Current Scene";

  const rawPerspective =
    typeof parsed.perspective === "string" ? parsed.perspective.trim() : "";
  const lowerPerspective = rawPerspective.toLowerCase();
  const perspective =
    lowerPerspective.includes("front") || lowerPerspective.includes("stage")
      ? "Front/Stage View"
      : rawPerspective || "Top-Down Map";

  const scale = typeof parsed.scale === "string" ? parsed.scale.trim() : "";
  const { grid, rows, cols } = normalizeVisionGrid(parsed.grid);

  const legend = Array.isArray(parsed.legend)
    ? parsed.legend
        .filter((item) => item && typeof item === "object")
        .map((item) => {
          const symbol = normalizeSymbolChar(item.symbol);
          const label = typeof item.label === "string" ? item.label.trim() : "";
          return { symbol, label };
        })
        .filter((item) => item.label.length > 0)
    : [];

  let clarifications = [];
  if (Array.isArray(parsed.clarifications)) {
    clarifications = parsed.clarifications
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter(Boolean);
  } else if (typeof parsed.clarifications === "string" && parsed.clarifications.trim()) {
    clarifications = [parsed.clarifications.trim()];
  }

  return { location, perspective, scale, grid, rows, cols, legend, clarifications };
}

export function classifyVisionCell(ch) {
  if (ch === "#") return { kind: "wall", display: "#" };
  if (ch === ".") return { kind: "floor", display: "·" };
  if (ch === " ") return { kind: "void", display: "" };
  if (ch === "U") return { kind: "user", display: "U" };
  if (ch === "=" || ch === "/") return { kind: "exit", display: ch };
  if (ch === "↑" || ch === "↓" || ch === "←" || ch === "→") {
    return { kind: "arrow", display: ch };
  }
  if (/^[A-Z]$/.test(ch)) return { kind: "npc", display: ch };
  if (/^[0-9]$/.test(ch)) return { kind: "object", display: ch };
  return { kind: "other", display: ch };
}

// --- CACHE HELPERS (In-Memory LRU) ---

function getCachedEntry(key) {
  if (!visionState.cache.has(key)) return null;
  const entry = visionState.cache.get(key);
  // Refresh insertion order for LRU
  visionState.cache.delete(key);
  visionState.cache.set(key, entry);
  return entry;
}

function setCachedEntry(key, entry) {
  if (visionState.cache.has(key)) {
    visionState.cache.delete(key);
  }
  visionState.cache.set(key, entry);
  while (visionState.cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = visionState.cache.keys().next().value;
    visionState.cache.delete(oldestKey);
  }
}

// --- UI RENDERING ---

function renderLoadingState(model) {
  const body = $("vision-modal-body");
  if (!body) return;
  const modelLine = model
    ? `<small class="hint">${escapeHtml(model)}</small>`
    : "";
  body.scrollTop = 0;
  body.innerHTML = `
    <div class="vision-loading">
      <div class="vision-spinner" aria-hidden="true"></div>
      <div class="vision-loading-title">Mapping current scene...</div>
      ${modelLine}
    </div>
  `;
}

function renderErrorState(message, rawResponse = "") {
  const body = $("vision-modal-body");
  if (!body) return;

  const hasRaw = typeof rawResponse === "string" && rawResponse.length > 0;
  body.scrollTop = 0;
  body.innerHTML = `
    <div class="vision-error-box">
      <div class="vision-error-title">Could not generate scene map</div>
      <div class="vision-error-msg">${escapeHtml(message)}</div>
      <div class="vision-error-actions">
        <button type="button" class="btn btn-primary btn-sm js-vision-retry">Retry</button>
        ${
          hasRaw
            ? `<button type="button" class="btn btn-secondary btn-sm js-vision-toggle-raw">Show Raw Response</button>`
            : ""
        }
      </div>
      ${hasRaw ? `<pre id="vision-raw-output" class="vision-raw-output hidden"></pre>` : ""}
    </div>
  `;

  const retryBtn = body.querySelector(".js-vision-retry");
  if (retryBtn) {
    retryBtn.onclick = () => {
      if (visionState.lastTargetInfo) {
        generateVision({ ...visionState.lastTargetInfo, force: true });
      }
    };
  }

  if (hasRaw) {
    const rawPre = $("vision-raw-output");
    if (rawPre) rawPre.textContent = rawResponse;

    const toggleBtn = body.querySelector(".js-vision-toggle-raw");
    if (toggleBtn && rawPre) {
      toggleBtn.onclick = () => {
        const showing = rawPre.classList.toggle("hidden") === false;
        toggleBtn.textContent = showing ? "Hide Raw Response" : "Show Raw Response";
      };
    }
  }
}

function renderVisionResult(data) {
  const body = $("vision-modal-body");
  if (!body) return;

  // Build lookup from raw symbol (and display char) -> legend label for tile hover tooltips
  const tooltipMap = new Map();
  for (const item of data.legend) {
    if (!tooltipMap.has(item.symbol)) {
      tooltipMap.set(item.symbol, item.label);
    }
    const { display } = classifyVisionCell(item.symbol);
    if (display && !tooltipMap.has(display)) {
      tooltipMap.set(display, item.label);
    }
  }

  const cellsHtml = [];
  for (let r = 0; r < data.rows; r++) {
    for (let c = 0; c < data.cols; c++) {
      const ch = data.grid[r][c];
      const { kind, display } = classifyVisionCell(ch);
      const label = tooltipMap.get(ch) || tooltipMap.get(display) || "";
      const titleAttr = label ? ` title="${escapeHtml(`${ch}: ${label}`)}"` : "";
      cellsHtml.push(
        `<div class="vision-cell vision-cell--${kind}"${titleAttr}>${escapeHtml(display)}</div>`
      );
    }
  }

  const scalePill = data.scale
    ? `<span class="vision-meta-pill">${escapeHtml(data.scale)}</span>`
    : "";
  const dimPill = `<span class="vision-meta-pill">${data.cols}×${data.rows}</span>`;

  const legendSection =
    data.legend.length > 0
      ? `
        <div class="vision-section">
          <div class="vision-section-title">Legend</div>
          <div class="vision-legend-grid">
            ${data.legend
              .map((item) => {
                const { kind, display } = classifyVisionCell(item.symbol);
                return `
                  <div class="vision-legend-item">
                    <div class="vision-legend-badge vision-cell--${kind}">${escapeHtml(display)}</div>
                    <div class="vision-legend-label">${escapeHtml(item.label)}</div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>
      `
      : "";

  const notesSection =
    data.clarifications.length > 0
      ? `
        <div class="vision-section">
          <div class="vision-section-title">Quick Spatial Notes</div>
          <div class="vision-notes-list">
            ${data.clarifications
              .map((note) => `<div class="vision-note-item">${escapeHtml(note)}</div>`)
              .join("")}
          </div>
        </div>
      `
      : "";

  body.scrollTop = 0;
  body.innerHTML = `
    <div class="vision-scene-header">
      <div class="vision-location">${escapeHtml(data.location)}</div>
      <div class="vision-meta-row">
        <span class="vision-meta-pill vision-meta-pill--perspective">${escapeHtml(data.perspective)}</span>
        ${scalePill}
        ${dimPill}
      </div>
    </div>
    <div class="vision-grid-frame">
      <div class="vision-grid" style="--cols:${data.cols}" role="img" aria-label="${escapeHtml(
        `${data.location} (${data.perspective})`
      )}">${cellsHtml.join("")}</div>
    </div>
    ${legendSection}
    ${notesSection}
  `;
}

// --- CONTROLLER ---

function cancelActiveRequest() {
  visionState.requestSeq++;
  if (visionState.abortController) {
    visionState.abortController.abort();
    visionState.abortController = null;
  }
}

function closeVisionModal() {
  visionState.isOpen = false;
  cancelActiveRequest();
  const modal = $("modal-vision");
  if (modal) modal.classList.add("hidden");
  const regenBtn = $("btn-vision-regenerate");
  if (regenBtn) regenBtn.disabled = false;
}

async function generateVision({ bot, chat, persona, contextInfo, cacheKey, force = false }) {
  const ctx = visionState.ctx;
  if (!ctx) return;

  if (!force) {
    const cached = getCachedEntry(cacheKey);
    if (cached) {
      $("vision-modal-sub").textContent = cached.model
        ? `Cached snapshot · ${cached.model}`
        : "Cached snapshot";
      renderVisionResult(cached.data);
      return;
    }
  }

  cancelActiveRequest();
  const seq = visionState.requestSeq;
  const controller = new AbortController();
  visionState.abortController = controller;

  const settings = ctx.getSettings?.() || {};
  const apiKey = settings.apiKey || "";
  const model = resolveVisionModel({ settings, bot, chat });
  const allowFallbacks = resolveVisionAllowFallbacks({
    settings,
    chat,
    resolveAllowFallbacks: ctx.resolveAllowFallbacks,
  });

  const regenBtn = $("btn-vision-regenerate");
  if (regenBtn) regenBtn.disabled = true;
  $("vision-modal-sub").textContent = model
    ? `Generating snapshot · ${model}`
    : "Generating snapshot...";
  renderLoadingState(model);

  let rawResponse = "";
  try {
    const messages = buildVisionMessages({ bot, chat, persona });
    rawResponse = await requestCompletion({
      apiKey,
      model,
      messages,
      temperature: 0.2,
      maxTokens: 1600,
      allowFallbacks,
      signal: controller.signal,
    });

    if (seq !== visionState.requestSeq) return;

    const parsed = extractAndParseVisionJson(rawResponse);
    const data = normalizeVisionData(parsed);

    setCachedEntry(cacheKey, {
      data,
      model,
      generatedAt: Date.now(),
    });

    $("vision-modal-sub").textContent = model
      ? `Spatial snapshot · ${model}`
      : "Spatial snapshot";
    renderVisionResult(data);
  } catch (err) {
    if (seq !== visionState.requestSeq || err?.name === "AbortError") return;
    $("vision-modal-sub").textContent = "Generation failed";
    renderErrorState(err?.message || "Failed to visualize the scene.", rawResponse);
  } finally {
    if (seq === visionState.requestSeq) {
      visionState.abortController = null;
      if (regenBtn) regenBtn.disabled = false;
    }
  }
}

export function updateVisionButtonState() {
  const btn = $("btn-open-vision");
  const ctx = visionState.ctx;
  if (!btn || !ctx) return;

  const bot = ctx.getActiveBot();
  const chat = ctx.getActiveChat();
  const persona = ctx.getActivePersona();
  const generating = Boolean(ctx.isGenerating?.());

  if (generating) {
    btn.disabled = true;
    btn.title = "Vision — Waiting for response to finish";
    return;
  }

  const hasTarget = Boolean(bot && chat && selectContextMessages(chat, bot, persona));
  btn.disabled = !hasTarget;
  btn.title = hasTarget
    ? "Vision — Visualize current scene"
    : "Vision — Available after the bot sends a message";
}

export function openVisionModal() {
  const ctx = visionState.ctx;
  if (!ctx) return;

  const bot = ctx.getActiveBot();
  const chat = ctx.getActiveChat();
  const persona = ctx.getActivePersona();

  if (!bot || !chat) {
    ctx.showToast?.("Select a bot and chat first");
    return;
  }
  if (ctx.isGenerating?.()) {
    ctx.showToast?.("Wait for the current response to finish");
    return;
  }

  const contextInfo = selectContextMessages(chat, bot, persona);
  if (!contextInfo) {
    ctx.showToast?.("No bot message to visualize yet");
    return;
  }

  const settings = ctx.getSettings?.() || {};
  const model = resolveVisionModel({ settings, bot, chat });
  const cacheKey = buildVisionCacheKey(chat, contextInfo, model);
  visionState.lastTargetInfo = { bot, chat, persona, contextInfo, cacheKey };
  visionState.isOpen = true;

  const modal = $("modal-vision");
  if (modal) modal.classList.remove("hidden");

  const cached = getCachedEntry(cacheKey);
  if (cached) {
    $("vision-modal-sub").textContent = cached.model
      ? `Cached snapshot · ${cached.model}`
      : "Cached snapshot";
    renderVisionResult(cached.data);
    return;
  }

  generateVision({ bot, chat, persona, contextInfo, cacheKey, force: false });
}

export function initVision(ctx) {
  visionState.ctx = ctx;

  const modal = $("modal-vision");
  const closeBtn = $("btn-vision-close");
  const regenBtn = $("btn-vision-regenerate");

  if (closeBtn) {
    closeBtn.onclick = closeVisionModal;
  }

  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeVisionModal();
    });
  }

  if (regenBtn) {
    regenBtn.onclick = () => {
      const bot = ctx.getActiveBot();
      const chat = ctx.getActiveChat();
      const persona = ctx.getActivePersona();
      if (!bot || !chat) return;
      if (ctx.isGenerating?.()) {
        ctx.showToast?.("Wait for the current response to finish");
        return;
      }
      const contextInfo = selectContextMessages(chat, bot, persona);
      if (!contextInfo) {
        ctx.showToast?.("No bot message to visualize yet");
        return;
      }
      const settings = ctx.getSettings?.() || {};
      const model = resolveVisionModel({ settings, bot, chat });
      const cacheKey = buildVisionCacheKey(chat, contextInfo, model);
      visionState.lastTargetInfo = { bot, chat, persona, contextInfo, cacheKey };
      generateVision({ bot, chat, persona, contextInfo, cacheKey, force: true });
    };
  }

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const modalEl = $("modal-vision");
    if (!modalEl || modalEl.classList.contains("hidden")) return;
    closeVisionModal();
  });

  updateVisionButtonState();
}
