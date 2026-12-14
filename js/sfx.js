import { getVnAsset, saveVnAsset } from "./db.js";

const FREESOUND_SEARCH_URL = "https://freesound.org/apiv2/search/text/";
const SFX_PREFS_KEY = "sfx_prefs";
const MAX_SFX_CACHE = 120;

// Curated ~42-cue VN foley palette -> battle-tested Freesound search phrases
export const SFX_PALETTE = {
  // Doors & Locks
  door_slam: "heavy wooden door slam",
  door_creak: "wooden door creak",
  door_knock: "wooden door knock",
  lock_click: "metal door lock click",
  metal_gate: "heavy iron gate creak",
  chain_rattle: "metal chains rattle",

  // Movement
  footsteps_wood: "footsteps wooden floor",
  footsteps_stone: "footsteps stone floor",
  footsteps_gravel: "footsteps gravel crunch",
  running_steps: "running footsteps",
  body_fall: "heavy body fall thud",
  cloth_rustle: "fabric cloth rustle",
  chair_scrape: "wooden chair scrape floor",

  // Combat, Weapons & Horror Gore
  gunshot: "pistol gunshot",
  gun_reload: "gun cocking metal click",
  blade_draw: "knife unsheathe metal",
  blade_slash: "sword slash whoosh",
  flesh_impact: "stab flesh impact gore",
  bone_crack: "bone crack snap crunch",
  wet_squelch: "gore squelch wet flesh",
  heavy_thud: "heavy dull thud impact",
  punch_hit: "punch hit impact",
  metal_clang: "metal pipe clang",
  explosion: "explosion boom blast",

  // Objects & Environment
  glass_shatter: "glass shatter break",
  wood_crack: "wood crack splinter",
  fire_crackle: "fire flames crackle",
  water_splash: "water splash",
  water_drip: "water drop echo",
  thunder: "thunder clap rumble",
  wind_howl: "cold wind howl",
  rain_heavy: "heavy rain",
  clock_tick: "clock ticking",
  bell_toll: "heavy bell toll",
  paper_rustle: "paper page turn",
  phone_buzz: "phone vibrate buzz",

  // Creatures & Tension
  monster_growl: "monster deep growl",
  monster_shriek: "monster screech roar",
  wings_flap: "large wings flap",
  heartbeat: "heartbeat thump",
  heavy_breathing: "heavy breathing gasp",
  whisper_eerie: "creepy eerie whisper",
};

export const SFX_PALETTE_KEYS = Object.keys(SFX_PALETTE);

// Blocks silent/visual/abstract words so Freesound never turns "silence" into a music beat
const BLOCKED_ABSTRACT_WORDS = new Set([
  "silent", "silence", "quiet", "quietly", "still", "stillness", "nothing", "none",
  "empty", "emptiness", "void", "mute", "muted", "hush", "hushed", "calm",
  "stare", "staring", "gaze", "gazing", "glare", "glaring", "glance", "glancing",
  "look", "looking", "eyes", "blink", "blinking", "nod", "nodding", "shrug",
  "smile", "smiling", "frown", "grin", "smirk", "expression", "face",
  "thought", "thoughts", "thinking", "mind", "memory", "feeling", "emotion",
  "tension", "tense", "dread", "fear", "aura", "vibe", "mood", "atmosphere",
  "pause", "wait", "waiting", "darkness", "shadow", "shadows", "light",
  "music", "song", "melody", "beat", "bgm", "ost", "soundtrack", "dialogue", "speech",
]);

const HARD_EXCLUDE_FILTER =
  "duration:[0.5 TO 5] -tag:music -tag:beat -tag:cartoon -tag:comedy -tag:8-bit -tag:chiptune -tag:loop -tag:melody -tag:song -tag:funny";

const SOFT_PENALTY_TERMS = [
  "music", "beat", "drum", "drums", "groove", "funk", "hiphop", "techno", "edm",
  "synth", "melody", "song", "chord", "piano", "guitar", "loop", "bgm", "ost",
  "cartoon", "comedy", "funny", "boing", "pop", "bubble", "squeak", "8-bit",
  "chiptune", "retro", "arcade", "gameboy", "vocal", "singing", "speech", "talking",
];

const sfxState = {
  candidatesCache: new Map(), // normalizedCue -> Array<{ id, url, name, duration }>
  inFlight: new Map(),        // normalizedCue -> Promise<Array>
  savedPrefs: null,           // Object: normalizedCue -> { id, url, name, duration }
  prefsLoadPromise: null,
  audioEl: null,
  abortController: null,
  activeStatusCb: null,
  activeKey: "",
  playing: false,
};

