import {
  uid,
  saveChat,
  getAllVnAssets,
  saveVnAsset,
} from "./db.js";
import { replacePlaceholders } from "./api.js";
import { evaluateActiveLore, getLoreTypeLabel } from "./lore.js";
import { getActiveHistorySlice } from "./memory.js";
import {
  extractCleanCharacterName,
  analyzeSceneForVn,
  hasTtsApiKey,
  playVnBeatAudio,
  prefetchVnBeatAudio,
  stopActiveAudio,
} from "./tts.js";
import {
  playBeatSfx,
  rerollBeatSfx,
  prefetchSfxQuery,
  stopActiveSfx,
  isSfxPlaying,
  formatSfxLabel,
  loadSfxPrefs,
} from "./sfx.js";

const MAX_STAGE_CHARS = 5;
const SPEED_ORDER = ["normal", "fast", "instant"];
const SPEED_MS = { normal: 18, fast: 8, instant: 0 };

const $ = (id) => document.getElementById(id);

const vnState = {
  ctx: null,
  active: false,
  isLoadingReply: false,
  assets: new Map(), // key -> record from vnAssets store
  beatsCache: new Map(), // msgKey -> beats[]
  currentMsgKey: null,
  beats: [],
  beatIndex: 0,
  // Typewriter
  typingTimer: null,
  isTyping: false,
  typedSegments: [],
  typedCharCount: 0,
  typedTotalChars: 0,
  // Portrait state (50/50 rolled once per speaker turn)
  displayedSpeakerKey: null,
  displayedPortraitSlot: "face1",
  // Voice sequencing
  voiceStatus: "idle", // "idle" | "loading" | "playing"
  voiceRunId: 0,
  // SFX state for current beat
  sfxStatus: "idle", // "idle" | "loading" | "playing" | "nomatch" | "error"
  sfxMeta: null,     // { url, name, duration } | null
  sfxRunId: 0,
  analysisAbort: null,
  // Sprite modal upload state
  pendingUpload: null, // { ownerKey, slot }
  showAllLoreSprites: false,
  // Full log modal tab
  logTab: "current", // "current" | "history"
};

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function simpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function labelFromFilename(filename) {
  return String(filename || "")
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 42);
}

// Compresses VN images while preserving PNG/WebP transparency for full-body sprites
function compressVnImage(file, { maxDim = 960, preserveAlpha = false, quality = 0.86 } = {}) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);

      let dataUrl = canvas.toDataURL("image/webp", quality);
      if (!dataUrl.startsWith("data:image/webp")) {
        dataUrl = preserveAlpha
          ? canvas.toDataURL("image/png")
          : canvas.toDataURL("image/jpeg", quality);
      }
      resolve(dataUrl);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

async function loadVnAssetsCache() {
  const all = await getAllVnAssets();
  vnState.assets.clear();
  for (const rec of all) {
    if (rec?.key) vnState.assets.set(rec.key, rec);
  }
}

function getCharSprites(ownerKey) {
  const rec = vnState.assets.get(`char:${ownerKey}`);
  return {
    face1: rec?.face1 || "",
    face2: rec?.face2 || "",
    fullBody: rec?.fullBody || "",
  };
}

function getBotBackgrounds(botId) {
  if (!botId) return [];
  const rec = vnState.assets.get(`bgs:${botId}`);
  return Array.isArray(rec?.items) ? rec.items : [];
}

// --- CAST RESOLUTION (ACTIVE STAGE UP TO 5 + FULL CAST FOR ATTRIBUTION) ---

function buildCastLists(bot, chat) {
  if (!bot) return { stageCast: [], allCast: [] };

  const evaluated = evaluateActiveLore(bot, chat, getActiveHistorySlice(chat));
  const allCast = [];
  const activeStage = [];

  for (const item of evaluated) {
    const p = item.piece;
    const isChar = p.type === "character";
    const ownerKey = `lore:${p.id}`;
    const sprites = getCharSprites(ownerKey);
    const hasAnySprite = Boolean(sprites.face1 || sprites.face2 || sprites.fullBody);

    if (!isChar && !hasAnySprite && !p.voiceId?.trim()) continue;

    const cleanName = extractCleanCharacterName(p.name);
    const entry = {
      ownerKey,
      name: cleanName,
      fullName: p.name,
      aliases: [...new Set([cleanName, p.name, ...(p.keywords || [])].filter(Boolean))],
      voiceId: p.voiceId?.trim() || "",
      isActive: item.active,
      score: (item.status === "matched" || item.status === "pinned" ? 2 : 1) + (isChar ? 2 : 0),
      isBot: false,
      typeLabel: getLoreTypeLabel(p.type),
    };
    allCast.push(entry);
    if (item.active && isChar) {
      activeStage.push(entry);
    }
  }

  activeStage.sort((a, b) => b.score - a.score);

  const botCleanName = extractCleanCharacterName(bot.name);
  const botEntry = {
    ownerKey: `bot:${bot.id}`,
    name: botCleanName,
    fullName: bot.name,
    aliases: [...new Set([botCleanName, bot.name].filter(Boolean))],
    voiceId: bot.voiceId?.trim() || "",
    isActive: true,
    score: 0,
    isBot: true,
    typeLabel: "Main Bot",
  };
  allCast.push(botEntry);

  const stageCast =
    activeStage.length > 0 ? activeStage.slice(0, MAX_STAGE_CHARS) : [botEntry];

  return { stageCast, allCast };
}

