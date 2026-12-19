import { saveBot } from "./db.js";
import { requestCompletion, replacePlaceholders } from "./api.js";
import { evaluateActiveLore, getLoreTypeLabel } from "./lore.js";
import { getActiveHistorySlice } from "./memory.js";
import { SFX_PALETTE_KEYS, sanitizeSfxCue } from "./sfx.js";

const DEFAULT_FISH_ENDPOINT = "https://api.fish.audio/v1/tts";
const OPENROUTER_TTS_ENDPOINT = "https://openrouter.ai/api/v1/audio/speech";
const MAX_CACHED_CLIPS = 25;

const OPENROUTER_FISH_MODELS = {
  "drama-3": "fish-audio/drama-3",
  "s3-pro": "fish-audio/s3-pro",
  "s3-pro-free": "fish-audio/s3-pro:free",
  "s2.1-pro": "fish-audio/s2.1-pro",
};

function isOpenRouterTts(settings) {
  return (settings?.ttsProvider || "openrouter") === "openrouter";
}

function resolveOpenRouterTtsModel(fishModel) {
  const clean = String(fishModel || "drama-3").trim();
  if (clean.includes("/")) return clean;
  return OPENROUTER_FISH_MODELS[clean] || `fish-audio/${clean}`;
}

export function hasTtsApiKey(settings) {
  return isOpenRouterTts(settings)
    ? Boolean(settings?.apiKey?.trim())
    : Boolean(settings?.fishApiKey?.trim());
}

const $ = (id) => document.getElementById(id);

const ttsState = {
  ctx: null,
  audioEl: null,
  tempStreamUrl: null, // Revoked when a live MSE stream ends or stops
  activeKey: null,     // `${msgId}:${swipeIndex}` or `test:${ownerKey}`
  status: "idle",      // "idle" | "script" | "audio" | "playing"
  turnInfo: "",        // e.g. "2/3" during multi-speaker playback
  abortController: null,
  showAllLore: false,
  cache: new Map(),    // cacheKey -> string[] (array of blobUrls)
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

function revokeUrlList(urls) {
  if (!Array.isArray(urls)) return;
  for (const url of urls) {
    if (url) URL.revokeObjectURL(url);
  }
}

function getCacheEntry(key) {
  if (!ttsState.cache.has(key)) return null;
  const urls = ttsState.cache.get(key);
  ttsState.cache.delete(key);
  ttsState.cache.set(key, urls);
  return urls;
}

function setCacheEntry(key, urls) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [urls].filter(Boolean);
  if (list.length === 0) return;

  if (ttsState.cache.has(key)) {
    revokeUrlList(ttsState.cache.get(key));
    ttsState.cache.delete(key);
  }
  ttsState.cache.set(key, list);
  while (ttsState.cache.size > MAX_CACHED_CLIPS) {
    const oldestKey = ttsState.cache.keys().next().value;
    revokeUrlList(ttsState.cache.get(oldestKey));
    ttsState.cache.delete(oldestKey);
  }
}

function cleanupTempStreamUrl() {
  if (ttsState.tempStreamUrl) {
    URL.revokeObjectURL(ttsState.tempStreamUrl);
    ttsState.tempStreamUrl = null;
  }
}

// Strips trailing lore metadata like "Utsuro — Appearance, Pale Shore Variant & Powers" -> "Utsuro"
export function extractCleanCharacterName(rawName) {
  const raw = String(rawName || "").trim();
  if (!raw) return "";
  const cleaned = raw
    .replace(/^\s*\[[^\]]+\]\s*/, "")
    .replace(/^(character|npc|person)\s*:\s*/i, "")
    .split(/\s*(?:—|–|\s-\s|\||:|\()\s*/)[0]
    .trim();
  return cleaned || raw;
}

// Extracts only spoken dialogue inside "..." or “...”
export function extractSpokenDialogueRegex(resolvedText) {
  if (!resolvedText) return [];
  const matches = [];
  const regex = /"([^"\n]+?)"|“([^”\n]+?)”/g;
  let m;
  while ((m = regex.exec(resolvedText)) !== null) {
    const line = (m[1] ?? m[2] ?? "").trim();
    if (line) matches.push(line);
  }
  return matches;
}

export function getVoicedRoster(bot) {
  const roster = [];
  if (bot?.voiceId?.trim()) {
    const shortName = extractCleanCharacterName(bot.name);
    roster.push({
      id: `bot:${bot.id}`,
      name: shortName,
      fullName: bot.name,
      aliases: [...new Set([shortName, bot.name].filter(Boolean))],
      voiceId: bot.voiceId.trim(),
      isDefault: true,
    });
  }
  for (const piece of bot?.lore || []) {
    if (piece?.voiceId?.trim()) {
      const shortName = extractCleanCharacterName(piece.name);
      const aliases = [
        ...new Set(
          [shortName, piece.name, ...(piece.keywords || [])]
            .map((s) => String(s || "").trim())
            .filter(Boolean)
        ),
      ];
      roster.push({
        id: `lore:${piece.id}`,
        name: shortName,
        fullName: piece.name,
        aliases,
        voiceId: piece.voiceId.trim(),
        isDefault: false,
      });
    }
  }
  return roster;
}

