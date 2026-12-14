const FREESOUND_SEARCH_URL = "https://freesound.org/apiv2/search/text/";
const MAX_SFX_CACHE = 120;

const MUSIC_OR_SPEECH_WORDS = [
  "loop",
  "bgm",
  "music",
  "melody",
  "song",
  "vocal",
  "voice",
  "speech",
  "talking",
  "singing",
  "ost",
  "track",
];

const sfxState = {
  cache: new Map(),      // normalizedQuery -> { url, name, duration } | null
  inFlight: new Map(),   // normalizedQuery -> Promise<{ url, name, duration } | null>
  audioEl: null,
  abortController: null,
  activeStatusCb: null,
  activeQuery: "",
  playing: false,
};

export function normalizeSfxQuery(raw) {
  return String(raw || "")
    .replace(/[^\w\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 42);
}

function clampVolume(vol) {
  const n = Number(vol);
  if (!Number.isFinite(n)) return 0.6;
  return Math.max(0, Math.min(1, n));
}

function setSfxCache(key, value) {
  if (sfxState.cache.has(key)) sfxState.cache.delete(key);
  sfxState.cache.set(key, value);
  while (sfxState.cache.size > MAX_SFX_CACHE) {
    const oldest = sfxState.cache.keys().next().value;
    sfxState.cache.delete(oldest);
  }
}

function pickBestFreesoundResult(results, normalizedQuery) {
  if (!Array.isArray(results) || results.length === 0) return null;

  const queryWords = normalizedQuery.split(/\s+/).filter(Boolean);
  let best = null;
  let bestScore = -Infinity;

  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    const url =
      item?.previews?.["preview-hq-mp3"] ||
      item?.previews?.["preview-lq-mp3"] ||
      "";
    if (!url) continue;

    const name = String(item.name || "");
    const lowerName = name.toLowerCase();
    const duration = Number(item.duration) || 0;

    // Preserve Freesound relevance ordering as baseline
    let score = 20 - i * 2.5;

    // Prefer punchy VN one-shot lengths (0.7s - 4.2s)
    if (duration >= 0.7 && duration <= 4.2) score += 4;

    // Softly penalize music loops / vocals unless the query explicitly asked for them
    for (const bad of MUSIC_OR_SPEECH_WORDS) {
      if (lowerName.includes(bad) && !queryWords.includes(bad)) {
        score -= 7;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = { url, name, duration };
    }
  }

  return best;
}

async function fetchFreesoundOnce(query, apiKey, durationFilter, signal) {
  const params = new URLSearchParams({
    query,
    filter: durationFilter,
    fields: "id,name,duration,previews",
    page_size: "6",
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
  return pickBestFreesoundResult(data?.results, query);
}

export async function searchFreesoundSfx(rawQuery, apiKey, signal = undefined) {
  const key = normalizeSfxQuery(rawQuery);
  if (!key || !apiKey?.trim()) return null;

  if (sfxState.cache.has(key)) {
    const hit = sfxState.cache.get(key);
    sfxState.cache.delete(key);
    sfxState.cache.set(key, hit);
    return hit;
  }

  if (sfxState.inFlight.has(key)) {
    return sfxState.inFlight.get(key);
  }

  const promise = (async () => {
    // Primary search: strict 0.5s - 5s one-shots
    let match = await fetchFreesoundOnce(key, apiKey, "duration:[0.5 TO 5]", signal);

    // Fallback: if a 3+ word query found nothing, retry with first 2 words
    if (!match && !signal?.aborted) {
      const words = key.split(/\s+/).filter(Boolean);
      if (words.length >= 3) {
        const shorter = words.slice(0, 2).join(" ");
        match = await fetchFreesoundOnce(shorter, apiKey, "duration:[0.5 TO 5]", signal);
      }
    }

    if (!signal?.aborted) {
      setSfxCache(key, match || null);
    }
    return match || null;
  })().finally(() => {
    sfxState.inFlight.delete(key);
  });

  sfxState.inFlight.set(key, promise);
  return promise;
}

export async function prefetchSfxQuery(rawQuery, apiKey) {
  const key = normalizeSfxQuery(rawQuery);
  if (!key || !apiKey?.trim()) return null;
  try {
    const hit = await searchFreesoundSfx(key, apiKey);
    if (hit?.url) {
      // Warm browser audio cache cleanly without playing
      const pre = new Audio();
      pre.preload = "auto";
      pre.src = hit.url;
    }
    return hit;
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
  sfxState.activeQuery = "";
  sfxState.playing = false;
  if (prevCb) prevCb("idle", null);
}

export async function playBeatSfx({ query, apiKey, volume = 0.6, onStatusChange }) {
  stopActiveSfx();

  const key = normalizeSfxQuery(query);
  if (!key || !apiKey?.trim()) {
    onStatusChange?.("idle", null);
    return null;
  }

  const controller = new AbortController();
  sfxState.abortController = controller;
  sfxState.activeStatusCb = onStatusChange || null;
  sfxState.activeQuery = key;

  const notify = (status, meta = null) => {
    if (sfxState.abortController === controller || status === "idle") {
      onStatusChange?.(status, meta);
    }
  };

  try {
    if (!sfxState.cache.has(key)) {
      notify("loading", null);
    }

    const match = await searchFreesoundSfx(key, apiKey, controller.signal);
    if (controller.signal.aborted) return null;

    if (!match?.url) {
      sfxState.abortController = null;
      sfxState.activeStatusCb = null;
      sfxState.playing = false;
      notify("nomatch", null);
      return null;
    }

    const audio = new Audio(match.url);
    audio.volume = clampVolume(volume);
    sfxState.audioEl = audio;
    sfxState.playing = true;
    notify("playing", match);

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
      sfxState.playing = false;
      notify("idle", match);
    }

    return match;
  } catch (err) {
    if (sfxState.abortController === controller) {
      sfxState.abortController = null;
      sfxState.activeStatusCb = null;
      sfxState.playing = false;
    }
    if (err.name !== "AbortError") {
      console.warn("[Monolith SFX]", err);
      notify("error", null);
    }
    return null;
  }
}

export async function testFreesoundKey(apiKey, volume = 0.6) {
  if (!apiKey?.trim()) {
    throw new Error("Paste your Freesound API Key first.");
  }
  stopActiveSfx();
  // Bypass cache on test so invalid keys immediately report an error
  const match = await fetchFreesoundOnce(
    "wooden door knock",
    apiKey,
    "duration:[0.5 TO 5]"
  );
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