function containsWholeWord(haystack, needle) {
  if (!haystack || !needle || needle.length < 2) return false;
  if (/^[a-z0-9\s'-]+$/i.test(needle)) {
    return new RegExp(`\\b${escapeRegex(needle)}\\b`, "i").test(haystack);
  }
  return haystack.includes(needle);
}

function matchCastEntryByName(speakerName, allCast) {
  const clean = extractCleanCharacterName(speakerName).toLowerCase();
  if (!clean || clean === "default") return null;

  const ordered = [
    ...allCast.filter((c) => !c.isBot),
    ...allCast.filter((c) => c.isBot),
  ];

  for (const c of ordered) {
    if (c.name.toLowerCase() === clean) return c;
  }
  for (const c of ordered) {
    if (c.aliases.some((a) => a.toLowerCase() === clean)) return c;
  }
  for (const c of ordered) {
    const cLower = c.name.toLowerCase();
    const firstWord = cLower.split(/\s+/)[0];
    if (
      containsWholeWord(cLower, clean) ||
      containsWholeWord(clean, cLower) ||
      (firstWord.length >= 2 && containsWholeWord(clean, firstWord))
    ) {
      return c;
    }
  }
  for (const c of ordered) {
    if (c.aliases.some((a) => containsWholeWord(clean, a.toLowerCase()))) {
      return c;
    }
  }
  return null;
}

// Fast 0ms local speaker detection from preceding action/context text
function inferSpeakerLocally(contextText, allCast, stageCast, lastSpeakerEntry) {
  const nonBotCast = allCast.filter((c) => !c.isBot);
  const candidates = nonBotCast.length > 0 ? nonBotCast : allCast;
  if (candidates.length === 1) return candidates[0];

  const lowerCtx = String(contextText || "").toLowerCase();
  let best = null;
  let bestPos = -1;

  for (const c of candidates) {
    const terms = [
      ...new Set(
        [c.name, c.name.split(/\s+/)[0], ...c.aliases].filter((t) => t && t.length >= 2)
      ),
    ];
    for (const term of terms) {
      const lower = term.toLowerCase();
      const rx = /^[a-z0-9\s'-]+$/i.test(lower)
        ? new RegExp(`\\b${escapeRegex(lower)}\\b`, "gi")
        : new RegExp(escapeRegex(lower), "gi");

      let m;
      while ((m = rx.exec(lowerCtx)) !== null) {
        if (m.index >= bestPos) {
          bestPos = m.index;
          best = c;
        }
      }
    }
  }

  if (best) return best;
  if (lastSpeakerEntry) return lastSpeakerEntry;
  if (stageCast.length > 0) return stageCast[0];
  return allCast[0] || null;
}

// --- STRICT ACTION / DIALOGUE BEAT SPLITTING ---

function joinSpokenParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return "";
  let out = parts[0].trim();
  for (let i = 1; i < parts.length; i++) {
    const next = parts[i].trim();
    if (!next) continue;
    // Keep natural flow for mid-sentence dialogue tags ("Wait," *she gasped,* "look!")
    if (/[,—–-]$/.test(out)) {
      out += ` ${next}`;
    } else {
      out += `\n${next}`;
    }
  }
  return out;
}

function splitParagraphIntoRawBeats(para) {
  const quoteRegex = /"([^"\n]+?)"|“([^”\n]+?)”/g;
  const quotes = [];
  let m;
  while ((m = quoteRegex.exec(para)) !== null) {
    const content = (m[1] ?? m[2] ?? "").trim();
    if (content) {
      quotes.push({ start: m.index, end: m.index + m[0].length, content });
    }
  }

  // Pure action / narration paragraph -> single action beat
  if (quotes.length === 0) {
    return [{ kind: "action", text: para, spokenParts: [] }];
  }

  const beats = [];

  // 1. Check text BEFORE first quote
  const leading = para.slice(0, quotes[0].start).trim();
  const isBareSpeakerLabel =
    leading.length > 0 &&
    leading.length <= 28 &&
    /:\s*$/.test(leading.replace(/\*/g, ""));

  if (leading && !isBareSpeakerLabel) {
    beats.push({ kind: "action", text: leading, spokenParts: [] });
  }

  // 2. Group quotes while folding short mid-dialogue tags (<= 80 chars)
  //    and splitting standalone action sentences onto their own beats
  let groupStart = isBareSpeakerLabel ? 0 : quotes[0].start;
  let groupEnd = quotes[0].end;
  let groupSpoken = [quotes[0].content];

  for (let i = 1; i < quotes.length; i++) {
    const prevQ = quotes[i - 1];
    const curQ = quotes[i];
    const bridge = para.slice(prevQ.end, curQ.start).trim();
    const cleanBridge = bridge.replace(/\*/g, "").trim();
    const prevEndsCont = /[,—–-]$/.test(prevQ.content.trim());
    const bridgeEndsCont = /[,;:—–-]$/.test(cleanBridge);
    const hasMultiSentence = /[.!?]\s+\S/.test(cleanBridge);

    // Fold short mid-dialogue tags ("Wait," *she gasped,* "look!")
    // Keep bare back-to-back quotes ("Hey." "What?") split for multi-speaker attribution
    const shouldFold =
      bridge.length > 0 &&
      bridge.length <= 80 &&
      !hasMultiSentence &&
      (prevEndsCont || bridgeEndsCont || bridge.length <= 36);

    if (shouldFold) {
      groupEnd = curQ.end;
      groupSpoken.push(curQ.content);
    } else {
      const prevChunk = para.slice(groupStart, groupEnd).trim();
      if (prevChunk) {
        beats.push({
          kind: "dialogue",
          text: prevChunk,
          spokenParts: [...groupSpoken],
        });
      }

      if (bridge) {
        beats.push({ kind: "action", text: bridge, spokenParts: [] });
      }

      groupStart = curQ.start;
      groupEnd = curQ.end;
      groupSpoken = [curQ.content];
    }
  }

  // 3. Check text AFTER last quote
  const lastQ = quotes[quotes.length - 1];
  const trailing = para.slice(lastQ.end).trim();
  const cleanTrailing = trailing.replace(/\*/g, "").trim();
  const lastEndsCont = /[,—–-]$/.test(lastQ.content.trim());
  const trailMultiSentence = /[.!?]\s+\S/.test(cleanTrailing);

  // Fold tiny trailing comma speech-tags like `"I didn't mean it," *she whispered.*`
  const foldTrailingTag =
    trailing.length > 0 &&
    lastEndsCont &&
    trailing.length <= 55 &&
    !trailMultiSentence;

  if (foldTrailingTag) {
    groupEnd = para.length;
  }

  const finalDialogueText = para.slice(groupStart, groupEnd).trim();
  if (finalDialogueText) {
    beats.push({
      kind: "dialogue",
      text: finalDialogueText,
      spokenParts: [...groupSpoken],
    });
  }

  if (trailing && !foldTrailingTag) {
    beats.push({ kind: "action", text: trailing, spokenParts: [] });
  }

  return beats;
}

function getFallbackVoiceId(bot, allCast) {
  if (bot?.voiceId?.trim()) return bot.voiceId.trim();
  const firstVoiced = allCast.find((c) => c.voiceId);
  return firstVoiced?.voiceId || "";
}

async function buildBeatsForMessage(msg, bot, chat, persona, settings, signal) {
  const rawText = msg?.swipes?.[msg.activeSwipe] || "";
  const userName = persona?.name || "User";
  const resolved = replacePlaceholders(rawText, bot?.name || "Character", userName).trim();

  if (!resolved) {
    return [
      {
        kind: "action",
        speakerKey: null,
        speakerName: "",
        text: "...",
        spokenText: "",
        cue: "",
        voiceId: "",
        sfxQuery: "",
      },
    ];
  }

  if (msg.role === "user") {
    return [
      {
        kind: "user",
        speakerKey: null,
        speakerName: userName,
        text: resolved,
        spokenText: "",
        cue: "",
        voiceId: "",
        sfxQuery: "",
      },
    ];
  }

  const { stageCast, allCast } = buildCastLists(bot, chat);
  const fallbackVoice = getFallbackVoiceId(bot, allCast);

  const paragraphs = resolved
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const rawBeats = [];
  for (const para of paragraphs) {
    rawBeats.push(...splitParagraphIntoRawBeats(para));
  }

  if (rawBeats.length === 0) {
    return [
      {
        kind: "action",
        speakerKey: null,
        speakerName: "",
        text: resolved,
        spokenText: "",
        cue: "",
        voiceId: "",
        sfxQuery: "",
      },
    ];
  }

  const hasDialogue = rawBeats.some((b) => b.kind === "dialogue");
  const hasAction = rawBeats.some((b) => b.kind === "action");
  const nonBotCast = allCast.filter((c) => !c.isBot);
  const castNames = (nonBotCast.length > 0 ? nonBotCast : allCast).map((c) => c.name);

  const wantSfx =
    hasAction &&
    settings?.vnSfxEnabled !== false &&
    Boolean(settings?.freesoundApiKey?.trim());

  const wantDialogueDirector =
    hasDialogue &&
    settings?.ttsUseDirector !== false &&
    (settings?.vnAutoVoice !== false || castNames.length > 1);

  let directorMap = null;
  if (Boolean(settings?.apiKey?.trim()) && (wantDialogueDirector || wantSfx)) {
    try {
      directorMap = await analyzeSceneForVn({
        beats: rawBeats,
        castNames,
        bot,
        chat,
        settings,
        includeSfx: wantSfx,
        signal,
      });
    } catch (err) {
      if (err.name === "AbortError") throw err;
      console.warn("[VN] Scene Director fallback to local heuristic:", err);
    }
  }

  const beats = [];
  let lastSpeakerEntry = null;

  for (let i = 0; i < rawBeats.length; i++) {
    const rb = rawBeats[i];
    const dir = directorMap?.get(i) || null;

    if (rb.kind === "action") {
      beats.push({
        kind: "action",
        speakerKey: null,
        speakerName: "",
        text: rb.text,
        spokenText: "",
        cue: "",
        voiceId: "",
        sfxQuery: wantSfx ? dir?.sfx || "" : "",
      });
      continue;
    }

    // Dialogue beat: strictly attribute speaker, tone cue, and Fish Audio voice
    let entry = dir?.speaker ? matchCastEntryByName(dir.speaker, allCast) : null;
    if (!entry) {
      const prevActionText = i > 0 && rawBeats[i - 1].kind === "action" ? rawBeats[i - 1].text : "";
      entry = inferSpeakerLocally(
        `${prevActionText} ${rb.text}`,
        allCast,
        stageCast,
        lastSpeakerEntry
      );
    }
    if (entry) lastSpeakerEntry = entry;

    const speakerName =
      entry?.name ||
      (dir?.speaker && dir.speaker.toLowerCase() !== "default"
        ? extractCleanCharacterName(dir.speaker)
        : extractCleanCharacterName(bot.name));

    beats.push({
      kind: "dialogue",
      speakerKey: entry?.ownerKey || `bot:${bot.id}`,
      speakerName,
      text: rb.text,
      spokenText: joinSpokenParts(rb.spokenParts),
      cue: dir?.cue || "",
      voiceId: entry?.voiceId || fallbackVoice,
      sfxQuery: "",
    });
  }

  // Pre-load Beat 1's SFX (if any) before opening Beat 1, and warm up the next SFX in background
  if (wantSfx && !signal?.aborted) {
    if (beats[0]?.kind === "action" && beats[0]?.sfxQuery) {
      await prefetchSfxQuery(beats[0].sfxQuery, settings.freesoundApiKey);
    }
    prefetchUpcomingSfx(beats, 0, settings.freesoundApiKey);
  }

  return beats;
}