function containsWholeWord(haystack, needle) {
  if (!haystack || !needle || needle.length < 2) return false;
  if (/^[a-z0-9\s'-]+$/i.test(needle)) {
    return new RegExp(`\\b${escapeRegex(needle)}\\b`, "i").test(haystack);
  }
  return haystack.includes(needle);
}

export function matchVoiceIdForSpeaker(speakerName, roster, fallbackVoiceId) {
  const clean = extractCleanCharacterName(speakerName).toLowerCase();
  if (!clean || clean === "default") return fallbackVoiceId;

  // Check dedicated character lore entries before the main scenario/bot card
  const ordered = [
    ...roster.filter((r) => !r.isDefault),
    ...roster.filter((r) => r.isDefault),
  ];

  // 1. Exact clean name match
  for (const r of ordered) {
    if (r.name.toLowerCase() === clean) return r.voiceId;
  }
  // 2. Exact alias or full lore title match
  for (const r of ordered) {
    if (r.aliases.some((a) => a.toLowerCase() === clean)) return r.voiceId;
  }
  // 3. Whole-word match against clean name or first name (e.g., "Akane" <-> "Akane Himawari")
  for (const r of ordered) {
    const rLower = r.name.toLowerCase();
    const firstWord = rLower.split(/\s+/)[0];
    if (
      containsWholeWord(rLower, clean) ||
      containsWholeWord(clean, rLower) ||
      (firstWord.length >= 2 && containsWholeWord(clean, firstWord))
    ) {
      return r.voiceId;
    }
  }
  // 4. Whole-word match against explicit keywords/aliases
  for (const r of ordered) {
    if (r.aliases.some((a) => containsWholeWord(clean, a.toLowerCase()))) {
      return r.voiceId;
    }
  }

  return fallbackVoiceId;
}

function cleanCue(rawCue) {
  return String(rawCue || "")
    .replace(/[\[\]<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
}

function cleanSpokenText(rawLine) {
  return String(rawLine || "")
    .replace(/<\|speaker:\d+\|>/gi, "")
    .replace(/^[“"]+|[”"]+$/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/…/g, "...")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDirectorJson(raw) {
  let cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();

  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence) cleaned = fence[1].trim();

  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Director did not return a JSON array.");
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed)) {
    throw new Error("Director response was not an array.");
  }
  return parsed;
}

async function runDialogueDirector({
  resolvedMessage,
  roster,
  bot,
  settings,
  chat,
  signal,
}) {
  const dedicatedSlug = settings.ttsDirectorModel?.trim();
  const model =
    dedicatedSlug ||
    settings.summaryModel?.trim() ||
    chat?.settings?.modelSlug?.trim() ||
    bot?.modelSlug?.trim() ||
    settings.chatModel?.trim();

  if (!settings.apiKey?.trim() || !model) {
    return null;
  }

  const loreRoster = roster.filter((r) => !r.isDefault);
  const botEntry = roster.find((r) => r.isDefault);
  const castNames = (loreRoster.length > 0 ? loreRoster : roster).map((r) => r.name);
  if (
    loreRoster.length > 0 &&
    botEntry &&
    !castNames.some((n) => n.toLowerCase() === botEntry.name.toLowerCase())
  ) {
    castNames.push(botEntry.name);
  }

  const castLine =
    castNames.length > 0
      ? `Voiced characters: ${castNames.join(", ")}.`
      : `Main speaker: ${extractCleanCharacterName(bot.name)}.`;

  const messages = [
    {
      role: "system",
      content:
        `Extract ONLY spoken dialogue (lines in quotes) from this roleplay message for Fish Audio TTS.\n` +
        `${castLine}\n` +
        `Rules:\n` +
        `- Identify WHO speaks each quoted line from surrounding narration, action beats, and dialogue tags.\n` +
        `- Use the exact character name from the list above for "speaker" (use "default" ONLY if the speaker is not in the list).\n` +
        `- Keep lines in exact chronological order. When different characters speak in the same message, attribute each line to its actual speaker.\n` +
        `- Never include narration or unspoken inner thoughts.\n` +
        `- Put 1-4 grounded tone words in "cue" from surrounding actions (or "" if neutral).\n` +
        `Return ONLY a JSON array:\n` +
        `[{"speaker":"exact name or default","cue":"tone words or empty","text":"exact spoken words"}]`,
    },
    {
      role: "user",
      content: resolvedMessage,
    },
  ];

  // Skip DeepInfra provider lock so fast utility models (Gemini Flash-Lite, DeepSeek, etc.) route freely
  const raw = await requestCompletion({
    apiKey: settings.apiKey,
    model,
    messages,
    temperature: 0.2,
    maxTokens: 1536,
    useProviderOrder: false,
    signal,
  });

  const items = parseDirectorJson(raw);
  const lines = [];
  for (const item of items) {
    const text = cleanSpokenText(item?.text);
    if (!text) continue;
    lines.push({
      speaker: String(item?.speaker || "default").trim(),
      cue: cleanCue(item?.cue),
      text,
    });
  }
  return lines.length > 0 ? lines : null;
}

// Groups consecutive lines spoken by the same voiceId into isolated single-speaker turns
function groupTurnsByVoice(directedLines, roster, fallbackVoiceId) {
  const turns = [];
  for (const line of directedLines) {
    const voiceId = matchVoiceIdForSpeaker(line.speaker, roster, fallbackVoiceId);
    const prev = turns[turns.length - 1];
    if (prev && prev.voiceId === voiceId) {
      prev.lines.push({ cue: line.cue, text: line.text });
    } else {
      turns.push({
        voiceId,
        speaker: line.speaker,
        lines: [{ cue: line.cue, text: line.text }],
      });
    }
  }
  return turns;
}

function buildSingleTurnFishPayload(turn) {
  const script = turn.lines
    .map((l) => (l.cue ? `[${l.cue}] ${l.text}` : l.text))
    .join("\n");

  return {
    text: script,
    reference_id: turn.voiceId,
    format: "mp3",
    latency: "normal",
    normalize: true,
  };
}

async function requestFishAudioResponse({ settings, payload, signal }) {
  const fishModel = settings?.fishModel?.trim() || "drama-3";

  if (isOpenRouterTts(settings)) {
    const apiKey = settings?.apiKey?.trim();
    if (!apiKey) {
      throw new Error("Missing OpenRouter API Key. Add it in API & Backup Settings.");
    }

    const orBody = {
      model: resolveOpenRouterTtsModel(fishModel),
      input: payload.text,
      response_format: "mp3",
    };
    if (payload.reference_id?.trim()) {
      orBody.voice = payload.reference_id.trim();
    }

    let res;
    try {
      res = await fetch(OPENROUTER_TTS_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": window.location.origin,
          "X-Title": "Monolith RP",
        },
        body: JSON.stringify(orBody),
        signal,
      });
    } catch (err) {
      if (err.name === "AbortError") throw err;
      throw new Error(`OpenRouter TTS connection failed: ${err.message}`);
    }

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        detail = errJson.error?.message || errJson.message || errJson.detail || detail;
      } catch (_) {
        try {
          const txt = await res.text();
          if (txt) detail = txt.slice(0, 140);
        } catch (_) {}
      }
      throw new Error(`OpenRouter TTS Error: ${detail}`);
    }

    return res;
  }

  // Direct Fish Audio / Cloudflare Worker Proxy path
  const apiKey = settings?.fishApiKey?.trim();
  if (!apiKey) {
    throw new Error("Missing Fish Audio API Key. Add it in API & Backup Settings.");
  }

  const endpoint = settings?.fishProxyUrl?.trim() || DEFAULT_FISH_ENDPOINT;

  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        model: fishModel,
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    if (!settings?.fishProxyUrl?.trim()) {
      throw new Error(
        "Fish Audio blocked direct browser CORS. Deploy the Cloudflare Worker relay or switch TTS Provider to OpenRouter."
      );
    }
    throw new Error(`Fish Audio connection failed: ${err.message}`);
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errJson = await res.json();
      detail = errJson.error?.message || errJson.message || errJson.detail || errJson.error || detail;
    } catch (_) {
      try {
        const txt = await res.text();
        if (txt) detail = txt.slice(0, 140);
      } catch (_) {}
    }
    throw new Error(`Fish Audio Error: ${detail}`);
  }

  return res;
}

