import { saveBot } from "./db.js";
import { requestCompletion, replacePlaceholders } from "./api.js";
import { evaluateActiveLore, getLoreTypeLabel } from "./lore.js";
import { getActiveHistorySlice } from "./memory.js";

const DEFAULT_FISH_ENDPOINT = "https://api.fish.audio/v1/tts";
const MAX_CACHED_CLIPS = 25;

const $ = (id) => document.getElementById(id);

const ttsState = {
  ctx: null,
  audioEl: null,
  tempStreamUrl: null, // Revoked when a live MSE stream ends or stops
  activeKey: null,     // `${msgId}:${swipeIndex}` or `test:${ownerKey}`
  status: "idle",      // "idle" | "script" | "audio" | "playing"
  abortController: null,
  showAllLore: false,
  cache: new Map(),    // cacheKey -> blobUrl
};

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function simpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function getCacheUrl(key) {
  if (!ttsState.cache.has(key)) return null;
  const url = ttsState.cache.get(key);
  ttsState.cache.delete(key);
  ttsState.cache.set(key, url);
  return url;
}

function setCacheUrl(key, url) {
  if (ttsState.cache.has(key)) {
    URL.revokeObjectURL(ttsState.cache.get(key));
    ttsState.cache.delete(key);
  }
  ttsState.cache.set(key, url);
  while (ttsState.cache.size > MAX_CACHED_CLIPS) {
    const oldestKey = ttsState.cache.keys().next().value;
    const oldestUrl = ttsState.cache.get(oldestKey);
    URL.revokeObjectURL(oldestUrl);
    ttsState.cache.delete(oldestKey);
  }
}