function prefetchUpcomingSfx(beats, fromIndex, apiKey) {
  if (!apiKey?.trim() || !Array.isArray(beats)) return;
  let queued = 0;
  for (let j = fromIndex + 1; j < beats.length && queued < 2; j++) {
    const q = beats[j]?.sfxQuery;
    if (q) {
      prefetchSfxQuery(q, apiKey);
      queued++;
    }
  }
}

// --- TYPEWRITER RENDERER (HTML-SAFE STYLED SEGMENTS) ---

function tokenizeStyledText(text) {
  const segments = [];
  const tokenRegex = /(\*\*[^*\n]+?\*\*|\*[^*\n]+?\*|"[^"\n]+?"|“[^”\n]+?”|\n)/g;
  let lastIndex = 0;
  let m;

  while ((m = tokenRegex.exec(text)) !== null) {
    if (m.index > lastIndex) {
      segments.push({ type: "plain", text: text.slice(lastIndex, m.index) });
    }
    const tok = m[0];
    if (tok === "\n") {
      segments.push({ type: "br", text: "\n" });
    } else if (tok.startsWith("**") && tok.endsWith("**")) {
      segments.push({ type: "bold", text: tok.slice(2, -2) });
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      segments.push({ type: "action", text: tok.slice(1, -1) });
    } else {
      segments.push({ type: "dialogue", text: tok });
    }
    lastIndex = m.index + tok.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: "plain", text: text.slice(lastIndex) });
  }

  return segments;
}

function renderSegmentsUpTo(segments, charLimit) {
  let remaining = charLimit;
  let html = "";

  for (const seg of segments) {
    if (remaining <= 0) break;
    if (seg.type === "br") {
      html += "<br>";
      remaining -= 1;
      continue;
    }
    const slice = seg.text.slice(0, remaining);
    remaining -= slice.length;
    const safe = escapeHtml(slice);

    if (seg.type === "action") html += `<em class="md-action">${safe}</em>`;
    else if (seg.type === "dialogue") html += `<span class="md-dialogue">${safe}</span>`;
    else if (seg.type === "bold") html += `<strong>${safe}</strong>`;
    else html += safe;
  }

  return html;
}

function stopTypewriter() {
  if (vnState.typingTimer) {
    clearInterval(vnState.typingTimer);
    vnState.typingTimer = null;
  }
  vnState.isTyping = false;
}

function finishTypewriterInstant() {
  stopTypewriter();
  const textEl = $("vn-dialogue-text");
  if (textEl) {
    textEl.innerHTML = renderSegmentsUpTo(vnState.typedSegments, vnState.typedTotalChars);
  }
  vnState.typedCharCount = vnState.typedTotalChars;
  updateAdvanceIndicator();
}

function startTypewriter(text) {
  stopTypewriter();
  const textEl = $("vn-dialogue-text");
  if (!textEl) return;

  const segments = tokenizeStyledText(text);
  const totalChars = segments.reduce((sum, s) => sum + s.text.length, 0);
  vnState.typedSegments = segments;
  vnState.typedTotalChars = totalChars;

  const speedKey = vnState.ctx?.getSettings()?.vnTextSpeed || "normal";
  const intervalMs = SPEED_MS[speedKey] ?? SPEED_MS.normal;

  if (intervalMs <= 0 || totalChars === 0) {
    vnState.typedCharCount = totalChars;
    textEl.innerHTML = renderSegmentsUpTo(segments, totalChars);
    updateAdvanceIndicator();
    return;
  }

  vnState.isTyping = true;
  vnState.typedCharCount = 0;
  textEl.innerHTML = "";
  updateAdvanceIndicator();

  const stepSize = speedKey === "fast" ? 3 : 2;
  vnState.typingTimer = setInterval(() => {
    vnState.typedCharCount = Math.min(totalChars, vnState.typedCharCount + stepSize);
    textEl.innerHTML = renderSegmentsUpTo(segments, vnState.typedCharCount);
    textEl.scrollTop = textEl.scrollHeight;

    if (vnState.typedCharCount >= totalChars) {
      finishTypewriterInstant();
    }
  }, intervalMs);
}

function updateAdvanceIndicator() {
  const ind = $("vn-advance-indicator");
  if (!ind) return;
  if (vnState.isLoadingReply || vnState.isTyping) {
    ind.classList.add("hidden");
    return;
  }
  const hasNext = vnState.beatIndex < vnState.beats.length - 1;
  ind.textContent = hasNext ? "▼" : "●";
  ind.classList.toggle("is-end", !hasNext);
  ind.classList.remove("hidden");
}

// --- STAGE, BACKGROUND & PORTRAIT RENDERING ---

function renderStageBackground() {
  const bot = vnState.ctx?.getActiveBot();
  const chat = vnState.ctx?.getActiveChat();
  const layerA = $("vn-bg-a");
  const layerB = $("vn-bg-b");
  const labelEl = $("vn-bg-status");
  if (!layerA || !layerB) return;

  const bgs = getBotBackgrounds(bot?.id);
  const selectedId = chat?.settings?.vnBackgroundId || "";
  const activeBg = bgs.find((b) => b.id === selectedId) || null;

  const targetUrl = activeBg ? `url("${activeBg.dataUrl}")` : "";
  const showingA = layerA.classList.contains("is-visible");
  const currentLayer = showingA ? layerA : layerB;
  const nextLayer = showingA ? layerB : layerA;

  if (currentLayer.dataset.bgId !== (activeBg?.id || "")) {
    nextLayer.style.backgroundImage = targetUrl;
    nextLayer.dataset.bgId = activeBg?.id || "";
    nextLayer.classList.add("is-visible");
    currentLayer.classList.remove("is-visible");
  }

  if (labelEl) {
    labelEl.textContent = activeBg ? activeBg.label : "No Background";
  }
}

function renderStageCharacters(speakingKey) {
  const stageEl = $("vn-stage-characters");
  const bot = vnState.ctx?.getActiveBot();
  const chat = vnState.ctx?.getActiveChat();
  if (!stageEl || !bot) return;

  const { stageCast } = buildCastLists(bot, chat);
  const visibleCast = stageCast.filter((c) => Boolean(getCharSprites(c.ownerKey).fullBody));

  stageEl.innerHTML = "";
  if (visibleCast.length === 0) {
    return;
  }

  stageEl.dataset.count = String(visibleCast.length);

  for (const char of visibleCast) {
    const sprites = getCharSprites(char.ownerKey);
    const isSpeaking = Boolean(speakingKey && speakingKey === char.ownerKey);

    const slot = document.createElement("div");
    slot.className = `vn-stage-char ${isSpeaking ? "is-speaking" : "is-dimmed"}`;
    slot.dataset.ownerKey = char.ownerKey;

    const img = document.createElement("img");
    img.src = sprites.fullBody;
    img.alt = char.name;
    img.draggable = false;

    slot.appendChild(img);
    stageEl.appendChild(slot);
  }
}