async function fetchFishAudioBlob({ settings, payload, signal }) {
  const res = await requestFishAudioResponse({ settings, payload, signal });
  const blob = await res.blob();
  if (!blob || blob.size === 0) {
    throw new Error("Fish Audio returned empty audio.");
  }
  return URL.createObjectURL(blob);
}

function playAudioTurnOnElement(audio, url, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve();
      return;
    }

    const cleanup = () => {
      audio.onended = null;
      audio.onerror = null;
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      cleanup();
      audio.pause();
      resolve();
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    audio.onended = () => {
      cleanup();
      resolve();
    };

    audio.onerror = () => {
      cleanup();
      reject(new Error("Audio playback error"));
    };

    audio.src = url;
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err) => {
        cleanup();
        if (err.name === "AbortError") {
          resolve();
        } else {
          reject(err);
        }
      });
    }
  });
}

// Multi-speaker playback: sends isolated single-speaker requests per turn to prevent Fish Audio voice bleed
async function playMultiTurnFishAudio({
  settings,
  turns,
  activeKey,
  cacheKey,
  signal,
  audio,
}) {
  const generatedUrls = new Array(turns.length).fill(null);

  // Sequential background prefetch: 1 request in flight at a time (safe for s3-pro-free),
  // downloading Turn N+1 while Turn N is already speaking aloud.
  let chain = Promise.resolve();
  const turnPromises = turns.map((turn, idx) => {
    const p = chain.then(async () => {
      if (signal.aborted) return null;
      const payload = buildSingleTurnFishPayload(turn);
      const url = await fetchFishAudioBlob({ settings, payload, signal });
      if (signal.aborted) {
        URL.revokeObjectURL(url);
        return null;
      }
      generatedUrls[idx] = url;
      return url;
    });
    chain = p.catch(() => {});
    return p;
  });

  ttsState.audioEl = audio;
  let committedToCache = false;

  try {
    for (let i = 0; i < turns.length; i++) {
      if (signal.aborted || ttsState.activeKey !== activeKey) return;

      if (!generatedUrls[i]) {
        ttsState.status = "audio";
        ttsState.turnInfo = `${i + 1}/${turns.length}`;
        refreshTtsButtons();
      }

      const url = await turnPromises[i];
      if (!url || signal.aborted || ttsState.activeKey !== activeKey) return;

      ttsState.status = "playing";
      ttsState.turnInfo = `${i + 1}/${turns.length}`;
      refreshTtsButtons();

      await playAudioTurnOnElement(audio, url, signal);
    }

    if (!signal.aborted && generatedUrls.every(Boolean)) {
      setCacheEntry(cacheKey, generatedUrls);
      committedToCache = true;
    }
  } finally {
    if (!committedToCache) {
      await Promise.allSettled(turnPromises);
      revokeUrlList(generatedUrls);
    }
  }

  if (!signal.aborted && ttsState.activeKey === activeKey) {
    ttsState.abortController = null;
    ttsState.audioEl = null;
    ttsState.activeKey = null;
    ttsState.status = "idle";
    ttsState.turnInfo = "";
    refreshTtsButtons();
  }
}