export function formatSfxLabel(cueKey) {
  return String(cueKey || "").replace(/_/g, " ").trim();
}

export function sanitizeSfxCue(raw) {
  const cleaned = String(raw || "")
    .replace(/[^\w\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  if (!cleaned) return "";

  // 1. Direct or space-variant match against curated palette
  const underscored = cleaned.replace(/[\s-]+/g, "_");
  if (SFX_PALETTE[underscored]) return underscored;

  // 2. Custom fallback: reject silence/abstract/visual-only words
  const words = cleaned.replace(/_/g, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  if (words.some((w) => BLOCKED_ABSTRACT_WORDS.has(w))) return "";

  // Keep rare custom foley concise (max 3 concrete words)
  return words.slice(0, 3).join(" ").slice(0, 36);
}

function clampVolume(vol) {
  const n = Number(vol);
  if (!Number.isFinite(n)) return 0.6;
  return Math.max(0, Math.min(1, n));
}

function setCandidatesCache(key, list) {
  if (sfxState.candidatesCache.has(key)) sfxState.candidatesCache.delete(key);
  sfxState.candidatesCache.set(key, list);
  while (sfxState.candidatesCache.size > MAX_SFX_CACHE) {
    const oldest = sfxState.candidatesCache.keys().next().value;
    sfxState.candidatesCache.delete(oldest);
  }
}

export async function loadSfxPrefs() {
  if (sfxState.savedPrefs) return sfxState.savedPrefs;
  if (!sfxState.prefsLoadPromise) {
    sfxState.prefsLoadPromise = getVnAsset(SFX_PREFS_KEY)
      .then((rec) => {
        sfxState.savedPrefs = rec?.prefs && typeof rec.prefs === "object" ? { ...rec.prefs } : {};
        return sfxState.savedPrefs;
      })
      .catch(() => {
        sfxState.savedPrefs = {};
        return sfxState.savedPrefs;
      });
  }
  return sfxState.prefsLoadPromise;
}

async function saveSfxPref(cueKey, clip) {
  const prefs = await loadSfxPrefs();
  prefs[cueKey] = {
    id: clip.id,
    url: clip.url,
    name: clip.name,
    duration: clip.duration,
  };
  await saveVnAsset({ key: SFX_PREFS_KEY, prefs });
}

function rankFreesoundResults(results, searchQuery) {
  if (!Array.isArray(results) || results.length === 0) return [];

  const queryWords = searchQuery.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = [];

  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    const url =
      item?.previews?.["preview-hq-mp3"] ||
      item?.previews?.["preview-lq-mp3"] ||
      "";
    if (!url) continue;

    const name = String(item.name || "");
    const lowerName = name.toLowerCase();
    const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).toLowerCase()) : [];
    const tagSet = new Set(tags);
    const duration = Number(item.duration) || 0;
    const rating = Number(item.avg_rating) || 0;
    const downloads = Number(item.num_downloads) || 0;

    // Relevance baseline from Freesound ordering
    let score = 24 - i * 1.6;

    // Prefer realistic VN one-shot lengths (0.6s - 4.2s)
    if (duration >= 0.6 && duration <= 4.2) score += 4;

    // Quality signals (proven realistic foley tends to have strong ratings + downloads)
    if (rating >= 4.0) score += 3.5;
    else if (rating > 0 && rating < 3.0) score -= 3;
    if (downloads >= 50) score += 2.5;
    if (downloads >= 300) score += 2;

    // Bonus for explicit foley / sfx tags
    if (tagSet.has("foley") || tagSet.has("sfx") || tagSet.has("sound-effect")) {
      score += 3;
    }

    // Heavy penalties for music, beats, cartoon, comedy, or pop artifacts unless asked for
    for (const bad of SOFT_PENALTY_TERMS) {
      if (queryWords.includes(bad)) continue;
      if (tagSet.has(bad) || lowerName.includes(bad)) {
        score -= 12;
      }
    }

    scored.push({
      score,
      clip: {
        id: item.id,
        url,
        name,
        duration,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.clip);
}

async function fetchFreesoundRaw(searchQuery, apiKey, filterStr, signal) {
  const params = new URLSearchParams({
    query: searchQuery,
    filter: filterStr,
    fields: "id,name,duration,previews,tags,avg_rating,num_downloads",
    page_size: "14",
    token: apiKey.trim(),
  });

  const res = await fetch(`${FREESOUND_SEARCH_URL}?${params.toString()}`, {
    method: "GET",
    signal,
  });

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error("Invalid Freesound API Key. Use your Client secret / API key.");
    }
    throw new Error(`Freesound HTTP ${res.status}`);
  }

  const data = await res.json();
  return rankFreesoundResults(data?.results, searchQuery);
}

export async function searchFreesoundCandidates(rawCue, apiKey, signal = undefined) {
  const key = sanitizeSfxCue(rawCue);
  if (!key || !apiKey?.trim()) return [];

  if (sfxState.candidatesCache.has(key)) {
    const hit = sfxState.candidatesCache.get(key);
    sfxState.candidatesCache.delete(key);
    sfxState.candidatesCache.set(key, hit);
    return hit;
  }

  if (sfxState.inFlight.has(key)) {
    return sfxState.inFlight.get(key);
  }

  const searchPhrase = SFX_PALETTE[key] || key;

  const promise = (async () => {
    // 1. Primary search with strict music/cartoon/loop exclusions
    let list = await fetchFreesoundRaw(searchPhrase, apiKey, HARD_EXCLUDE_FILTER, signal);

    // 2. If too narrow, retry with duration-only filter (JS scorer still penalizes bad tags)
    if (list.length === 0 && !signal?.aborted) {
      list = await fetchFreesoundRaw(searchPhrase, apiKey, "duration:[0.5 TO 5]", signal);
    }

    // 3. Final fallback for 3-word queries: shorten to first 2 words
    if (list.length === 0 && !signal?.aborted) {
      const words = searchPhrase.split(/\s+/).filter(Boolean);
      if (words.length >= 3) {
        const shorter = words.slice(0, 2).join(" ");
        list = await fetchFreesoundRaw(shorter, apiKey, HARD_EXCLUDE_FILTER, signal);
      }
    }

    if (!signal?.aborted) {
      setCandidatesCache(key, list);
    }
    return list;
  })().finally(() => {
    sfxState.inFlight.delete(key);
  });

  sfxState.inFlight.set(key, promise);
  return promise;
}

export async function prefetchSfxQuery(rawCue, apiKey) {
  const key = sanitizeSfxCue(rawCue);
  if (!key || !apiKey?.trim()) return null;
  try {
    const prefs = await loadSfxPrefs();
    let clip = prefs[key] || null;
    if (!clip) {
      const list = await searchFreesoundCandidates(key, apiKey);
      clip = list[0] || null;
    }
    if (clip?.url) {
      const pre = new Audio();
      pre.preload = "auto";
      pre.src = clip.url;
    }
    return clip;
  } catch {
    return null;
  }
}

export function isSfxPlaying() {
  return sfxState.playing;
}

export function stopActiveSfx() {
  if (sfxState.abortController) {
    sfxState.abortController.abort();
    sfxState.abortController = null;
  }
  if (sfxState.audioEl) {
    sfxState.audioEl.onended = null;
    sfxState.audioEl.onerror = null;
    sfxState.audioEl.pause();
    sfxState.audioEl.removeAttribute("src");
    sfxState.audioEl.load();
    sfxState.audioEl = null;
  }
  const prevCb = sfxState.activeStatusCb;
  sfxState.activeStatusCb = null;
  sfxState.activeKey = "";
  sfxState.playing = false;
  if (prevCb) prevCb("idle", null);
}

async function playClipInternal({ clip, cueKey, volume, controller, onStatusChange }) {
  const notify = (status, meta = null) => {
    if (sfxState.abortController === controller || status === "idle") {
      onStatusChange?.(status, meta);
    }
  };

  const audio = new Audio(clip.url);
  audio.volume = clampVolume(volume);
  sfxState.audioEl = audio;
  sfxState.activeKey = cueKey;
  sfxState.playing = true;
  notify("playing", clip);

  await new Promise((resolve) => {
    const finish = () => {
      audio.onended = null;
      audio.onerror = null;
      controller.signal.removeEventListener("abort", onAbort);
      resolve();
    };

    const onAbort = () => {
      audio.pause();
      finish();
    };

    controller.signal.addEventListener("abort", onAbort, { once: true });
    audio.onended = finish;
    audio.onerror = finish;

    const p = audio.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => finish());
    }
  });

  if (sfxState.audioEl === audio) {
    sfxState.audioEl = null;
    sfxState.abortController = null;
    sfxState.activeStatusCb = null;
    sfxState.activeKey = "";
    sfxState.playing = false;
    notify("idle", clip);
  }
}