function updateSpeakerPortrait(beat) {
  const frame = $("vn-portrait-frame");
  const img = $("vn-portrait-img");
  if (!frame || !img) return;

  // Strictly show portrait ONLY on dialogue beats
  const speakerKey = beat?.kind === "dialogue" ? beat.speakerKey : null;

  if (!speakerKey) {
    vnState.displayedSpeakerKey = null;
    frame.classList.add("is-hidden");
    return;
  }

  const sprites = getCharSprites(speakerKey);
  const has1 = Boolean(sprites.face1);
  const has2 = Boolean(sprites.face2);

  if (!has1 && !has2) {
    vnState.displayedSpeakerKey = null;
    frame.classList.add("is-hidden");
    return;
  }

  const isSameTurn = vnState.displayedSpeakerKey === speakerKey;

  if (!isSameTurn) {
    // Roll 50/50 ONCE per speaker turn
    if (has1 && has2) {
      vnState.displayedPortraitSlot = Math.random() < 0.5 ? "face1" : "face2";
    } else {
      vnState.displayedPortraitSlot = has1 ? "face1" : "face2";
    }
    vnState.displayedSpeakerKey = speakerKey;

    img.src = sprites[vnState.displayedPortraitSlot];
    img.alt = beat.speakerName || "Character";

    // Trigger crisp Persona 5 slide + fade-in animation
    frame.classList.remove("is-hidden", "is-entering");
    void frame.offsetWidth;
    frame.classList.add("is-entering");
  } else {
    // Same speaker continuing next beat -> keep current portrait steady
    const chosenUrl = sprites[vnState.displayedPortraitSlot] || sprites.face1 || sprites.face2;
    if (img.src !== chosenUrl) img.src = chosenUrl;
    frame.classList.remove("is-hidden");
  }
}

// --- VOICE & SFX PLAYBACK FOR BEATS ---

function buildBeatCacheKey(msg, beatIdx, beat, settings) {
  const providerTag = (settings?.ttsProvider || "openrouter") === "openrouter" ? "or" : "fish";
  const fishModel = settings?.fishModel?.trim() || "drama-3";
  return `vn:${msg.id}:${msg.activeSwipe}:${beatIdx}:${providerTag}:${fishModel}:${beat.voiceId || "default"}:${simpleHash(
    `${beat.cue || ""}|${beat.spokenText}`
  )}`;
}

function updateVnSfxUi() {
  const settings = vnState.ctx?.getSettings();
  const sfxOn = settings?.vnSfxEnabled !== false;
  const toggleBtn = $("btn-vn-sfx");
  const wrap = $("vn-sfx-pill-wrap");
  const pill = $("btn-vn-sfx-pill");
  const rerollBtn = $("btn-vn-sfx-reroll");
  const beat = vnState.beats[vnState.beatIndex];

  if (toggleBtn) {
    toggleBtn.classList.toggle("active", sfxOn);
    toggleBtn.textContent = sfxOn ? "🎵 SFX: ON" : "🔇 SFX: OFF";
  }

  if (!wrap || !pill) return;

  const hasQuery = Boolean(
    !vnState.isLoadingReply &&
      sfxOn &&
      beat?.kind === "action" &&
      beat?.sfxQuery
  );

  if (!hasQuery) {
    wrap.classList.add("hidden");
    pill.classList.remove("is-playing", "is-loading", "is-nomatch");
    pill.textContent = "";
    return;
  }

  const label = formatSfxLabel(beat.sfxQuery);
  wrap.classList.remove("hidden");
  pill.classList.toggle("is-playing", vnState.sfxStatus === "playing");
  pill.classList.toggle("is-loading", vnState.sfxStatus === "loading");
  pill.classList.toggle(
    "is-nomatch",
    vnState.sfxStatus === "nomatch" || vnState.sfxStatus === "error"
  );
  if (rerollBtn) {
    rerollBtn.disabled = vnState.sfxStatus === "loading";
  }

  const clipInfo = vnState.sfxMeta?.name
    ? ` · "${vnState.sfxMeta.name}" (${(vnState.sfxMeta.duration || 0).toFixed(1)}s)${vnState.sfxMeta.isSaved ? " [Saved]" : ""}`
    : "";

  if (vnState.sfxStatus === "loading") {
    pill.textContent = `♪ ${label}…`;
    pill.title = "Fetching Freesound SFX — click to stop";
  } else if (vnState.sfxStatus === "playing") {
    pill.textContent = `♪ ${label}`;
    pill.title = `Playing SFX${clipInfo} — click to stop`;
  } else if (vnState.sfxStatus === "nomatch") {
    pill.textContent = `♪ ${label} (no match)`;
    pill.title = "No 0.5–5s Freesound clip matched — click to retry";
  } else if (vnState.sfxStatus === "error") {
    pill.textContent = `♪ ${label} (err)`;
    pill.title = "Freesound request failed — check your API key in Settings";
  } else {
    pill.textContent = `♪ ${label}`;
    pill.title = `Click to replay SFX${clipInfo}`;
  }
}

function updateVnVoiceUi() {
  const settings = vnState.ctx?.getSettings();
  const autoOn = settings?.vnAutoVoice !== false;
  const toggleBtn = $("btn-vn-autovoice");
  const replayBtn = $("btn-vn-replay-voice");
  const beat = vnState.beats[vnState.beatIndex];

  if (toggleBtn) {
    toggleBtn.classList.toggle("active", autoOn);
    toggleBtn.textContent = autoOn ? "🔊 Voice: ON" : "🔇 Voice: OFF";
  }

  if (replayBtn) {
    const isOr = (settings?.ttsProvider || "openrouter") === "openrouter";
    const canSpeak = Boolean(
      beat?.kind === "dialogue" && beat?.spokenText && (beat?.voiceId || isOr)
    );
    replayBtn.disabled = !canSpeak || vnState.isLoadingReply;
    replayBtn.classList.toggle("is-playing", vnState.voiceStatus === "playing");
    replayBtn.classList.toggle("is-loading", vnState.voiceStatus === "loading");
    if (vnState.voiceStatus === "loading") replayBtn.textContent = "⏳";
    else if (vnState.voiceStatus === "playing") replayBtn.textContent = "⏹";
    else replayBtn.textContent = "▶";
  }
}

async function triggerBeatSfx(beatIndex, { manualReplay = false } = {}) {
  const settings = vnState.ctx?.getSettings();
  const beat = vnState.beats[beatIndex];

  vnState.sfxRunId++;
  const runId = vnState.sfxRunId;
  stopActiveSfx();
  vnState.sfxStatus = "idle";
  vnState.sfxMeta = null;

  if (
    !beat ||
    beat.kind !== "action" ||
    !beat.sfxQuery ||
    !settings?.freesoundApiKey?.trim() ||
    (!manualReplay && settings.vnSfxEnabled === false)
  ) {
    updateVnSfxUi();
    return;
  }

  prefetchUpcomingSfx(vnState.beats, beatIndex, settings.freesoundApiKey);

  await playBeatSfx({
    query: beat.sfxQuery,
    apiKey: settings.freesoundApiKey,
    volume: settings.vnSfxVolume ?? 0.6,
    onStatusChange: (status, meta) => {
      if (runId !== vnState.sfxRunId) return;
      vnState.sfxStatus = status;
      if (meta) vnState.sfxMeta = meta;
      updateVnSfxUi();
    },
  });
}

async function triggerBeatVoice(beatIndex, { manualReplay = false } = {}) {
  const settings = vnState.ctx?.getSettings();
  const chat = vnState.ctx?.getActiveChat();
  const msg = chat?.messages?.[chat.messages.length - 1];
  const beat = vnState.beats[beatIndex];

  vnState.voiceRunId++;
  const runId = vnState.voiceRunId;

  const isOr = (settings?.ttsProvider || "openrouter") === "openrouter";
  if (
    !msg ||
    !beat ||
    beat.kind !== "dialogue" ||
    !beat.spokenText ||
    (!beat.voiceId && !isOr) ||
    !hasTtsApiKey(settings)
  ) {
    stopActiveAudio();
    vnState.voiceStatus = "idle";
    updateVnVoiceUi();
    return;
  }

  if (!manualReplay && settings.vnAutoVoice === false) {
    stopActiveAudio();
    vnState.voiceStatus = "idle";
    updateVnVoiceUi();
    return;
  }

  const cacheKey = buildBeatCacheKey(msg, beatIndex, beat, settings);

  // Kick off background prefetch for the NEXT spoken beat once current beat begins playing
  const prefetchNext = () => {
    if (runId !== vnState.voiceRunId || settings.vnAutoVoice === false) return;
    for (let j = beatIndex + 1; j < vnState.beats.length; j++) {
      const nextBeat = vnState.beats[j];
      if (nextBeat?.kind === "dialogue" && nextBeat?.spokenText && (nextBeat?.voiceId || isOr)) {
        const nextKey = buildBeatCacheKey(msg, j, nextBeat, settings);
        prefetchVnBeatAudio({
          cacheKey: nextKey,
          voiceId: nextBeat.voiceId,
          cue: nextBeat.cue,
          text: nextBeat.spokenText,
          settings,
        });
        break;
      }
    }
  };

  await playVnBeatAudio({
    cacheKey,
    voiceId: beat.voiceId,
    cue: beat.cue,
    text: beat.spokenText,
    settings,
    onStatusChange: (status) => {
      if (runId !== vnState.voiceRunId) return;
      vnState.voiceStatus = status;
      updateVnVoiceUi();
      if (status === "playing") {
        prefetchNext();
      }
    },
  });
}