// Single-speaker live MSE streaming path (with Blob fallback for Safari/iOS)
async function streamAndPlayFishAudio({
  settings,
  payload,
  activeKey,
  cacheKey,
  signal,
  audio,
}) {
  const res = await requestFishAudioResponse({ settings, payload, signal });

  const canStreamMse =
    Boolean(res.body) &&
    typeof MediaSource !== "undefined" &&
    MediaSource.isTypeSupported("audio/mpeg");

  if (!canStreamMse) {
    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error("Fish Audio returned empty audio.");
    }
    const blobUrl = URL.createObjectURL(blob);
    setCacheEntry(cacheKey, [blobUrl]);
    if (!signal.aborted && ttsState.activeKey === activeKey) {
      await playCachedEntry([blobUrl], activeKey, audio);
    }
    return;
  }

  const mediaSource = new MediaSource();
  const streamUrl = URL.createObjectURL(mediaSource);
  audio.src = streamUrl;
  audio.load();

  ttsState.audioEl = audio;
  ttsState.tempStreamUrl = streamUrl;

  const reader = res.body.getReader();
  const allChunks = [];
  const appendQueue = [];
  let sourceBuffer = null;
  let streamFinished = false;
  let playbackStarted = false;

  const finishPlayback = () => {
    if (ttsState.audioEl === audio) {
      cleanupTempStreamUrl();
      ttsState.audioEl = null;
      ttsState.activeKey = null;
      ttsState.status = "idle";
      ttsState.turnInfo = "";
      refreshTtsButtons();
    }
  };

  audio.onended = finishPlayback;
  audio.onerror = () => {
    if (ttsState.audioEl === audio) {
      finishPlayback();
      ttsState.ctx?.showToast("Audio playback error");
    }
  };

  const pumpQueue = () => {
    if (signal.aborted || !sourceBuffer || mediaSource.readyState !== "open") return;
    if (sourceBuffer.updating) return;

    if (appendQueue.length > 0) {
      const nextChunk = appendQueue.shift();
      try {
        sourceBuffer.appendBuffer(nextChunk);
      } catch (err) {
        console.warn("MSE appendBuffer error:", err);
      }
    } else if (streamFinished) {
      try {
        mediaSource.endOfStream();
      } catch (_) {}
    }
  };

  await new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });

    mediaSource.addEventListener(
      "sourceopen",
      () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve();
          return;
        }
        try {
          sourceBuffer = mediaSource.addSourceBuffer("audio/mpeg");
          sourceBuffer.addEventListener("updateend", () => {
            if (!playbackStarted && !signal.aborted && ttsState.audioEl === audio) {
              playbackStarted = true;
              ttsState.status = "playing";
              ttsState.turnInfo = "";
              refreshTtsButtons();
              audio.play().catch((playErr) => {
                if (playErr.name === "AbortError") return;
                if (playErr.name === "NotAllowedError") {
                  ttsState.ctx?.showToast("Audio ready — tap 🔊 Voice once more to play");
                } else {
                  ttsState.ctx?.showToast(`Playback error: ${playErr.message}`);
                }
                if (ttsState.audioEl === audio) {
                  ttsState.status = "idle";
                  ttsState.activeKey = null;
                  ttsState.turnInfo = "";
                  refreshTtsButtons();
                }
              });
            }
            pumpQueue();
          });
          resolve();
        } catch (err) {
          reject(err);
        }
      },
      { once: true }
    );
  });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) {
        try {
          await reader.cancel();
        } catch (_) {}
        return;
      }
      if (done) break;
      if (value && value.byteLength > 0) {
        allChunks.push(value);
        appendQueue.push(value);
        pumpQueue();
      }
    }
  } catch (readErr) {
    try {
      await reader.cancel();
    } catch (_) {}
    throw readErr;
  }

  if (allChunks.length === 0) {
    throw new Error("Fish Audio returned empty audio.");
  }

  streamFinished = true;
  pumpQueue();

  const fullBlob = new Blob(allChunks, { type: "audio/mpeg" });
  setCacheEntry(cacheKey, [URL.createObjectURL(fullBlob)]);
  ttsState.abortController = null;
}

// --- PLAYBACK STATE & UI SYNC ---

export function getTtsButtonState(msgId, swipeIndex) {
  const key = `${msgId}:${swipeIndex}`;
  if (ttsState.activeKey !== key) return "idle";
  return ttsState.status;
}