export async function playBeatSfx({ query, apiKey, volume = 0.6, onStatusChange }) {
  stopActiveSfx();

  const key = sanitizeSfxCue(query);
  if (!key || !apiKey?.trim()) {
    onStatusChange?.("idle", null);
    return null;
  }

  const controller = new AbortController();
  sfxState.abortController = controller;
  sfxState.activeStatusCb = onStatusChange || null;
  sfxState.activeKey = key;

  try {
    const prefs = await loadSfxPrefs();
    let clip = prefs[key] ? { ...prefs[key], isSaved: true } : null;

    if (!clip) {
      if (!sfxState.candidatesCache.has(key)) {
        onStatusChange?.("loading", null);
      }
      const list = await searchFreesoundCandidates(key, apiKey, controller.signal);
      if (controller.signal.aborted) return null;
      clip = list[0] ? { ...list[0], isSaved: false } : null;
    }

    if (!clip?.url) {
      sfxState.abortController = null;
      sfxState.activeStatusCb = null;
      sfxState.playing = false;
      onStatusChange?.("nomatch", null);
      return null;
    }

    await playClipInternal({ clip, cueKey: key, volume, controller, onStatusChange });
    return clip;
  } catch (err) {
    if (sfxState.abortController === controller) {
      sfxState.abortController = null;
      sfxState.activeStatusCb = null;
      sfxState.playing = false;
    }
    if (err.name !== "AbortError") {
      console.warn("[Monolith SFX]", err);
      onStatusChange?.("error", null);
    }
    return null;
  }
}