// --- CURRENT BEAT RENDERING & NAVIGATION ---

function renderCurrentBeat({ playVoice = true, playSfx = true } = {}) {
  const nameplate = $("vn-speaker-name");
  const box = $("vn-dialogue-box");
  const counterEl = $("vn-beat-counter");
  const prevBtn = $("btn-vn-prev-beat");
  const nextBtn = $("btn-vn-next-beat");

  // Always immediately stop any previous beat's SFX when changing beats
  stopActiveSfx();
  vnState.sfxStatus = "idle";
  vnState.sfxMeta = null;

  if (vnState.isLoadingReply) {
    stopTypewriter();
    stopActiveAudio();
    vnState.voiceStatus = "idle";
    vnState.displayedSpeakerKey = null;
    $("vn-portrait-frame")?.classList.add("is-hidden");
    renderStageCharacters(null);

    if (nameplate) {
      nameplate.textContent = "INCOMING";
      nameplate.className = "vn-speaker-name is-loading";
    }
    if (box) box.classList.add("is-loading");
    $("vn-dialogue-text").innerHTML = `
      <div class="vn-loading-beat">
        <span class="vn-loading-bars"><span></span><span></span><span></span></span>
        <span>Generating scene...</span>
      </div>
    `;
    if (counterEl) counterEl.textContent = "•••";
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    updateAdvanceIndicator();
    updateVnOptionsBar();
    return;
  }

  if (box) box.classList.remove("is-loading");

  const beat = vnState.beats[vnState.beatIndex];
  if (!beat) {
    stopActiveAudio();
    vnState.voiceStatus = "idle";
    $("vn-portrait-frame")?.classList.add("is-hidden");
    renderStageCharacters(null);
    if (nameplate) {
      nameplate.textContent = "";
      nameplate.className = "vn-speaker-name is-hidden";
    }
    $("vn-dialogue-text").innerHTML = `<span class="md-action">Select or start a chat to enter P5R Stage Mode.</span>`;
    if (counterEl) counterEl.textContent = "0 / 0";
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    updateVnOptionsBar();
    return;
  }

  // Nameplate styling (strictly shown on dialogue / user beats; hidden on action beats)
  if (nameplate) {
    if (beat.kind === "dialogue") {
      nameplate.textContent = beat.speakerName;
      nameplate.className = "vn-speaker-name is-char";
    } else if (beat.kind === "user") {
      nameplate.textContent = beat.speakerName;
      nameplate.className = "vn-speaker-name is-user";
    } else {
      nameplate.textContent = "";
      nameplate.className = "vn-speaker-name is-hidden";
    }
  }

  // Stage spotlight + Facial portrait (strictly dialogue beats only)
  renderStageCharacters(beat.kind === "dialogue" ? beat.speakerKey : null);
  updateSpeakerPortrait(beat);

  // Typewriter text
  startTypewriter(beat.text);

  // Beat controls
  if (counterEl) counterEl.textContent = `${vnState.beatIndex + 1} / ${vnState.beats.length}`;
  if (prevBtn) prevBtn.disabled = vnState.beatIndex <= 0;
  if (nextBtn) nextBtn.disabled = vnState.beatIndex >= vnState.beats.length - 1;

  updateVnOptionsBar();

  if (beat.kind === "dialogue") {
    if (playVoice) {
      triggerBeatVoice(vnState.beatIndex, { manualReplay: false });
    } else {
      stopActiveAudio();
      vnState.voiceStatus = "idle";
      updateVnVoiceUi();
    }
  } else {
    // Action / user beat: stop any lingering voice and trigger action SFX if present
    stopActiveAudio();
    vnState.voiceStatus = "idle";
    updateVnVoiceUi();
    if (playSfx && beat.kind === "action") {
      triggerBeatSfx(vnState.beatIndex, { manualReplay: false });
    }
  }
}

function advanceBeat() {
  if (vnState.isLoadingReply || vnState.beats.length === 0) return;

  if (vnState.isTyping) {
    finishTypewriterInstant();
    return;
  }

  // Immediately stop active SFX as soon as user clicks to advance
  stopActiveSfx();

  if (vnState.beatIndex < vnState.beats.length - 1) {
    vnState.beatIndex++;
    renderCurrentBeat({ playVoice: true, playSfx: true });
  } else {
    // At final beat -> gently pulse composer to invite user reply
    const input = $("vn-chat-input");
    if (input && !input.disabled) {
      input.classList.remove("vn-input-pulse");
      void input.offsetWidth;
      input.classList.add("vn-input-pulse");
    }
  }
}

function stepBackBeat() {
  if (vnState.isLoadingReply || vnState.beatIndex <= 0) return;
  stopActiveSfx();
  vnState.beatIndex--;
  renderCurrentBeat({ playVoice: true, playSfx: true });
}

function updateVnOptionsBar() {
  const bot = vnState.ctx?.getActiveBot();
  const chat = vnState.ctx?.getActiveChat();
  const settings = vnState.ctx?.getSettings();
  const lastMsg = chat?.messages?.[chat.messages.length - 1] || null;
  const isGenerating = vnState.isLoadingReply || vnState.ctx?.isGenerating?.();

  // Composer state
  const input = $("vn-chat-input");
  const sendBtn = $("btn-vn-send");
  const stopBtn = $("btn-vn-stop");
  const canType = Boolean(bot && chat && !isGenerating);

  if (input) input.disabled = !canType;
  if (sendBtn) {
    sendBtn.classList.toggle("hidden", isGenerating);
    sendBtn.disabled = !canType;
    const awaitingReply = Boolean(chat && !input?.value.trim() && lastMsg && lastMsg.role === "user");
    sendBtn.textContent = awaitingReply ? "Reply" : "Send";
  }
  if (stopBtn) {
    stopBtn.classList.toggle("hidden", !isGenerating);
  }

  // Swipe controls (for last assistant message)
  const isLastAssistant = Boolean(lastMsg && lastMsg.role === "assistant");
  const canRegen = Boolean(isLastAssistant && chat.messages.length > 1 && !isGenerating);
  const swipeBtn = $("btn-vn-swipe");
  const swipeNav = $("vn-swipe-nav");

  if (swipeBtn) {
    swipeBtn.classList.toggle("hidden", !isLastAssistant || chat.messages.length <= 1);
    swipeBtn.disabled = !canRegen;
  }

  if (swipeNav) {
    const showNav = Boolean(isLastAssistant && lastMsg.swipes.length > 1 && !isGenerating);
    swipeNav.classList.toggle("hidden", !showNav);
    if (showNav) {
      $("vn-swipe-counter").textContent = `${lastMsg.activeSwipe + 1}/${lastMsg.swipes.length}`;
      $("btn-vn-swipe-prev").disabled = lastMsg.activeSwipe === 0;
      $("btn-vn-swipe-next").disabled = lastMsg.activeSwipe === lastMsg.swipes.length - 1;
    }
  }

  // Speed toggle button
  const speedBtn = $("btn-vn-speed");
  if (speedBtn) {
    const sp = settings?.vnTextSpeed || "normal";
    const label = sp === "fast" ? "Fast" : sp === "instant" ? "Instant" : "Normal";
    speedBtn.textContent = `⚡ ${label}`;
  }

  updateVnVoiceUi();
  updateVnSfxUi();
}