export function refreshTtsButtons() {
  document.querySelectorAll(".msg-tts-btn").forEach((btn) => {
    const key = btn.dataset.ttsKey;
    const isThis = key && key === ttsState.activeKey;
    const st = isThis ? ttsState.status : "idle";
    const turnSuffix = isThis && ttsState.turnInfo ? ` (${ttsState.turnInfo})` : "";
    const isBusy = st === "script" || st === "audio";

    btn.classList.toggle("is-loading", isBusy);
    btn.classList.toggle("is-playing", st === "playing");

    if (st === "script") {
      btn.textContent = "⏳ Script...";
      btn.title = "Extracting dialogue & speakers — click to cancel";
    } else if (st === "audio") {
      btn.textContent = `⏳ Audio${turnSuffix}...`;
      btn.title = "Generating audio from Fish Audio — click to cancel";
    } else if (st === "playing") {
      btn.textContent = `⏹ Stop${turnSuffix}`;
      btn.title = "Stop audio playback";
    } else {
      btn.textContent = "🔊 Voice";
      btn.title = "Play spoken dialogue (Fish Audio)";
    }
  });

  document.querySelectorAll(".voice-test-btn").forEach((btn) => {
    const key = btn.dataset.ttsKey;
    const isThis = key && key === ttsState.activeKey;
    const st = isThis ? ttsState.status : "idle";
    const isBusy = st === "script" || st === "audio";

    btn.classList.toggle("is-loading", isBusy);
    btn.classList.toggle("is-playing", st === "playing");

    if (isBusy) btn.textContent = "⏳";
    else if (st === "playing") btn.textContent = "⏹";
    else btn.textContent = "▶ Test";
  });
}

export function stopActiveAudio() {
  if (ttsState.abortController) {
    ttsState.abortController.abort();
    ttsState.abortController = null;
  }
  if (ttsState.audioEl) {
    ttsState.audioEl.onended = null;
    ttsState.audioEl.onerror = null;
    ttsState.audioEl.pause();
    ttsState.audioEl.removeAttribute("src");
    ttsState.audioEl.load();
    ttsState.audioEl = null;
  }
  cleanupTempStreamUrl();
  ttsState.activeKey = null;
  ttsState.status = "idle";
  ttsState.turnInfo = "";
  refreshTtsButtons();
}

async function playCachedEntry(urls, activeKey, audio) {
  const controller = new AbortController();
  ttsState.abortController = controller;
  ttsState.audioEl = audio;
  ttsState.activeKey = activeKey;
  ttsState.status = "playing";

  try {
    for (let i = 0; i < urls.length; i++) {
      if (controller.signal.aborted || ttsState.activeKey !== activeKey) return;
      ttsState.turnInfo = urls.length > 1 ? `${i + 1}/${urls.length}` : "";
      refreshTtsButtons();
      await playAudioTurnOnElement(audio, urls[i], controller.signal);
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      ttsState.ctx?.showToast(`Playback blocked: ${err.message}`);
    }
  } finally {
    if (ttsState.activeKey === activeKey) {
      ttsState.abortController = null;
      ttsState.audioEl = null;
      ttsState.activeKey = null;
      ttsState.status = "idle";
      ttsState.turnInfo = "";
      refreshTtsButtons();
    }
  }
}

export async function toggleMessageVoice(msg) {
  const ctx = ttsState.ctx;
  if (!ctx || !msg) return;

  const activeKey = `${msg.id}:${msg.activeSwipe}`;

  if (ttsState.activeKey === activeKey) {
    stopActiveAudio();
    return;
  }

  stopActiveAudio();

  const bot = ctx.getActiveBot();
  const chat = ctx.getActiveChat();
  const persona = ctx.getActivePersona();
  const settings = ctx.getSettings();
  if (!bot || !settings) return;

  if (!hasTtsApiKey(settings)) {
    ctx.showToast(
      isOpenRouterTts(settings)
        ? "Add your OpenRouter API Key in API & Backup Settings first"
        : "Add your Fish Audio API Key in API & Backup Settings first"
    );
    return;
  }

  const roster = getVoicedRoster(bot);
  if (roster.length === 0 && !isOpenRouterTts(settings)) {
    ctx.showToast("Assign at least one Voice ID in Voices (header button) first");
    openVoicesModal();
    return;
  }

  const rawText = msg.swipes?.[msg.activeSwipe] || "";
  const resolved = replacePlaceholders(rawText, bot.name, persona?.name || "User").trim();
  const regexLines = extractSpokenDialogueRegex(resolved);

  if (regexLines.length === 0) {
    ctx.showToast('No spoken dialogue ("quotes") found in this message');
    return;
  }

  const fallbackVoiceId = bot.voiceId?.trim() || roster[0]?.voiceId || "";
  const providerTag = isOpenRouterTts(settings) ? "or" : "fish";
  const fishModel = settings.fishModel?.trim() || "drama-3";
  const useDirector = settings.ttsUseDirector !== false;
  const rosterSig = roster.map((r) => `${r.name}=${r.voiceId}`).join("|");
  const cacheKey = `${activeKey}:${providerTag}:${fishModel}:${useDirector ? "dir" : "re"}:${simpleHash(
    `${resolved}||${rosterSig}`
  )}`;

  // Create one Audio element synchronously on user tap and reuse it across turns for mobile safety
  const audio = new Audio();

  const cachedUrls = getCacheEntry(cacheKey);
  if (cachedUrls) {
    await playCachedEntry(cachedUrls, activeKey, audio);
    return;
  }

  const controller = new AbortController();
  ttsState.abortController = controller;
  ttsState.activeKey = activeKey;
  ttsState.turnInfo = "";
  ttsState.status = useDirector && settings.apiKey?.trim() ? "script" : "audio";
  refreshTtsButtons();

  try {
    let directedLines = null;

    if (useDirector && settings.apiKey?.trim()) {
      try {
        directedLines = await runDialogueDirector({
          resolvedMessage: resolved,
          roster,
          bot,
          settings,
          chat,
          signal: controller.signal,
        });
      } catch (dirErr) {
        if (dirErr.name === "AbortError") throw dirErr;
        console.warn("TTS Director fallback to regex:", dirErr);
      }
    }

    if (controller.signal.aborted) return;

    if (!directedLines || directedLines.length === 0) {
      directedLines = regexLines.map((text) => ({
        speaker: "default",
        cue: "",
        text,
      }));
    }

    const turns = groupTurnsByVoice(directedLines, roster, fallbackVoiceId);
    console.debug("[Monolith TTS] Speaker turns:", turns);

    ttsState.status = "audio";
    ttsState.turnInfo = turns.length > 1 ? `1/${turns.length}` : "";
    refreshTtsButtons();

    if (turns.length === 1) {
      await streamAndPlayFishAudio({
        settings,
        payload: buildSingleTurnFishPayload(turns[0]),
        activeKey,
        cacheKey,
        signal: controller.signal,
        audio,
      });
    } else {
      await playMultiTurnFishAudio({
        settings,
        turns,
        activeKey,
        cacheKey,
        signal: controller.signal,
        audio,
      });
    }
  } catch (err) {
    ttsState.abortController = null;
    if (err.name === "AbortError") {
      ctx.showToast("Voice generation cancelled");
    } else {
      ctx.showToast(err.message || "Voice generation failed");
    }
    stopActiveAudio();
  }
}