// Cycles to the next Freesound match for this cue, plays it, and saves it locally in IndexedDB
export async function rerollBeatSfx({ query, apiKey, volume = 0.6, currentUrl = "", onStatusChange }) {
  stopActiveSfx();

  const key = sanitizeSfxCue(query);
  if (!key || !apiKey?.trim()) return null;

  const controller = new AbortController();
  sfxState.abortController = controller;
  sfxState.activeStatusCb = onStatusChange || null;
  sfxState.activeKey = key;

  try {
    if (!sfxState.candidatesCache.has(key)) {
      onStatusChange?.("loading", null);
    }
    const list = await searchFreesoundCandidates(key, apiKey, controller.signal);
    if (controller.signal.aborted) return null;

    if (list.length === 0) {
      sfxState.abortController = null;
      sfxState.activeStatusCb = null;
      sfxState.playing = false;
      onStatusChange?.("nomatch", null);
      return null;
    }

    const prefs = await loadSfxPrefs();
    const prevUrl = currentUrl || prefs[key]?.url || "";
    const prevIdx = list.findIndex((c) => c.url === prevUrl);
    const nextIdx = prevIdx >= 0 ? (prevIdx + 1) % list.length : (list.length > 1 ? 1 : 0);
    const nextClip = { ...list[nextIdx], isSaved: true };

    await saveSfxPref(key, nextClip);

    // Fire playback without blocking caller from displaying toast immediately
    playClipInternal({ clip: nextClip, cueKey: key, volume, controller, onStatusChange });

    return {
      clip: nextClip,
      index: nextIdx + 1,
      total: list.length,
    };
  } catch (err) {
    if (sfxState.abortController === controller) {
      sfxState.abortController = null;
      sfxState.activeStatusCb = null;
      sfxState.playing = false;
    }
    if (err.name !== "AbortError") {
      console.warn("[Monolith SFX Reroll]", err);
      onStatusChange?.("error", null);
    }
    return null;
  }
}

export async function testFreesoundKey(apiKey, volume = 0.6) {
  if (!apiKey?.trim()) {
    throw new Error("Paste your Freesound API Key first.");
  }
  stopActiveSfx();
  const list = await fetchFreesoundRaw(
    SFX_PALETTE.door_knock,
    apiKey,
    HARD_EXCLUDE_FILTER
  );
  const match = list[0];
  if (!match?.url) {
    throw new Error("Connected, but no test preview returned.");
  }
  const audio = new Audio(match.url);
  audio.volume = clampVolume(volume);
  sfxState.audioEl = audio;
  sfxState.playing = true;
  audio.onended = () => {
    if (sfxState.audioEl === audio) {
      sfxState.audioEl = null;
      sfxState.playing = false;
    }
  };
  await audio.play();
  return match;
}