// --- PUBLIC SYNC API FOR APP.JS ---

export function isVnModeActive() {
  return vnState.active;
}

export async function toggleVnMode(forceState = null) {
  const next = forceState === null ? !vnState.active : Boolean(forceState);
  if (next === vnState.active) return;

  stopActiveAudio();
  stopActiveSfx();
  stopTypewriter();
  vnState.active = next;

  const btn = $("btn-toggle-vn");
  const ws = document.querySelector(".chat-workspace");
  const vnEl = $("vn-workspace");

  if (btn) btn.classList.toggle("active", next);
  if (ws) ws.classList.toggle("is-vn-mode", next);
  if (vnEl) vnEl.classList.toggle("hidden", !next);

  if (next) {
    await Promise.all([loadVnAssetsCache(), loadSfxPrefs()]);
    vnState.displayedSpeakerKey = null;
    await syncVnFromApp({ forceReload: true, autoPlayVoice: false, autoPlaySfx: false });
  } else {
    if (vnState.analysisAbort) {
      vnState.analysisAbort.abort();
      vnState.analysisAbort = null;
    }
    vnState.ctx?.scrollClassicToBottom?.();
  }
}

export function notifyVnStreamStart() {
  if (!vnState.active) return;
  if (vnState.analysisAbort) {
    vnState.analysisAbort.abort();
    vnState.analysisAbort = null;
  }
  stopActiveSfx();
  vnState.isLoadingReply = true;
  vnState.currentMsgKey = null;
  renderStageBackground();
  renderCurrentBeat({ playVoice: false, playSfx: false });
}

export async function notifyVnStreamEnd(targetMsg, streamSucceeded) {
  if (!vnState.active) return;
  if (!targetMsg) {
    vnState.isLoadingReply = false;
    renderCurrentBeat({ playVoice: false, playSfx: false });
    return;
  }
  await syncVnFromApp({
    forceReload: true,
    autoPlayVoice: Boolean(streamSucceeded),
    autoPlaySfx: Boolean(streamSucceeded),
  });
}

export async function syncVnFromApp({
  forceReload = false,
  autoPlayVoice = false,
  autoPlaySfx = false,
} = {}) {
  if (!vnState.active) return;

  const bot = vnState.ctx?.getActiveBot();
  const chat = vnState.ctx?.getActiveChat();
  const persona = vnState.ctx?.getActivePersona();
  const settings = vnState.ctx?.getSettings();

  renderStageBackground();

  if (!bot || !chat || chat.messages.length === 0) {
    vnState.isLoadingReply = false;
    vnState.beats = [];
    vnState.beatIndex = 0;
    vnState.currentMsgKey = null;
    renderCurrentBeat({ playVoice: false, playSfx: false });
    return;
  }

  const lastMsg = chat.messages[chat.messages.length - 1];
  const rawText = lastMsg.swipes?.[lastMsg.activeSwipe] || "";
  const sfxActiveFlag =
    settings?.vnSfxEnabled !== false && Boolean(settings?.freesoundApiKey?.trim()) ? "1" : "0";
  const msgKey = `${chat.id}:${lastMsg.id}:${lastMsg.activeSwipe}:sfx${sfxActiveFlag}:${simpleHash(rawText)}`;

  if (!forceReload && vnState.currentMsgKey === msgKey && !vnState.isLoadingReply) {
    const curBeat = vnState.beats[vnState.beatIndex];
    renderStageCharacters(curBeat?.kind === "dialogue" ? curBeat.speakerKey : null);
    updateVnOptionsBar();
    return;
  }

  if (vnState.beatsCache.has(msgKey)) {
    vnState.isLoadingReply = false;
    vnState.currentMsgKey = msgKey;
    vnState.beats = vnState.beatsCache.get(msgKey);
    vnState.beatIndex = 0;
    vnState.displayedSpeakerKey = null;
    renderCurrentBeat({ playVoice: autoPlayVoice, playSfx: autoPlaySfx });
    return;
  }

  // Parse message beats (runs single-pass Director during the P5R loading beat before Beat 1)
  if (vnState.analysisAbort) vnState.analysisAbort.abort();
  const controller = new AbortController();
  vnState.analysisAbort = controller;

  vnState.isLoadingReply = true;
  renderCurrentBeat({ playVoice: false, playSfx: false });

  try {
    const beats = await buildBeatsForMessage(
      lastMsg,
      bot,
      chat,
      persona,
      settings,
      controller.signal
    );
    if (controller.signal.aborted || !vnState.active) return;

    vnState.beatsCache.set(msgKey, beats);
    if (vnState.beatsCache.size > 30) {
      const oldest = vnState.beatsCache.keys().next().value;
      vnState.beatsCache.delete(oldest);
    }

    vnState.isLoadingReply = false;
    vnState.currentMsgKey = msgKey;
    vnState.beats = beats;
    vnState.beatIndex = 0;
    vnState.displayedSpeakerKey = null;
    renderCurrentBeat({ playVoice: autoPlayVoice, playSfx: autoPlaySfx });
  } catch (err) {
    if (err.name !== "AbortError") {
      vnState.isLoadingReply = false;
      vnState.ctx?.showToast(err.message || "Failed to prepare VN scene");
      renderCurrentBeat({ playVoice: false, playSfx: false });
    }
  } finally {
    if (vnState.analysisAbort === controller) {
      vnState.analysisAbort = null;
    }
  }
}

// --- MODAL 1: MANUAL BACKGROUND MANAGER ---

async function openBgModal() {
  const bot = vnState.ctx?.getActiveBot();
  if (!bot) return;
  await loadVnAssetsCache();
  renderBgModalGrid();
  $("modal-vn-bg").classList.remove("hidden");
}