async function testSingleVoice(ownerKey, voiceId, charName) {
  const ctx = ttsState.ctx;
  const settings = ctx?.getSettings();
  const cleanId = String(voiceId || "").trim();
  const testKey = `test:${ownerKey}`;

  if (ttsState.activeKey === testKey) {
    stopActiveAudio();
    return;
  }

  stopActiveAudio();

  if (!hasTtsApiKey(settings)) {
    ctx?.showToast(
      isOpenRouterTts(settings)
        ? "Add your OpenRouter API Key in API & Backup Settings first"
        : "Add your Fish Audio API Key in API & Backup Settings first"
    );
    return;
  }
  if (!cleanId && !isOpenRouterTts(settings)) {
    ctx?.showToast("Paste a Fish Audio Voice ID first");
    return;
  }

  const audio = new Audio();
  const providerTag = isOpenRouterTts(settings) ? "or" : "fish";
  const fishModel = settings.fishModel?.trim() || "drama-3";
  const cacheKey = `test:${providerTag}:${fishModel}:${cleanId || "default"}`;
  const cachedUrls = getCacheEntry(cacheKey);
  if (cachedUrls) {
    await playCachedEntry(cachedUrls, testKey, audio);
    return;
  }

  const controller = new AbortController();
  ttsState.abortController = controller;
  ttsState.activeKey = testKey;
  ttsState.turnInfo = "";
  ttsState.status = "audio";
  refreshTtsButtons();

  try {
    await streamAndPlayFishAudio({
      settings,
      payload: {
        text: `[calm, natural] Voice check ready.`,
        reference_id: cleanId,
        format: "mp3",
        latency: "balanced",
      },
      activeKey: testKey,
      cacheKey,
      signal: controller.signal,
      audio,
    });
  } catch (err) {
    ttsState.abortController = null;
    if (err.name !== "AbortError") {
      ctx?.showToast(err.message || `Test failed for ${charName}`);
    }
    stopActiveAudio();
  }
}

// --- VN MODE HELPERS (DIRECTOR, AUTO-VOICE & BACKGROUND PREFETCH) ---

const vnPrefetchInFlight = new Map(); // cacheKey -> Promise<string|null>

export async function analyzeDialogueForVn({
  resolvedMessage,
  castNames,
  bot,
  chat,
  settings,
  signal,
}) {
  const pseudoRoster = (castNames || []).map((name, idx) => ({
    id: `vn:${idx}`,
    name,
    voiceId: "vn",
    isDefault: false,
  }));
  return runDialogueDirector({
    resolvedMessage,
    roster: pseudoRoster,
    bot,
    settings,
    chat,
    signal,
  });
}