function cleanupTempStreamUrl() {
  if (ttsState.tempStreamUrl) {
    URL.revokeObjectURL(ttsState.tempStreamUrl);
    ttsState.tempStreamUrl = null;
  }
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

function getVoicedRoster(bot) {
  const roster = [];
  if (bot?.voiceId?.trim()) {
    roster.push({
      id: `bot:${bot.id}`,
      name: bot.name,
      aliases: [bot.name],
      voiceId: bot.voiceId.trim(),
      isDefault: true,
    });
  }
  for (const piece of bot?.lore || []) {
    if (piece?.voiceId?.trim()) {
      const aliases = [piece.name, ...(piece.keywords || [])]
        .map((s) => String(s || "").trim())
        .filter(Boolean);
      roster.push({
        id: `lore:${piece.id}`,
        name: piece.name,
        aliases,
        voiceId: piece.voiceId.trim(),
        isDefault: false,
      });
    }
  }
  return roster;
}

function matchVoiceIdForSpeaker(speakerName, roster, fallbackVoiceId) {
  const clean = String(speakerName || "").trim().toLowerCase();
  if (!clean || clean === "default") return fallbackVoiceId;

  for (const r of roster) {
    if (r.name.toLowerCase() === clean) return r.voiceId;
  }
  for (const r of roster) {
    if (r.aliases.some((a) => a.toLowerCase() === clean)) return r.voiceId;
  }
  for (const r of roster) {
    const rLower = r.name.toLowerCase();
    if (rLower.includes(clean) || clean.includes(rLower.split(/\s+/)[0])) {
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

  const speakerNames = roster.map((r) => r.name);
  const castLine =
    speakerNames.length > 0
      ? `Voiced characters: ${speakerNames.join(", ")}.`
      : `Main speaker: ${bot.name}.`;

  const messages = [
    {
      role: "system",
      content:
        `Extract ONLY spoken dialogue (lines in quotes) from this roleplay message for Fish Audio TTS.\n` +
        `${castLine}\n` +
        `Return ONLY a JSON array of objects in chronological order:\n` +
        `[{"speaker":"exact name or default","cue":"1-4 subtle tone words from surrounding actions or empty","text":"exact spoken words"}]\n` +
        `Never include narration or inner thoughts. Keep cues grounded, never melodramatic. JSON only.`,
    },
    {
      role: "user",
      content: resolvedMessage,
    },
  ];

  // Skip DeepInfra provider lock so fast utility models (Gemini Flash-Lite, GPT-4o-mini, etc.) route freely
  const raw = await requestCompletion({
    apiKey: settings.apiKey,
    model,
    messages,
    temperature: 0.2,
    maxTokens: 1024,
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

function buildFishRequestPayload(directedLines, roster, fallbackVoiceId) {
  const resolvedTurns = directedLines.map((line) => ({
    voiceId: matchVoiceIdForSpeaker(line.speaker, roster, fallbackVoiceId),
    cue: line.cue,
    text: line.text,
  }));

  const uniqueVoiceIds = [];
  for (const turn of resolvedTurns) {
    if (!uniqueVoiceIds.includes(turn.voiceId)) {
      uniqueVoiceIds.push(turn.voiceId);
    }
  }

  if (uniqueVoiceIds.length === 1) {
    const script = resolvedTurns
      .map((t) => (t.cue ? `[${t.cue}] ${t.text}` : t.text))
      .join("\n");

    return {
      text: script,
      reference_id: uniqueVoiceIds[0],
      format: "mp3",
      latency: "normal",
      normalize: true,
    };
  }

  const parts = resolvedTurns.map((t) => {
    const spkIdx = uniqueVoiceIds.indexOf(t.voiceId);
    const cuePart = t.cue ? `[${t.cue}] ` : "";
    return `<|speaker:${spkIdx}|>${cuePart}${t.text}`;
  });

  return {
    text: parts.join("\n"),
    reference_id: uniqueVoiceIds,
    format: "mp3",
    latency: "normal",
    normalize: true,
  };
}

async function streamAndPlayFishAudio({
  settings,
  payload,
  activeKey,
  cacheKey,
  signal,
}) {
  const apiKey = settings?.fishApiKey?.trim();
  if (!apiKey) {
    throw new Error("Missing Fish Audio API Key. Add it in API & Backup Settings.");
  }

  const endpoint = settings?.fishProxyUrl?.trim() || DEFAULT_FISH_ENDPOINT;
  const fishModel = settings?.fishModel?.trim() || "drama-3";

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
        "Fish Audio blocked direct browser CORS. Deploy the Cloudflare Worker relay and paste its URL in API Settings."
      );
    }
    throw new Error(`Fish Audio connection failed: ${err.message}`);
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errJson = await res.json();
      detail = errJson.message || errJson.detail || errJson.error || detail;
    } catch (_) {
      try {
        const txt = await res.text();
        if (txt) detail = txt.slice(0, 140);
      } catch (_) {}
    }
    throw new Error(`Fish Audio Error: ${detail}`);
  }

  const canStreamMse =
    Boolean(res.body) &&
    typeof MediaSource !== "undefined" &&
    MediaSource.isTypeSupported("audio/mpeg");

  // Fallback for Safari/iOS where audio/mpeg MediaSource isn't supported
  if (!canStreamMse) {
    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error("Fish Audio returned empty audio.");
    }
    const blobUrl = URL.createObjectURL(blob);
    setCacheUrl(cacheKey, blobUrl);
    if (!signal.aborted && ttsState.activeKey === activeKey) {
      ttsState.abortController = null;
      playBlobUrl(blobUrl, activeKey);
    }
    return;
  }

  // Live streaming path: play incoming MP3 chunks immediately while recording full clip for cache
  const mediaSource = new MediaSource();
  const streamUrl = URL.createObjectURL(mediaSource);
  const audio = new Audio();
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

  // Store completed clip in session cache for instant zero-cost replays
  const fullBlob = new Blob(allChunks, { type: "audio/mpeg" });
  setCacheUrl(cacheKey, URL.createObjectURL(fullBlob));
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
    const isBusy = st === "script" || st === "audio";

    btn.classList.toggle("is-loading", isBusy);
    btn.classList.toggle("is-playing", st === "playing");

    if (st === "script") {
      btn.textContent = "⏳ Script...";
      btn.title = "Extracting dialogue & tone — click to cancel";
    } else if (st === "audio") {
      btn.textContent = "⏳ Audio...";
      btn.title = "Streaming audio from Fish Audio — click to cancel";
    } else if (st === "playing") {
      btn.textContent = "⏹ Stop";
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
  refreshTtsButtons();
}

function playBlobUrl(blobUrl, activeKey) {
  const audio = new Audio(blobUrl);
  ttsState.audioEl = audio;
  ttsState.activeKey = activeKey;
  ttsState.status = "playing";
  refreshTtsButtons();

  audio.onended = () => {
    if (ttsState.audioEl === audio) {
      ttsState.audioEl = null;
      ttsState.activeKey = null;
      ttsState.status = "idle";
      refreshTtsButtons();
    }
  };
  audio.onerror = () => {
    if (ttsState.audioEl === audio) {
      ttsState.audioEl = null;
      ttsState.activeKey = null;
      ttsState.status = "idle";
      refreshTtsButtons();
      ttsState.ctx?.showToast("Audio playback error");
    }
  };

  audio.play().catch((err) => {
    if (err.name === "AbortError") return;
    stopActiveAudio();
    ttsState.ctx?.showToast(`Playback blocked: ${err.message}`);
  });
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

  if (!settings.fishApiKey?.trim()) {
    ctx.showToast("Add your Fish Audio API Key in API & Backup Settings first");
    return;
  }

  const roster = getVoicedRoster(bot);
  if (roster.length === 0) {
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

  const fallbackVoiceId = bot.voiceId?.trim() || roster[0].voiceId;
  const fishModel = settings.fishModel?.trim() || "drama-3";
  const useDirector = settings.ttsUseDirector !== false;
  const rosterSig = roster.map((r) => `${r.name}=${r.voiceId}`).join("|");
  const cacheKey = `${activeKey}:${fishModel}:${useDirector ? "dir" : "re"}:${simpleHash(
    `${resolved}||${rosterSig}`
  )}`;

  const cachedUrl = getCacheUrl(cacheKey);
  if (cachedUrl) {
    playBlobUrl(cachedUrl, activeKey);
    return;
  }

  const controller = new AbortController();
  ttsState.abortController = controller;
  ttsState.activeKey = activeKey;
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

    ttsState.status = "audio";
    refreshTtsButtons();

    const payload = buildFishRequestPayload(directedLines, roster, fallbackVoiceId);
    await streamAndPlayFishAudio({
      settings,
      payload,
      activeKey,
      cacheKey,
      signal: controller.signal,
    });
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

  if (!settings?.fishApiKey?.trim()) {
    ctx?.showToast("Add your Fish Audio API Key in API & Backup Settings first");
    return;
  }
  if (!cleanId) {
    ctx?.showToast("Paste a Fish Audio Voice ID first");
    return;
  }

  const fishModel = settings.fishModel?.trim() || "drama-3";
  const cacheKey = `test:${fishModel}:${cleanId}`;
  const cachedUrl = getCacheUrl(cacheKey);
  if (cachedUrl) {
    playBlobUrl(cachedUrl, testKey);
    return;
  }

  const controller = new AbortController();
  ttsState.abortController = controller;
  ttsState.activeKey = testKey;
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
    });
  } catch (err) {
    ttsState.abortController = null;
    if (err.name !== "AbortError") {
      ctx?.showToast(err.message || `Test failed for ${charName}`);
    }
    stopActiveAudio();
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