function renderBgModalGrid() {
  const bot = vnState.ctx?.getActiveBot();
  const chat = vnState.ctx?.getActiveChat();
  const grid = $("vn-bg-grid");
  if (!bot || !grid) return;

  const bgs = getBotBackgrounds(bot.id);
  const activeId = chat?.settings?.vnBackgroundId || "";

  grid.innerHTML = "";

  // "None / Dark Monochrome" card
  const noneCard = document.createElement("div");
  noneCard.className = `vn-bg-card ${!activeId ? "active" : ""}`;
  noneCard.innerHTML = `
    <div class="vn-bg-thumb vn-bg-none">No Background<br><small>Dark Stage</small></div>
    <div class="vn-bg-card-bar">
      <span class="vn-bg-card-title">None (Default)</span>
    </div>
  `;
  noneCard.onclick = async () => {
    if (!chat) return;
    if (!chat.settings) chat.settings = {};
    chat.settings.vnBackgroundId = "";
    await saveChat(chat);
    renderStageBackground();
    renderBgModalGrid();
  };
  grid.appendChild(noneCard);

  for (const bg of bgs) {
    const card = document.createElement("div");
    card.className = `vn-bg-card ${bg.id === activeId ? "active" : ""}`;

    const thumb = document.createElement("div");
    thumb.className = "vn-bg-thumb";
    thumb.style.backgroundImage = `url("${bg.dataUrl}")`;
    thumb.onclick = async () => {
      if (!chat) return;
      if (!chat.settings) chat.settings = {};
      chat.settings.vnBackgroundId = bg.id;
      await saveChat(chat);
      renderStageBackground();
      renderBgModalGrid();
    };

    const bar = document.createElement("div");
    bar.className = "vn-bg-card-bar";

    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.value = bg.label || "";
    labelInput.placeholder = "Background name";
    labelInput.onclick = (e) => e.stopPropagation();
    labelInput.onchange = async (e) => {
      bg.label = e.target.value.trim() || "Background";
      const key = `bgs:${bot.id}`;
      const saved = await saveVnAsset({ key, items: bgs });
      vnState.assets.set(key, saved);
      renderStageBackground();
    };

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "icon-btn gallery-del-btn";
    delBtn.textContent = "✕";
    delBtn.title = "Delete background";
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete background "${bg.label}"?`)) return;
      const nextItems = bgs.filter((x) => x.id !== bg.id);
      const key = `bgs:${bot.id}`;
      const saved = await saveVnAsset({ key, items: nextItems });
      vnState.assets.set(key, saved);
      if (chat?.settings?.vnBackgroundId === bg.id) {
        chat.settings.vnBackgroundId = "";
        await saveChat(chat);
      }
      renderStageBackground();
      renderBgModalGrid();
    };

    bar.append(labelInput, delBtn);
    card.append(thumb, bar);
    grid.appendChild(card);
  }
}

// --- MODAL 2: CHARACTER 3-SLOT SPRITES MANAGER (FACE 1, FACE 2, FULL BODY) ---

async function openSpritesModal() {
  const bot = vnState.ctx?.getActiveBot();
  if (!bot) return;
  await loadVnAssetsCache();
  $("vn-sprites-show-all").checked = vnState.showAllLoreSprites;
  renderSpritesModalList();
  $("modal-vn-sprites").classList.remove("hidden");
}

function renderSpritesModalList() {
  const bot = vnState.ctx?.getActiveBot();
  const chat = vnState.ctx?.getActiveChat();
  const list = $("vn-sprites-list");
  if (!bot || !list) return;

  const evaluated = evaluateActiveLore(bot, chat, getActiveHistorySlice(chat));
  const entries = [];

  for (const item of evaluated) {
    const p = item.piece;
    const ownerKey = `lore:${p.id}`;
    const sp = getCharSprites(ownerKey);
    const hasSprite = Boolean(sp.face1 || sp.face2 || sp.fullBody);
    if (p.type === "character" || hasSprite || vnState.showAllLoreSprites) {
      entries.push({
        ownerKey,
        name: extractCleanCharacterName(p.name),
        badge: item.active ? "Active" : getLoreTypeLabel(p.type),
        isActive: item.active,
      });
    }
  }

  entries.sort((a, b) => Number(b.isActive) - Number(a.isActive));

  entries.push({
    ownerKey: `bot:${bot.id}`,
    name: extractCleanCharacterName(bot.name),
    badge: "Main Bot",
    isActive: false,
  });

  list.innerHTML = "";

  for (const entry of entries) {
    const sp = getCharSprites(entry.ownerKey);
    const card = document.createElement("div");
    card.className = "vn-sprite-card";

    card.innerHTML = `
      <div class="vn-sprite-card-head">
        <span class="vn-sprite-char-name">${escapeHtml(entry.name)}</span>
        <span class="lore-status-tag ${entry.isActive ? "st-matched" : ""}">${escapeHtml(entry.badge)}</span>
      </div>
    `;

    const slotsRow = document.createElement("div");
    slotsRow.className = "vn-sprite-slots";

    const slotDefs = [
      { key: "face1", label: "Face 1 (Black BG)", isFull: false },
      { key: "face2", label: "Face 2 (50% Alt)", isFull: false },
      { key: "fullBody", label: "Full Body (Transparent)", isFull: true },
    ];

    for (const def of slotDefs) {
      const dataUrl = sp[def.key];
      const slotEl = document.createElement("div");
      slotEl.className = `vn-sprite-slot ${def.isFull ? "is-fullbody" : ""}`;

      const preview = document.createElement("div");
      preview.className = "vn-sprite-preview";
      if (dataUrl) {
        preview.innerHTML = `<img src="${dataUrl}" alt="${escapeHtml(def.label)}" />`;
      } else {
        preview.innerHTML = `<span>+ Upload</span>`;
      }
      preview.onclick = () => {
        vnState.pendingUpload = { ownerKey: entry.ownerKey, slot: def.key };
        $("vn-sprite-file-input").click();
      };

      const footer = document.createElement("div");
      footer.className = "vn-sprite-slot-foot";
      footer.innerHTML = `<span>${def.label}</span>`;

      if (dataUrl) {
        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "vn-sprite-clear";
        clearBtn.textContent = "✕";
        clearBtn.title = "Remove sprite";
        clearBtn.onclick = async (e) => {
          e.stopPropagation();
          const key = `char:${entry.ownerKey}`;
          const nextRec = { key, ...getCharSprites(entry.ownerKey), [def.key]: "" };
          const saved = await saveVnAsset(nextRec);
          vnState.assets.set(key, saved);
          renderSpritesModalList();
          if (vnState.active) {
            const cur = vnState.beats[vnState.beatIndex];
            renderStageCharacters(cur?.kind === "dialogue" ? cur.speakerKey : null);
            updateSpeakerPortrait(cur);
          }
        };
        footer.appendChild(clearBtn);
      }

      slotEl.append(preview, footer);
      slotsRow.appendChild(slotEl);
    }

    card.appendChild(slotsRow);
    list.appendChild(card);
  }
}

// --- MODAL 3: FULL DIALOGUE & CHAT LOG ---

function openFullLogModal() {
  vnState.logTab = "current";
  renderFullLogModal();
  $("modal-vn-log").classList.remove("hidden");
}

function renderFullLogModal() {
  const bot = vnState.ctx?.getActiveBot();
  const chat = vnState.ctx?.getActiveChat();
  const persona = vnState.ctx?.getActivePersona();
  const body = $("vn-log-body");
  if (!bot || !chat || !body) return;

  document.querySelectorAll("#vn-log-tabs .filter-chip").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.logTab === vnState.logTab);
  });

  const userName = persona?.name || "User";
  const renderMd = vnState.ctx.renderMarkdown;
  body.innerHTML = "";

  if (vnState.logTab === "current") {
    const lastMsg = chat.messages[chat.messages.length - 1];
    if (!lastMsg) {
      body.innerHTML = `<div class="hint">No messages yet.</div>`;
      return;
    }
    const raw = lastMsg.swipes?.[lastMsg.activeSwipe] || "";
    const sender = lastMsg.role === "assistant" ? bot.name : userName;
    body.innerHTML = `
      <div class="vn-log-entry">
        <div class="vn-log-sender">${escapeHtml(sender)}</div>
        <div class="vn-log-content">${renderMd(raw, bot.name, userName)}</div>
      </div>
    `;
  } else {
    const recent = chat.messages.slice(-25);
    for (const msg of recent) {
      const raw = msg.swipes?.[msg.activeSwipe] || "";
      const sender = msg.role === "assistant" ? bot.name : userName;
      const item = document.createElement("div");
      item.className = `vn-log-entry ${msg.role === "user" ? "is-user" : ""}`;
      item.innerHTML = `
        <div class="vn-log-sender">${escapeHtml(sender)}</div>
        <div class="vn-log-content">${renderMd(raw, bot.name, userName)}</div>
      `;
      body.appendChild(item);
    }
    body.scrollTop = body.scrollHeight;
  }
}

// --- INIT & EVENT BINDING ---

export function initVn(ctx) {
  vnState.ctx = ctx;

  // Click dialogue box -> finish typing or advance to next beat
  $("vn-dialogue-box").addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    advanceBeat();
  });

  $("btn-vn-prev-beat").onclick = stepBackBeat;
  $("btn-vn-next-beat").onclick = advanceBeat;

  // Top Stage Buttons: Background & Sprites
  $("btn-vn-bg").onclick = openBgModal;
  $("btn-vn-sprites").onclick = openSpritesModal;

  // Background upload
  $("btn-vn-upload-bg").onclick = () => $("vn-bg-file-input").click();
  $("vn-bg-file-input").onchange = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    const bot = ctx.getActiveBot();
    const chat = ctx.getActiveChat();
    if (!bot || files.length === 0) return;

    const existing = [...getBotBackgrounds(bot.id)];
    let addedId = "";

    for (const file of files) {
      try {
        const dataUrl = await compressVnImage(file, {
          maxDim: 1600,
          preserveAlpha: false,
          quality: 0.84,
        });
        const newBg = {
          id: uid("bg"),
          label: labelFromFilename(file.name) || "Background",
          dataUrl,
        };
        existing.push(newBg);
        addedId = newBg.id;
      } catch {
        ctx.showToast(`Could not process ${file.name}`);
      }
    }

    if (addedId) {
      const key = `bgs:${bot.id}`;
      const saved = await saveVnAsset({ key, items: existing });
      vnState.assets.set(key, saved);
      if (chat) {
        if (!chat.settings) chat.settings = {};
        chat.settings.vnBackgroundId = addedId;
        await saveChat(chat);
      }
      renderStageBackground();
      renderBgModalGrid();
      ctx.showToast("Background added & applied");
    }
  };

  // Character sprite upload (Face 1, Face 2, or Transparent Full Body)
  $("vn-sprites-show-all").onchange = (e) => {
    vnState.showAllLoreSprites = e.target.checked;
    renderSpritesModalList();
  };

  $("vn-sprite-file-input").onchange = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    const pending = vnState.pendingUpload;
    vnState.pendingUpload = null;
    if (!file || !pending) return;

    const isFull = pending.slot === "fullBody";
    try {
      const dataUrl = await compressVnImage(file, {
        maxDim: isFull ? 1080 : 720,
        preserveAlpha: isFull,
        quality: 0.86,
      });
      const key = `char:${pending.ownerKey}`;
      const nextRec = {
        key,
        ...getCharSprites(pending.ownerKey),
        [pending.slot]: dataUrl,
      };
      const saved = await saveVnAsset(nextRec);
      vnState.assets.set(key, saved);
      renderSpritesModalList();
      if (vnState.active) {
        vnState.displayedSpeakerKey = null;
        const cur = vnState.beats[vnState.beatIndex];
        renderStageCharacters(cur?.kind === "dialogue" ? cur.speakerKey : null);
        updateSpeakerPortrait(cur);
      }
      ctx.showToast("Sprite saved");
    } catch {
      ctx.showToast("Failed to process sprite image");
    }
  };

  // Auto-Voice Toggle
  $("btn-vn-autovoice").onclick = async () => {
    const settings = ctx.getSettings();
    const nextVal = settings.vnAutoVoice === false;
    await ctx.updateSettings({ vnAutoVoice: nextVal });
    if (!nextVal) {
      stopActiveAudio();
      vnState.voiceStatus = "idle";
    }
    updateVnVoiceUi();
    ctx.showToast(nextVal ? "VN Auto-Voice ON" : "VN Auto-Voice OFF");
  };

  // Replay / Stop Current Beat Voice
  $("btn-vn-replay-voice").onclick = () => {
    if (vnState.voiceStatus === "playing" || vnState.voiceStatus === "loading") {
      stopActiveAudio();
      vnState.voiceStatus = "idle";
      updateVnVoiceUi();
    } else {
      triggerBeatVoice(vnState.beatIndex, { manualReplay: true });
    }
  };

  // SFX Toggle (Freesound API v2)
  $("btn-vn-sfx").onclick = async () => {
    const settings = ctx.getSettings();
    const nextVal = settings.vnSfxEnabled === false;
    await ctx.updateSettings({ vnSfxEnabled: nextVal });
    if (!nextVal) {
      stopActiveSfx();
      vnState.sfxStatus = "idle";
      vnState.sfxMeta = null;
      updateVnSfxUi();
      ctx.showToast("VN SFX OFF");
      return;
    }

    updateVnSfxUi();
    if (!settings.freesoundApiKey?.trim()) {
      ctx.showToast("SFX ON — add your Freesound API key in API & Backup Settings");
      return;
    }
    ctx.showToast("VN SFX ON");
    if (vnState.active && !vnState.isLoadingReply) {
      await syncVnFromApp({ forceReload: false, autoPlayVoice: false, autoPlaySfx: true });
    }
  };

  // Subtle SFX Feedback Pill (Click to Replay / Stop)
  $("btn-vn-sfx-pill").onclick = () => {
    if (isSfxPlaying() || vnState.sfxStatus === "loading") {
      stopActiveSfx();
      vnState.sfxStatus = "idle";
      updateVnSfxUi();
    } else {
      triggerBeatSfx(vnState.beatIndex, { manualReplay: true });
    }
  };

  // Reroll SFX Clip & Save Preference for this Cue
  $("btn-vn-sfx-reroll").onclick = async () => {
    const settings = ctx.getSettings();
    const beat = vnState.beats[vnState.beatIndex];
    if (!beat?.sfxQuery || !settings?.freesoundApiKey?.trim()) return;

    vnState.sfxRunId++;
    const runId = vnState.sfxRunId;

    const result = await rerollBeatSfx({
      query: beat.sfxQuery,
      apiKey: settings.freesoundApiKey,
      volume: settings.vnSfxVolume ?? 0.6,
      currentUrl: vnState.sfxMeta?.url || "",
      onStatusChange: (status, meta) => {
        if (runId !== vnState.sfxRunId) return;
        vnState.sfxStatus = status;
        if (meta) vnState.sfxMeta = meta;
        updateVnSfxUi();
      },
    });

    if (result?.clip) {
      ctx.showToast(
        `Saved SFX (${result.index}/${result.total}): ${result.clip.name}`
      );
    } else {
      ctx.showToast("No alternate SFX clips found for this cue");
    }
  };

  // Typewriter Speed Cycle
  $("btn-vn-speed").onclick = async () => {
    const cur = ctx.getSettings()?.vnTextSpeed || "normal";
    const next = SPEED_ORDER[(SPEED_ORDER.indexOf(cur) + 1) % SPEED_ORDER.length];
    await ctx.updateSettings({ vnTextSpeed: next });
    updateVnOptionsBar();
    ctx.showToast(`Text speed: ${next}`);
  };

  // Full Text / Log Modal
  $("btn-vn-full-log").onclick = openFullLogModal;
  document.querySelectorAll("#vn-log-tabs .filter-chip").forEach((btn) => {
    btn.onclick = () => {
      vnState.logTab = btn.dataset.logTab;
      renderFullLogModal();
    };
  });

  // Swipe Controls
  $("btn-vn-swipe").onclick = () => ctx.regenerateLastMessage?.();
  $("btn-vn-swipe-prev").onclick = async () => {
    const chat = ctx.getActiveChat();
    const msg = chat?.messages?.[chat.messages.length - 1];
    if (!msg || msg.activeSwipe <= 0) return;
    stopActiveAudio();
    stopActiveSfx();
    msg.activeSwipe--;
    await saveChat(chat);
    await syncVnFromApp({ forceReload: true, autoPlayVoice: true, autoPlaySfx: true });
  };
  $("btn-vn-swipe-next").onclick = async () => {
    const chat = ctx.getActiveChat();
    const msg = chat?.messages?.[chat.messages.length - 1];
    if (!msg || msg.activeSwipe >= msg.swipes.length - 1) return;
    stopActiveAudio();
    stopActiveSfx();
    msg.activeSwipe++;
    await saveChat(chat);
    await syncVnFromApp({ forceReload: true, autoPlayVoice: true, autoPlaySfx: true });
  };

  // VN Composer Input
  const vnInput = $("vn-chat-input");
  vnInput.addEventListener("input", () => {
    vnInput.style.height = "auto";
    vnInput.style.height = `${Math.min(vnInput.scrollHeight, 120)}px`;
    updateVnOptionsBar();
  });

  vnInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && window.innerWidth > 860) {
      e.preventDefault();
      submitVnInput();
    }
  });

  const submitVnInput = async () => {
    const text = vnInput.value.trim();
    vnInput.value = "";
    vnInput.style.height = "auto";
    updateVnOptionsBar();
    await ctx.sendUserMessage(text);
  };

  $("btn-vn-send").onclick = submitVnInput;
  $("btn-vn-stop").onclick = () => ctx.stopGeneration?.();

  // Backdrop clicks for VN modals
  ["modal-vn-bg", "modal-vn-sprites", "modal-vn-log"].forEach((id) => {
    $(id).addEventListener("click", (e) => {
      if (e.target === $(id)) $(id).classList.add("hidden");
    });
  });

  // Keyboard shortcuts while in VN mode (Desktop)
  document.addEventListener("keydown", (e) => {
    if (!vnState.active) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (document.querySelector(".modal:not(.hidden)")) return;

    if (e.key === " " || e.key === "Enter" || e.key === "ArrowRight") {
      e.preventDefault();
      advanceBeat();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepBackBeat();
    }
  });
}