// Single-pass VN Scene Director: assigns speaker + tone cue on DIALOGUE beats
// and selective 2-3 word Freesound SFX queries on ACTION beats before Beat 1 opens.
export async function analyzeSceneForVn({
  beats,
  castNames,
  bot,
  chat,
  settings,
  includeSfx = false,
  signal,
}) {
  const dedicatedSlug = settings?.ttsDirectorModel?.trim();
  const model =
    dedicatedSlug ||
    settings?.summaryModel?.trim() ||
    chat?.settings?.modelSlug?.trim() ||
    bot?.modelSlug?.trim() ||
    settings?.chatModel?.trim();

  if (!settings?.apiKey?.trim() || !model || !Array.isArray(beats) || beats.length === 0) {
    return null;
  }

  const hasDialogue = beats.some((b) => b.kind === "dialogue");
  const hasAction = beats.some((b) => b.kind === "action");
  if (!hasDialogue && !(includeSfx && hasAction)) return null;

  const castLine =
    castNames?.length > 0
      ? `Cast names: ${castNames.join(", ")}.`
      : `Main speaker: ${extractCleanCharacterName(bot.name)}.`;

  const numberedBeats = beats
    .map((b, idx) => `[${idx}] ${b.kind.toUpperCase()}: ${b.text}`)
    .join("\n");

  const rules = [
    `Analyze these numbered visual novel beats in exact chronological order.`,
    castLine,
    `Rules:`,
  ];

  if (hasDialogue) {
    rules.push(
      `- For every DIALOGUE beat: identify WHO speaks using the exact cast name above ("default" ONLY if unlisted), and put 1-4 grounded vocal tone words in "cue" (or "" if neutral).`
    );
  }

  if (includeSfx && hasAction) {
    rules.push(
      `- For every ACTION beat: ONLY if a clear, concrete audible physical sound actually occurs, set "sfx" to the closest matching key from this curated palette: ${SFX_PALETTE_KEYS.join(", ")}.`
    );
    rules.push(
      `- ONLY if a loud, concrete physical sound occurs that genuinely has no close match in the palette above, write a simple 2-word physical foley query (e.g., "zipper pull", "camera shutter").`
    );
    rules.push(
      `- CRITICAL: Output "sfx": "" for silence, quiet moments, stares, glances, facial expressions, inner thoughts, posture shifts, or abstract mood. NEVER output words like "silent", "silence", "quiet", "stillness", "stare", or poetic adjectives.`
    );
  }

  const schemaExample = includeSfx
    ? `[{"i":0,"sfx":"door_slam"},{"i":1,"speaker":"Exact Name","cue":"tense, hushed"}]`
    : `[{"i":1,"speaker":"Exact Name","cue":"tense, hushed"}]`;

  rules.push(`Return ONLY a JSON array containing one object per annotated beat:`);
  rules.push(schemaExample);

  const messages = [
    { role: "system", content: rules.join("\n") },
    { role: "user", content: numberedBeats },
  ];

  const raw = await requestCompletion({
    apiKey: settings.apiKey,
    model,
    messages,
    temperature: 0.2,
    maxTokens: 2048,
    useProviderOrder: false,
    signal,
  });

  const items = parseDirectorJson(raw);
  const byIndex = new Map();

  for (const item of items) {
    const idx = Number(item?.i);
    if (!Number.isInteger(idx) || idx < 0 || idx >= beats.length) continue;
    byIndex.set(idx, {
      speaker: String(item?.speaker || "").trim(),
      cue: cleanCue(item?.cue),
      sfx: sanitizeSfxCue(item?.sfx),
    });
  }

  return byIndex;
}

export async function prefetchVnBeatAudio({ cacheKey, voiceId, cue, text, settings }) {
  const cleanText = cleanSpokenText(text);
  if (!cleanText || !hasTtsApiKey(settings)) return null;
  if (!voiceId && !isOpenRouterTts(settings)) return null;

  const cached = getCacheEntry(cacheKey);
  if (cached?.[0]) return cached[0];
  if (vnPrefetchInFlight.has(cacheKey)) return vnPrefetchInFlight.get(cacheKey);

  const payload = buildSingleTurnFishPayload({
    voiceId,
    lines: [{ cue: cleanCue(cue), text: cleanText }],
  });

  const promise = fetchFishAudioBlob({ settings, payload })
    .then((url) => {
      setCacheEntry(cacheKey, [url]);
      return url;
    })
    .catch(() => null)
    .finally(() => {
      vnPrefetchInFlight.delete(cacheKey);
    });

  vnPrefetchInFlight.set(cacheKey, promise);
  return promise;
}

export async function playVnBeatAudio({
  cacheKey,
  voiceId,
  cue,
  text,
  settings,
  onStatusChange,
}) {
  const cleanText = cleanSpokenText(text);
  if (!cleanText || !hasTtsApiKey(settings)) return false;
  if (!voiceId && !isOpenRouterTts(settings)) return false;

  stopActiveAudio();

  const controller = new AbortController();
  const activeKey = `vn:${cacheKey}`;
  const audio = new Audio();
  ttsState.abortController = controller;
  ttsState.activeKey = activeKey;
  ttsState.audioEl = audio;
  ttsState.turnInfo = "";

  try {
    let url = getCacheEntry(cacheKey)?.[0] || null;

    if (!url && vnPrefetchInFlight.has(cacheKey)) {
      ttsState.status = "audio";
      onStatusChange?.("loading");
      url = await vnPrefetchInFlight.get(cacheKey);
    }

    if (controller.signal.aborted || ttsState.activeKey !== activeKey) return false;

    if (!url) {
      ttsState.status = "audio";
      onStatusChange?.("loading");
      const payload = buildSingleTurnFishPayload({
        voiceId,
        lines: [{ cue: cleanCue(cue), text: cleanText }],
      });
      url = await fetchFishAudioBlob({ settings, payload, signal: controller.signal });
      if (controller.signal.aborted || ttsState.activeKey !== activeKey) {
        URL.revokeObjectURL(url);
        return false;
      }
      setCacheEntry(cacheKey, [url]);
    }

    ttsState.status = "playing";
    onStatusChange?.("playing");
    await playAudioTurnOnElement(audio, url, controller.signal);
    return true;
  } catch (err) {
    if (err.name !== "AbortError") {
      ttsState.ctx?.showToast(err.message || "Voice playback failed");
    }
    return false;
  } finally {
    if (ttsState.activeKey === activeKey) {
      ttsState.abortController = null;
      ttsState.audioEl = null;
      ttsState.activeKey = null;
      ttsState.status = "idle";
      ttsState.turnInfo = "";
      onStatusChange?.("idle");
    }
  }
}

// --- VOICE CAST MANAGER MODAL ---

export function openVoicesModal() {
  const bot = ttsState.ctx?.getActiveBot();
  if (!bot) return;

  $("modal-voices-title").textContent = `${bot.name} — Character Voices`;
  $("voices-show-all-lore").checked = ttsState.showAllLore;
  renderVoicesModalList();
  $("modal-voices").classList.remove("hidden");
}

function renderVoicesModalList() {
  const bot = ttsState.ctx?.getActiveBot();
  const chat = ttsState.ctx?.getActiveChat();
  const listEl = $("voices-cast-list");
  if (!bot || !listEl) return;

  const evaluated = evaluateActiveLore(bot, chat, getActiveHistorySlice(chat));
  listEl.innerHTML = "";

  listEl.appendChild(
    buildVoiceRow({
      ownerKey: `bot:${bot.id}`,
      name: bot.name,
      badge: "Default / Solo",
      isScene: true,
      voiceId: bot.voiceId || "",
      inputAttr: { kind: "bot", id: bot.id },
    })
  );

  const loreEntries = evaluated
    .filter((item) => {
      const hasVoice = Boolean(item.piece.voiceId?.trim());
      return item.piece.type === "character" || hasVoice || ttsState.showAllLore;
    })
    .sort((a, b) => Number(b.active) - Number(a.active));

  if (loreEntries.length > 0) {
    const label = document.createElement("div");
    label.className = "voices-section-label";
    label.textContent = "Ensemble Cast (Lorebook)";
    listEl.appendChild(label);

    for (const item of loreEntries) {
      const p = item.piece;
      listEl.appendChild(
        buildVoiceRow({
          ownerKey: `lore:${p.id}`,
          name: p.name,
          badge: item.active ? "In Scene" : getLoreTypeLabel(p.type),
          isScene: item.active,
          voiceId: p.voiceId || "",
          inputAttr: { kind: "lore", id: p.id },
        })
      );
    }
  } else {
    const emptyHint = document.createElement("div");
    emptyHint.className = "hint";
    emptyHint.style.padding = "6px 2px";
    emptyHint.textContent =
      "No character lore entries on this bot. The Default voice above will be used for all spoken dialogue.";
    listEl.appendChild(emptyHint);
  }

  refreshTtsButtons();
}

function buildVoiceRow({ ownerKey, name, badge, isScene, voiceId, inputAttr }) {
  const row = document.createElement("div");
  row.className = "voice-cast-row";

  const top = document.createElement("div");
  top.className = "voice-cast-top";
  top.innerHTML = `
    <span class="voice-cast-name">${escapeHtml(name)}</span>
    <span class="lore-status-tag ${isScene ? "st-matched" : ""}">${escapeHtml(badge)}</span>
  `;

  const inputRow = document.createElement("div");
  inputRow.className = "voice-cast-controls";

  const input = document.createElement("input");
  input.type = "text";
  input.value = voiceId;
  input.placeholder = "Fish Audio Voice ID (e.g. 9a9cf47702da476aa4629e2506d4a857)";
  input.dataset.voiceKind = inputAttr.kind;
  input.dataset.voiceTargetId = inputAttr.id;

  const testBtn = document.createElement("button");
  testBtn.type = "button";
  testBtn.className = "btn btn-secondary btn-sm voice-test-btn";
  testBtn.dataset.ttsKey = `test:${ownerKey}`;
  testBtn.textContent = "▶ Test";
  testBtn.onclick = () => testSingleVoice(ownerKey, input.value, name);

  inputRow.append(input, testBtn);
  row.append(top, inputRow);
  return row;
}

export function initTts(ctx) {
  ttsState.ctx = ctx;

  $("voices-show-all-lore").onchange = (e) => {
    ttsState.showAllLore = e.target.checked;
    renderVoicesModalList();
  };

  $("btn-save-voices").onclick = async () => {
    const bot = ctx.getActiveBot();
    if (!bot) return;

    const inputs = document.querySelectorAll("#voices-cast-list input[data-voice-kind]");
    inputs.forEach((inp) => {
      const val = inp.value.trim();
      if (inp.dataset.voiceKind === "bot") {
        bot.voiceId = val;
      } else if (inp.dataset.voiceKind === "lore") {
        const piece = (bot.lore || []).find((p) => p.id === inp.dataset.voiceTargetId);
        if (piece) piece.voiceId = val;
      }
    });

    await saveBot(bot);
    await ctx.onBotUpdated?.();
    $("modal-voices").classList.add("hidden");
    ctx.showToast("Character voices saved");
  };

  $("modal-voices").addEventListener("click", (e) => {
    if (e.target === $("modal-voices")) {
      $("modal-voices").classList.add("hidden");
    }
  });
}