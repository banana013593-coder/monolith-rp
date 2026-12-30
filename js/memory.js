import { requestCompletion, replacePlaceholders } from "./api.js";
import { uid } from "./db.js";

// Legacy constant aliases retained for backwards compatibility
export const SUMMARY_TRIGGER_COUNT = 40;
export const SUMMARY_CHUNK_SIZE = 30;
export const MAX_SUMMARY_BLOCKS = Infinity;

// Hierarchical token-budget constants
export const OUTPUT_RESERVE_TOKENS = 4096;
export const HARD_MIN_KEEP_MESSAGES = 10;
export const MIN_CHUNK_MESSAGES = 6;
export const MAX_CHUNKS_PER_PASS = 6;

const MIN_RETRIEVAL_SCORE = 1.8;

export const MEMORY_PRESETS = {
  "200k-balanced": {
    preset: "200k-balanced",
    safeContextTokens: 64000,
    triggerRatio: 0.82,
    targetRatio: 0.55,
    keepRecentMessages: 25,
    recentSummaryCount: 8,
    retrievedSummaryCount: 6,
    chunkMaxMessages: 25,
    chunkMaxTokens: 9500,
    masterSummaryEnabled: true,
    stateCardEnabled: true,
  },
  "200k-deep": {
    preset: "200k-deep",
    safeContextTokens: 100000,
    triggerRatio: 0.82,
    targetRatio: 0.58,
    keepRecentMessages: 30,
    recentSummaryCount: 10,
    retrievedSummaryCount: 8,
    chunkMaxMessages: 25,
    chunkMaxTokens: 10500,
    masterSummaryEnabled: true,
    stateCardEnabled: true,
  },
  "128k-compact": {
    preset: "128k-compact",
    safeContextTokens: 40000,
    triggerRatio: 0.82,
    targetRatio: 0.54,
    keepRecentMessages: 20,
    recentSummaryCount: 6,
    retrievedSummaryCount: 4,
    chunkMaxMessages: 20,
    chunkMaxTokens: 7500,
    masterSummaryEnabled: true,
    stateCardEnabled: true,
  },
};

export const DEFAULT_MEMORY_CONFIG = { ...MEMORY_PRESETS["200k-balanced"] };

const CONFIG_COMPARE_KEYS = [
  "safeContextTokens",
  "triggerRatio",
  "targetRatio",
  "keepRecentMessages",
  "recentSummaryCount",
  "retrievedSummaryCount",
  "chunkMaxMessages",
  "chunkMaxTokens",
  "masterSummaryEnabled",
  "stateCardEnabled",
];

const STOP_WORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "her", "was",
  "one", "our", "out", "has", "his", "how", "man", "new", "now", "old", "see",
  "way", "who", "did", "get", "had", "let", "may", "put", "say", "she", "too",
  "use", "said", "looked", "look", "eyes", "eye", "nodded", "nod", "smile",
  "smiled", "asked", "ask", "replied", "reply", "stepped", "step", "turned",
  "turn", "hand", "hands", "voice", "head", "face", "still", "back", "just",
  "like", "into", "from", "that", "with", "this", "they", "them", "their",
  "have", "been", "were", "what", "when", "where", "would", "could", "should",
  "about", "around", "through", "then", "than", "also", "more", "some", "very",
  "only", "over", "after", "before", "while", "because", "under", "again",
  "there", "here", "both", "each", "other", "such", "much", "well", "down",
  "even", "left", "right", "away", "never", "always", "every", "something",
  "nothing", "anything", "everything", "someone", "anyone", "everyone",
  "though", "without", "within", "against", "between", "across", "toward",
  "towards", "behind", "beside", "until", "since", "during", "your", "mine",
  "ours", "hers", "himself", "herself", "itself", "themselves", "myself",
  "yourself", "being", "does", "done", "doing", "made", "make", "making",
  "came", "come", "going", "gone", "went", "will", "shall", "might", "must",
  "really", "maybe", "already", "almost", "enough", "little", "long", "good",
  "take", "took", "taken", "give", "gave", "keep", "kept", "know", "knew",
  "think", "thought", "feel", "felt", "want", "wanted", "need", "needed",
  "tell", "told", "hear", "heard", "hold", "held", "pull", "pulled", "push",
  "pushed", "walk", "walked", "move", "moved", "stood", "stand", "sat", "sit",
  "watched", "watch", "quietly", "slowly", "softly", "slightly", "gently",
  "moment", "breath", "sigh", "sighed", "stared", "gaze", "lips", "brow",
  "shoulders", "chest", "arms", "fingers", "feet", "words", "tone", "time",
  "first", "last", "next", "same", "another", "part", "place", "thing",
]);

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampRatio(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return Math.round(clamped * 100) / 100;
}

export function normalizeMemoryConfig(raw) {
  const hasNamedPreset =
    raw && typeof raw.preset === "string" && Object.prototype.hasOwnProperty.call(MEMORY_PRESETS, raw.preset);
  const base = hasNamedPreset
    ? { ...MEMORY_PRESETS[raw.preset] }
    : { ...DEFAULT_MEMORY_CONFIG };

  const safeContextTokens = clampInt(
    raw?.safeContextTokens,
    16000,
    180000,
    base.safeContextTokens
  );
  const triggerRatio = clampRatio(raw?.triggerRatio, 0.65, 0.92, base.triggerRatio);
  const maxTarget = Math.round(Math.min(0.75, triggerRatio - 0.1) * 100) / 100;
  const targetRatio = clampRatio(raw?.targetRatio, 0.35, maxTarget, Math.min(base.targetRatio, maxTarget));
  const keepRecentMessages = clampInt(
    raw?.keepRecentMessages,
    10,
    60,
    base.keepRecentMessages
  );
  const recentSummaryCount = clampInt(
    raw?.recentSummaryCount,
    2,
    20,
    base.recentSummaryCount
  );
  const retrievedSummaryCount = clampInt(
    raw?.retrievedSummaryCount,
    0,
    15,
    base.retrievedSummaryCount
  );
  const chunkMaxMessages = clampInt(
    raw?.chunkMaxMessages,
    10,
    50,
    base.chunkMaxMessages
  );
  const chunkMaxTokens = clampInt(
    raw?.chunkMaxTokens,
    3000,
    20000,
    base.chunkMaxTokens
  );
  const masterSummaryEnabled =
    typeof raw?.masterSummaryEnabled === "boolean"
      ? raw.masterSummaryEnabled
      : base.masterSummaryEnabled;
  const stateCardEnabled =
    typeof raw?.stateCardEnabled === "boolean"
      ? raw.stateCardEnabled
      : base.stateCardEnabled;

  const normalized = {
    preset: "custom",
    safeContextTokens,
    triggerRatio,
    targetRatio,
    keepRecentMessages,
    recentSummaryCount,
    retrievedSummaryCount,
    chunkMaxMessages,
    chunkMaxTokens,
    masterSummaryEnabled,
    stateCardEnabled,
  };

  if (raw?.preset !== "custom") {
    for (const [key, presetVal] of Object.entries(MEMORY_PRESETS)) {
      const matches = CONFIG_COMPARE_KEYS.every((k) => normalized[k] === presetVal[k]);
      if (matches) {
        normalized.preset = key;
        break;
      }
    }
  }

  return normalized;
}

// --- TOKEN ESTIMATION ---

export function estimateTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      ascii++;
    } else {
      // Treat surrogate pair as one character for non-ASCII counting
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        i++;
      }
      nonAscii++;
    }
  }
  return Math.ceil(ascii / 3.8 + nonAscii * 1.1);
}

export function estimateMessageTokens(msg, replaceFn = null) {
  if (!msg) return 0;
  const activeSwipe = Number.isInteger(msg.activeSwipe) ? msg.activeSwipe : 0;
  const raw = Array.isArray(msg.swipes) ? msg.swipes[activeSwipe] ?? "" : "";
  const resolved = replaceFn ? replaceFn(raw) : raw;
  return estimateTokens(resolved) + 4;
}

export function estimateMessagesTokens(messages, replaceFn = null) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg, replaceFn);
  }
  return total;
}

// --- HISTORY & RECONCILIATION ---

export function getSafeArchivedCount(chat) {
  const total = Array.isArray(chat?.messages) ? chat.messages.length : 0;
  const raw = Number(chat?.archivedCount) || 0;
  return Math.max(0, Math.min(raw, total));
}

export function getActiveHistorySlice(chat) {
  if (!chat || !Array.isArray(chat.messages)) return [];
  return chat.messages.slice(getSafeArchivedCount(chat));
}

export function getBlockEndCount(block, idx, totalBlocks, fallbackArchivedCount = 0) {
  if (Number.isFinite(block?.endCount) && block.endCount > 0) {
    return block.endCount;
  }
  const label = String(block?.rangeLabel || "");
  const nums = label.match(/\d+/g);
  if (nums && nums.length > 0) {
    const maxNum = Math.max(...nums.map(Number).filter(Number.isFinite));
    if (maxNum > 0) return maxNum;
  }
  if (idx === totalBlocks - 1 && fallbackArchivedCount > 0) {
    return fallbackArchivedCount;
  }
  return (idx + 1) * SUMMARY_CHUNK_SIZE;
}

/**
 * Keeps memory blocks, masterSummary, stateCard, and archivedCount consistent
 * when branching, rewinding, or loading a chat with future/outdated memory data.
 * - onlyImpossible=false (Branch/Rewind/Save&Send): drops blocks covering >= msgCount
 *   so the target message and its surrounding arc remain active verbatim.
 * - onlyImpossible=true (Auto-heal on load): only triggers if data covers > msgCount.
 */
export function reconcileMemoryAfterTruncate(chat, { onlyImpossible = false } = {}) {
  if (!chat || !Array.isArray(chat.messages)) {
    return { changed: false, droppedBlocks: 0, resetMaster: false, resetStateCard: false };
  }

  const msgCount = chat.messages.length;
  const blocks = Array.isArray(chat.summaryBlocks) ? chat.summaryBlocks : [];
  const rawArchived = Number(chat.archivedCount) || 0;
  let changed = false;
  let droppedBlocks = 0;
  let resetMaster = false;
  let resetStateCard = false;

  if (msgCount === 0) {
    if (blocks.length > 0 || rawArchived !== 0) {
      changed = true;
      droppedBlocks = blocks.length;
    }
    chat.summaryBlocks = [];
    chat.archivedCount = 0;

    if (chat.masterSummary) {
      chat.masterSummary = null;
      resetMaster = true;
      changed = true;
    }
    if (chat.stateCard && !chat.stateCard.locked) {
      chat.stateCard = null;
      resetStateCard = true;
      changed = true;
    }
    return { changed, droppedBlocks, resetMaster, resetStateCard };
  }

  const blockEnds = blocks.map((b, i) =>
    getBlockEndCount(b, i, blocks.length, rawArchived)
  );

  const hasImpossibleBlock = blockEnds.some((end) => end > msgCount);
  const crossesCutoff =
    rawArchived >= msgCount || blockEnds.some((end) => end >= msgCount);

  if (onlyImpossible ? !hasImpossibleBlock : !crossesCutoff) {
    const clamped = Math.max(0, Math.min(rawArchived, msgCount));
    if (clamped !== rawArchived) {
      changed = true;
      chat.archivedCount = clamped;
    }
  } else {
    const keptBlocks = [];
    let lastKeptEnd = 0;
    for (let i = 0; i < blocks.length; i++) {
      if (blockEnds[i] < msgCount) {
        keptBlocks.push({ ...blocks[i], endCount: blockEnds[i] });
        lastKeptEnd = Math.max(lastKeptEnd, blockEnds[i]);
      }
    }

    droppedBlocks = blocks.length - keptBlocks.length;
    chat.summaryBlocks = keptBlocks;
    chat.archivedCount = Math.min(lastKeptEnd, msgCount);
    changed = true;
  }

  // Reconcile masterSummary
  if (chat.summaryBlocks.length === 0) {
    if (chat.masterSummary) {
      chat.masterSummary = null;
      resetMaster = true;
      changed = true;
    }
  } else if (chat.masterSummary) {
    const masterEnd = Number(chat.masterSummary.coveredEndCount) || 0;
    const coveredBlocks = Number(chat.masterSummary.coveredBlockCount) || 0;
    const masterInvalid =
      coveredBlocks > chat.summaryBlocks.length ||
      (onlyImpossible ? masterEnd > msgCount : masterEnd >= msgCount);
    if (masterInvalid) {
      chat.masterSummary = null;
      resetMaster = true;
      changed = true;
    }
  }

  // Reconcile unlocked stateCard
  if (chat.stateCard && !chat.stateCard.locked) {
    const stateEnd = Number(chat.stateCard.endCount) || 0;
    const stateInvalid = onlyImpossible
      ? stateEnd > msgCount
      : stateEnd >= msgCount && stateEnd > 0;
    if (stateInvalid) {
      chat.stateCard = null;
      resetStateCard = true;
      changed = true;
    }
  }

  return { changed, droppedBlocks, resetMaster, resetStateCard };
}

export function adjustMemoryAfterSingleDelete(chat, msgIndex) {
  if (!chat || !Array.isArray(chat.messages)) {
    return { changed: false, droppedBlocks: 0, resetMaster: false, resetStateCard: false };
  }

  const prevArchived = Number(chat.archivedCount) || 0;
  const blocks = Array.isArray(chat.summaryBlocks) ? chat.summaryBlocks : [];

  if (msgIndex < prevArchived) {
    blocks.forEach((b, i) => {
      const end = getBlockEndCount(b, i, blocks.length, prevArchived);
      b.endCount = msgIndex < end ? Math.max(0, end - 1) : end;
      if (Number.isFinite(b.startCount) && b.startCount > 0) {
        if (msgIndex + 1 < b.startCount) {
          b.startCount = Math.max(1, b.startCount - 1);
        }
      }
    });
    chat.archivedCount = Math.max(0, prevArchived - 1);
  }

  if (chat.masterSummary && Number.isFinite(chat.masterSummary.coveredEndCount)) {
    if (msgIndex < chat.masterSummary.coveredEndCount) {
      chat.masterSummary.coveredEndCount = Math.max(
        0,
        chat.masterSummary.coveredEndCount - 1
      );
    }
  }

  if (chat.stateCard && Number.isFinite(chat.stateCard.endCount)) {
    if (msgIndex < chat.stateCard.endCount) {
      chat.stateCard.endCount = Math.max(0, chat.stateCard.endCount - 1);
    }
  }

  return reconcileMemoryAfterTruncate(chat, { onlyImpossible: true });
}

// --- TEXT CLEANUP & KEYWORD EXTRACTION ---

function cleanSummaryText(raw) {
  return String(raw || "")
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .trim();
}

function buildExcludedTokenSet(excludeNames = []) {
  const excluded = new Set();
  for (const name of excludeNames) {
    const clean = String(name || "").trim().toLowerCase();
    if (!clean) continue;
    excluded.add(clean);
    for (const part of clean.split(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/i)) {
      if (part.length >= 2) excluded.add(part);
    }
  }
  return excluded;
}

function normalizeWord(word) {
  let w = word.toLowerCase();
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) {
    w = w.slice(0, -1);
  }
  return w;
}

function extractFallbackKeywords(content, excludeNames = []) {
  const text = String(content || "").trim();
  if (!text) return [];
  const excludedLower = new Set(
    excludeNames.map((n) => String(n || "").trim().toLowerCase()).filter(Boolean)
  );
  const excludedTokens = buildExcludedTokenSet(excludeNames);

  const keywords = [];
  const seen = new Set();
  const pushTerm = (term) => {
    const clean = term.trim().replace(/^[,;:.!?"'()]+|[,;:.!?"'()]+$/g, "");
    const lower = clean.toLowerCase();
    if (clean.length < 3 || seen.has(lower)) return;
    if (excludedLower.has(lower) || STOP_WORDS.has(lower)) return;
    if (lower.split(/\s+/).length === 1 && excludedTokens.has(lower)) return;
    seen.add(lower);
    keywords.push(clean);
  };

  // Prefer mid-sentence capitalized proper nouns & short noun phrases
  const properMatches = text.match(/(?:^|[.!?;:\n]\s+|\s)([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){0,2})/g) || [];
  for (const rawMatch of properMatches) {
    // Skip words appearing purely at sentence start unless repeated
    const isSentenceStart = /^(?:^|[.!?;:\n]\s+)/.test(rawMatch);
    const phrase = rawMatch.replace(/^(?:^|[.!?;:\n]\s+|\s)/, "").trim();
    if (!phrase) continue;
    if (isSentenceStart) {
      const occurrences = (text.match(new RegExp(`\\b${escapeRegex(phrase)}\\b`, "g")) || []).length;
      if (occurrences < 2) continue;
    }
    pushTerm(phrase);
    if (keywords.length >= 6) break;
  }

  // Fill remainder with highest-frequency non-stopword terms
  const freq = new Map();
  const words = text.toLowerCase().match(/[a-z][a-z'-]{3,}/g) || [];
  for (const w of words) {
    const norm = normalizeWord(w);
    if (norm.length < 4 || STOP_WORDS.has(w) || STOP_WORDS.has(norm)) continue;
    if (excludedTokens.has(w) || excludedTokens.has(norm)) continue;
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  const ranked = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  for (const [term] of ranked) {
    pushTerm(term);
    if (keywords.length >= 10) break;
  }

  return keywords.slice(0, 10);
}

export function parseSummaryAndKeywords(rawText, excludeNames = []) {
  const cleaned = cleanSummaryText(rawText);
  if (!cleaned) return { content: "", keywords: [] };

  const excludedFull = new Set(
    excludeNames.map((n) => String(n || "").trim().toLowerCase()).filter(Boolean)
  );
  const lines = cleaned.split(/\r?\n/);

  let kwLineIdx = -1;
  let kwRaw = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\s*(?:\*{0,2})KEYWORDS(?:\*{0,2})\s*:\s*(.+)$/i);
    if (m) {
      kwLineIdx = i;
      kwRaw = m[1];
      break;
    }
  }

  let content = cleaned;
  let keywords = [];

  if (kwLineIdx !== -1) {
    lines.splice(kwLineIdx, 1);
    content = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

    const seen = new Set();
    const parts = kwRaw.split(/[,;]+/);
    for (const part of parts) {
      const term = part.trim().replace(/^[-*•\s"'`]+|["'`.\s]+$/g, "");
      const lower = term.toLowerCase();
      if (!term || lower === "none" || seen.has(lower)) continue;
      if (excludedFull.has(lower)) continue;
      seen.add(lower);
      keywords.push(term);
      if (keywords.length >= 14) break;
    }
  }

  if (keywords.length === 0) {
    keywords = extractFallbackKeywords(content, excludeNames);
  }

  return { content, keywords };
}

export { extractFallbackKeywords };

// --- HYBRID CLIENT-SIDE RETRIEVAL ---

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeywordPhrase(haystackLower, term) {
  const clean = String(term || "").trim().toLowerCase();
  if (!clean) return false;
  if (/^[a-z0-9\s'-]+$/i.test(clean)) {
    const regex = new RegExp(`\\b${escapeRegex(clean)}\\b`, "i");
    return regex.test(haystackLower);
  }
  return haystackLower.includes(clean);
}

function tokenizeForRetrieval(text, excludedTokens) {
  const lower = String(text || "").toLowerCase();
  if (!lower) return { unigrams: [], bigrams: [] };

  const rawWords = lower.match(/[a-z0-9][a-z0-9'-]*/g) || [];
  const unigrams = [];
  for (const raw of rawWords) {
    if (raw.length < 3) continue;
    const norm = normalizeWord(raw);
    if (norm.length < 3) continue;
    if (STOP_WORDS.has(raw) || STOP_WORDS.has(norm)) continue;
    if (excludedTokens.has(raw) || excludedTokens.has(norm)) continue;
    unigrams.push(norm);
  }

  // Add CJK 2-grams for non-Latin roleplay text
  const cjkRuns = lower.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2; i++) {
      unigrams.push(run.slice(i, i + 2));
    }
  }

  const bigrams = [];
  for (let i = 0; i < unigrams.length - 1; i++) {
    bigrams.push(`${unigrams[i]} ${unigrams[i + 1]}`);
  }

  return { unigrams, bigrams };
}

function getPaddedRecentMessages(chat, historySlice, depth = 8) {
  const allMessages = Array.isArray(chat?.messages) ? chat.messages : [];
  let source = Array.isArray(historySlice) ? historySlice : allMessages;

  if (historySlice && source.length < depth && allMessages.length > source.length) {
    let sliceStartIdx = allMessages.length - source.length;
    if (source.length > 0) {
      const firstIdx = allMessages.findIndex((m) => m.id === source[0].id);
      if (firstIdx !== -1) sliceStartIdx = firstIdx;
    } else if (allMessages.length > 0) {
      const last = allMessages[allMessages.length - 1];
      const lastText = last?.swipes?.[last.activeSwipe] || "";
      if (!lastText.trim()) sliceStartIdx = allMessages.length - 1;
    }
    const padStart = Math.max(0, sliceStartIdx - (depth - source.length));
    source = [...allMessages.slice(padStart, sliceStartIdx), ...source];
  }

  return source.slice(-depth);
}

function getBlockKey(block, idx) {
  return block?.id || `idx_${idx}`;
}

export function selectMemoryForPrompt({
  chat,
  bot,
  persona,
  historySlice = null,
  evaluatedLore = [],
  memoryConfig = null,
}) {
  const config = normalizeMemoryConfig(memoryConfig);
  const charName = bot?.name || "Character";
  const userName = persona?.name || "User";
  const r = (t) => replacePlaceholders(t, charName, userName);

  const blocks = Array.isArray(chat?.summaryBlocks) ? chat.summaryBlocks : [];
  const splitIdx = Math.max(0, blocks.length - config.recentSummaryCount);
  const olderPool = blocks.slice(0, splitIdx);
  const recentPool = blocks.slice(splitIdx);

  const blockStatuses = new Map();
  const recentBlocks = [];

  for (let i = 0; i < recentPool.length; i++) {
    const block = recentPool[i];
    const key = getBlockKey(block, splitIdx + i);
    if (block.muted) {
      blockStatuses.set(key, { role: "muted", score: 0, matchedTerms: [] });
    } else {
      recentBlocks.push(block);
      blockStatuses.set(key, { role: "recent", score: 0, matchedTerms: [] });
    }
  }

  const pinnedOlder = [];
  const candidateEntries = [];

  for (let i = 0; i < olderPool.length; i++) {
    const block = olderPool[i];
    const key = getBlockKey(block, i);
    if (block.muted) {
      blockStatuses.set(key, { role: "muted", score: 0, matchedTerms: [] });
    } else if (block.pinned) {
      pinnedOlder.push({ block, idx: i });
      blockStatuses.set(key, { role: "pinned", score: 0, matchedTerms: [] });
    } else {
      candidateEntries.push({ block, idx: i, key });
    }
  }

  const recalledEntries = [];

  if (config.retrievedSummaryCount > 0 && candidateEntries.length > 0) {
    const excludedNames = [charName, userName];
    const excludedTokens = buildExcludedTokenSet(excludedNames);
    const excludedFullLower = new Set(
      excludedNames.map((n) => String(n || "").trim().toLowerCase()).filter(Boolean)
    );

    // Build weighted query text from last 8 messages + active dynamic lore
    const paddedMsgs = getPaddedRecentMessages(chat, historySlice, 8);
    const recent3Msgs = paddedMsgs.slice(-3);
    const earlier5Msgs = paddedMsgs.slice(0, Math.max(0, paddedMsgs.length - 3));

    const getMsgText = (msgs) =>
      msgs
        .map((m) => {
          const idx = Number.isInteger(m?.activeSwipe) ? m.activeSwipe : 0;
          return r(m?.swipes?.[idx] || "");
        })
        .join("\n")
        .toLowerCase();

    const recent3Text = getMsgText(recent3Msgs);
    const earlier5Text = getMsgText(earlier5Msgs);
    const activeLoreItems = Array.isArray(evaluatedLore)
      ? evaluatedLore.filter(
          (e) => e?.active && (e.status === "matched" || e.status === "pinned")
        )
      : [];
    const activeLoreText = activeLoreItems
      .map((e) => [e.piece?.name || "", ...(e.piece?.keywords || [])].join(" "))
      .join("\n")
      .toLowerCase();

    // Map each query token / bigram to its combined weight (capped neatly)
    const queryWeights = new Map();
    const addQueryTokens = (tokens, weight) => {
      for (const tok of tokens) {
        const prev = queryWeights.get(tok) || 0;
        queryWeights.set(tok, Math.min(2.5, prev + weight));
      }
    };

    const r3Tok = tokenizeForRetrieval(recent3Text, excludedTokens);
    const e5Tok = tokenizeForRetrieval(earlier5Text, excludedTokens);
    const loreTok = tokenizeForRetrieval(activeLoreText, excludedTokens);

    const unique = (arr) => [...new Set(arr)];
    addQueryTokens(unique(r3Tok.unigrams), 2.0);
    addQueryTokens(unique(r3Tok.bigrams), 2.0);
    addQueryTokens(unique(e5Tok.unigrams), 1.0);
    addQueryTokens(unique(e5Tok.bigrams), 1.0);
    addQueryTokens(unique(loreTok.unigrams), 1.8);
    addQueryTokens(unique(loreTok.bigrams), 1.8);

    // Pre-tokenize entire olderPool for stable IDF and avgdl
    const N = olderPool.length;
    const dfMap = new Map();
    const docsByIdx = new Array(N);
    let totalDocLen = 0;

    for (let i = 0; i < N; i++) {
      const b = olderPool[i];
      const textCombined = `${r(b.content || "")}\n${(b.keywords || []).join(" ")}`;
      const tok = tokenizeForRetrieval(textCombined, excludedTokens);
      const tf = new Map();
      for (const t of tok.unigrams) {
        tf.set(t, (tf.get(t) || 0) + 1);
      }
      for (const bg of tok.bigrams) {
        tf.set(bg, (tf.get(bg) || 0) + 1);
      }
      const docLen = tok.unigrams.length + tok.bigrams.length;
      totalDocLen += docLen;
      docsByIdx[i] = { tf, docLen };

      for (const t of tf.keys()) {
        dfMap.set(t, (dfMap.get(t) || 0) + 1);
      }
    }

    const avgdl = Math.max(1, totalDocLen / Math.max(1, N));
    const k1 = 1.2;
    const bParam = 0.75;
    const scored = [];

    for (const entry of candidateEntries) {
      const doc = docsByIdx[entry.idx];
      let score = 0;
      const bm25Hits = [];

      for (const [term, qWeight] of queryWeights.entries()) {
        const tf = doc.tf.get(term);
        if (!tf) continue;
        const df = dfMap.get(term) || 1;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const denom = tf + k1 * (1 - bParam + bParam * (doc.docLen / avgdl));
        const isBigram = term.includes(" ");
        const contrib = idf * ((tf * (k1 + 1)) / denom) * qWeight * (isBigram ? 1.25 : 1.0);
        score += contrib;
        if (!isBigram) {
          bm25Hits.push({ term, contrib });
        }
      }

      const matchedTerms = [];
      const seenMatched = new Set();
      const kwList = Array.isArray(entry.block.keywords) ? entry.block.keywords : [];

      for (const kw of kwList) {
        const cleanKw = String(kw || "").trim();
        const lowerKw = cleanKw.toLowerCase();
        if (!cleanKw || excludedFullLower.has(lowerKw) || seenMatched.has(lowerKw)) continue;
        let kwWeight = 0;
        if (recent3Text && matchesKeywordPhrase(recent3Text, cleanKw)) {
          kwWeight = Math.max(kwWeight, 2.0);
        } else if (earlier5Text && matchesKeywordPhrase(earlier5Text, cleanKw)) {
          kwWeight = Math.max(kwWeight, 1.0);
        }
        if (activeLoreText && matchesKeywordPhrase(activeLoreText, cleanKw)) {
          kwWeight += 1.8;
        }
        if (kwWeight > 0) {
          score += 3.2 * kwWeight;
          seenMatched.add(lowerKw);
          matchedTerms.push(cleanKw);
        }
      }

      const finalMatched =
        matchedTerms.length > 0
          ? matchedTerms.slice(0, 4)
          : bm25Hits
              .sort((a, b) => b.contrib - a.contrib)
              .slice(0, 3)
              .map((h) => h.term);

      scored.push({
        ...entry,
        score: Math.round(score * 100) / 100,
        matchedTerms: finalMatched,
      });
    }

    scored.sort((a, b) => b.score - a.score || b.idx - a.idx);

    const pickedKeys = new Set();
    for (const item of scored) {
      if (item.score >= MIN_RETRIEVAL_SCORE && recalledEntries.length < config.retrievedSummaryCount) {
        recalledEntries.push(item);
        pickedKeys.add(item.key);
        blockStatuses.set(item.key, {
          role: "recalled",
          score: item.score,
          matchedTerms: item.matchedTerms,
        });
      }
    }

    for (const item of scored) {
      if (!pickedKeys.has(item.key)) {
        blockStatuses.set(item.key, {
          role: "archived",
          score: item.score,
          matchedTerms: [],
        });
      }
    }
  } else {
    for (const entry of candidateEntries) {
      blockStatuses.set(entry.key, { role: "archived", score: 0, matchedTerms: [] });
    }
  }

  // Merge pinned + recalled and sort strictly chronologically by original index
  const combinedOlder = [
    ...pinnedOlder.map((p) => ({ block: p.block, idx: p.idx })),
    ...recalledEntries.map((rItem) => ({ block: rItem.block, idx: rItem.idx })),
  ].sort((a, b) => a.idx - b.idx);

  const retrievedBlocks = combinedOlder.map((item) => item.block);

  const masterSummary =
    config.masterSummaryEnabled &&
    olderPool.length > 0 &&
    chat?.masterSummary?.content?.trim()
      ? chat.masterSummary
      : null;

  const stateCard =
    config.stateCardEnabled && chat?.stateCard?.content?.trim()
      ? chat.stateCard
      : null;

  const tempSelection = { stateCard, masterSummary, recentBlocks, retrievedBlocks };
  const semiStaticText = formatSemiStaticMemoryForPrompt(tempSelection, r);
  const retrievedText = formatRetrievedMemoryForPrompt(tempSelection, r);

  const stateCardTokens = stateCard ? estimateTokens(r(stateCard.content)) + 20 : 0;
  const masterSummaryTokens = masterSummary ? estimateTokens(r(masterSummary.content)) + 20 : 0;
  const recentBlocksTokens = recentBlocks.reduce(
    (sum, b) => sum + estimateTokens(r(b.content)) + 10,
    recentBlocks.length > 0 ? 22 : 0
  );
  const retrievedBlocksTokens = retrievedBlocks.reduce(
    (sum, b) => sum + estimateTokens(r(b.content)) + 10,
    retrievedBlocks.length > 0 ? 22 : 0
  );
  const totalMemoryTokens =
    estimateTokens(semiStaticText) + estimateTokens(retrievedText);

  return {
    stateCard,
    masterSummary,
    recentBlocks,
    retrievedBlocks,
    blockStatuses,
    olderCount: olderPool.length,
    totalBlocks: blocks.length,
    activeBlockCount: recentBlocks.length + retrievedBlocks.length,
    tokens: {
      stateCard: stateCardTokens,
      masterSummary: masterSummaryTokens,
      recentBlocks: recentBlocksTokens,
      retrievedBlocks: retrievedBlocksTokens,
      total: totalMemoryTokens,
    },
  };
}

// --- PROMPT FORMATTING ---

export function formatSemiStaticMemoryForPrompt(selection, replaceFn) {
  if (!selection) return "";
  const sections = [];

  if (selection.masterSummary?.content?.trim()) {
    sections.push(
      [
        "[STORY SYNOPSIS — EARLIER ARCS]",
        "High-level chronological summary of earlier arcs before the recent memory blocks:",
        replaceFn(selection.masterSummary.content),
      ].join("\n")
    );
  }

  if (Array.isArray(selection.recentBlocks) && selection.recentBlocks.length > 0) {
    const lines = [
      "[RECENT MEMORY BLOCKS — CHRONOLOGICAL]",
      "The following blocks summarize recent archived events from this roleplay. Maintain continuity with them:",
    ];
    selection.recentBlocks.forEach((block, idx) => {
      const label = block.rangeLabel ? ` (${block.rangeLabel})` : ` #${idx + 1}`;
      lines.push(`\n### Memory Block${label}`);
      lines.push(replaceFn(block.content));
    });
    sections.push(lines.join("\n"));
  }

  if (selection.stateCard?.content?.trim()) {
    sections.push(
      [
        "[CURRENT STORY STATE — PINNED FACTS]",
        "Authoritative tracker of current locations, cast status, active goals, promises, and key items; update naturally as new events occur:",
        replaceFn(selection.stateCard.content),
      ].join("\n")
    );
  }

  return sections.join("\n\n");
}

export function formatRetrievedMemoryForPrompt(selection, replaceFn) {
  if (!selection || !Array.isArray(selection.retrievedBlocks) || selection.retrievedBlocks.length === 0) {
    return "";
  }

  const lines = [
    "[RECALLED PAST MEMORIES — RELEVANT ARCHIVE]",
    "Older archived events recalled because they relate to the current scene. Maintain continuity with them:",
  ];

  selection.retrievedBlocks.forEach((block, idx) => {
    const label = block.rangeLabel ? ` (${block.rangeLabel})` : ` #${idx + 1}`;
    lines.push(`\n### Recalled Memory${label}`);
    lines.push(replaceFn(block.content));
  });

  return lines.join("\n");
}

// Backwards-compatible formatter
export function formatSummariesForPrompt(summaryBlocks, replaceFn) {
  if (!Array.isArray(summaryBlocks) || summaryBlocks.length === 0) return "";

  const lines = [
    "[PAST EVENTS MEMORY — CHRONOLOGICAL SUMMARY]",
    "The following blocks summarize earlier events from this roleplay. Maintain continuity with them:",
  ];

  summaryBlocks.forEach((block, idx) => {
    lines.push(`\n### Memory Block ${idx + 1}${block.rangeLabel ? ` (${block.rangeLabel})` : ""}`);
    lines.push(replaceFn(block.content));
  });

  return lines.join("\n");
}

// --- COMPRESSION PLANNING ---

export function computeCompressionPlan({
  chat,
  bot,
  persona,
  overheadTokens = 0,
  memoryTokens = 0,
  memoryConfig = null,
}) {
  const config = normalizeMemoryConfig(memoryConfig);
  const charName = bot?.name || "Character";
  const userName = persona?.name || "User";
  const r = (t) => replacePlaceholders(t, charName, userName);

  const safeContextTokens = config.safeContextTokens;
  const triggerTokens = Math.floor(safeContextTokens * config.triggerRatio);
  const targetTokens = Math.floor(safeContextTokens * config.targetRatio);
  const maxActiveMessages = Math.max(config.keepRecentMessages + 60, 120);

  const activeMessages = getActiveHistorySlice(chat);
  const activeMessageCount = activeMessages.length;
  const activeMessagesTokens = estimateMessagesTokens(activeMessages, r);
  const totalTokens = overheadTokens + memoryTokens + activeMessagesTokens + OUTPUT_RESERVE_TOKENS;

  const shouldTrigger =
    totalTokens >= triggerTokens || activeMessageCount >= maxActiveMessages;

  let effectiveKeepCount = config.keepRecentMessages;
  if (
    totalTokens >= triggerTokens &&
    activeMessageCount - effectiveKeepCount < MIN_CHUNK_MESSAGES
  ) {
    const targetActiveBudget = Math.max(
      0,
      targetTokens - overheadTokens - memoryTokens - OUTPUT_RESERVE_TOKENS
    );
    let running = 0;
    let fitCount = 0;
    for (let i = activeMessages.length - 1; i >= 0; i--) {
      const msgTok = estimateMessageTokens(activeMessages[i], r);
      if (fitCount >= HARD_MIN_KEEP_MESSAGES && running + msgTok > targetActiveBudget) {
        break;
      }
      running += msgTok;
      fitCount++;
      if (fitCount >= config.keepRecentMessages) break;
    }
    effectiveKeepCount = Math.max(
      HARD_MIN_KEEP_MESSAGES,
      Math.min(config.keepRecentMessages, fitCount)
    );
  }

  const archivableCount = Math.max(0, activeMessageCount - effectiveKeepCount);

  return {
    config,
    safeContextTokens,
    triggerTokens,
    targetTokens,
    maxActiveMessages,
    activeMessageCount,
    activeMessagesTokens,
    overheadTokens,
    memoryTokens,
    outputReserveTokens: OUTPUT_RESERVE_TOKENS,
    totalTokens,
    usageRatio: safeContextTokens > 0 ? totalTokens / safeContextTokens : 0,
    triggerProgressRatio: triggerTokens > 0 ? totalTokens / triggerTokens : 0,
    shouldTrigger,
    effectiveKeepCount,
    archivableCount,
  };
}

export function pickNextChunkSize(activeMessages, maxArchivable, config, replaceFn = null) {
  if (!Array.isArray(activeMessages) || maxArchivable <= 0) return 0;
  const limit = Math.min(maxArchivable, config.chunkMaxMessages);
  const minTake = Math.min(MIN_CHUNK_MESSAGES, maxArchivable);

  let count = 0;
  let runningTokens = 0;
  while (count < limit) {
    const msgTok = estimateMessageTokens(activeMessages[count], replaceFn);
    if (count >= minTake && runningTokens + msgTok > config.chunkMaxTokens) {
      break;
    }
    runningTokens += msgTok;
    count++;
  }

  // Orphan smoothing: avoid leaving fewer than MIN_CHUNK_MESSAGES archivable messages behind
  const remaining = maxArchivable - count;
  if (remaining > 0 && remaining < MIN_CHUNK_MESSAGES) {
    const maxSmoothMsgs = Math.ceil(config.chunkMaxMessages * 1.25);
    const maxSmoothToks = Math.ceil(config.chunkMaxTokens * 1.25);
    if (maxArchivable <= maxSmoothMsgs) {
      let totalTok = runningTokens;
      for (let i = count; i < maxArchivable; i++) {
        totalTok += estimateMessageTokens(activeMessages[i], replaceFn);
      }
      if (totalTok <= maxSmoothToks) {
        count = maxArchivable;
      }
    }
  }

  return Math.max(1, count);
}

// --- LLM ARCHIVIST HELPERS ---

export function resolveMemoryModel(settings, bot, chat) {
  return (
    settings?.summaryModel?.trim() ||
    chat?.settings?.modelSlug?.trim() ||
    bot?.modelSlug?.trim() ||
    settings?.chatModel?.trim() ||
    ""
  );
}

function formatTranscript(messages, charName, userName) {
  const r = (t) => replacePlaceholders(t, charName, userName);
  return messages
    .map((msg) => {
      const speaker = msg.role === "assistant" ? charName : userName;
      const idx = Number.isInteger(msg.activeSwipe) ? msg.activeSwipe : 0;
      const text = r(msg.swipes?.[idx] || "").trim();
      return text ? `${speaker}: ${text}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export async function summarizeMessageBatch({
  apiKey,
  model,
  botName,
  userName,
  messagesBatch,
  allowFallbacks = true,
}) {
  const transcript = formatTranscript(messagesBatch, botName, userName);

  const messages = [
    {
      role: "system",
      content:
        `You are a neutral, objective fictional narrative archivist summarizing a private creative roleplay excerpt (which may include horror, thriller, combat, or dark fantasy themes) between ${botName} and ${userName}.\n` +
        `Summarize the excerpt into one dense, chronological narrative paragraph (150–250 words).\n` +
        `Preserve: key actions, injuries, decisions, emotional shifts, promises, revealed secrets, location changes, and items acquired.\n` +
        `Omit: filler prose, repetitive dialogue, commentary, or disclaimers. Write in past tense, third-person objective style.\n` +
        `On the very last line, add:\n` +
        `KEYWORDS: 6 to 12 comma-separated distinctive NPC names, locations, factions, items, secrets, or event tags (exclude ${botName} and ${userName})`,
    },
    {
      role: "user",
      content: `Summarize this fictional roleplay segment:\n\n${transcript}`,
    },
  ];

  const raw = await requestCompletion({
    apiKey,
    model,
    messages,
    temperature: 0.3,
    maxTokens: 900,
    allowFallbacks,
  });

  return parseSummaryAndKeywords(raw, [botName, userName]);
}

export async function updateMasterSummary({
  apiKey,
  model,
  botName,
  userName,
  existingMaster = "",
  newBlocks = [],
  allowFallbacks = true,
}) {
  const blocksText = newBlocks
    .map((b, i) => `### ${b.rangeLabel || `Block ${i + 1}`}\n${b.content}`)
    .join("\n\n");

  const userParts = [];
  if (existingMaster?.trim()) {
    userParts.push(`Existing Master Synopsis:\n${existingMaster.trim()}`);
  }
  userParts.push(`New Archived Blocks to Integrate:\n${blocksText}`);
  userParts.push(`Updated Master Synopsis (250–450 words max):`);

  const messages = [
    {
      role: "system",
      content:
        `You are a neutral, objective fictional narrative archivist maintaining a high-level Master Story Synopsis for a private creative roleplay between ${botName} and ${userName}.\n` +
        `Integrate the existing synopsis (if provided) and the newly aged-out chronological blocks into a single cohesive macro synopsis (250–450 words max).\n` +
        `Preserve major plot arcs, turning points, alliances, rivalries, deaths, lasting injuries, revealed secrets, and world shifts in chronological order.\n` +
        `Omit micro-dialogue, filler prose, commentary, or disclaimers. Write in past tense, third-person objective style.`,
    },
    {
      role: "user",
      content: userParts.join("\n\n"),
    },
  ];

  const raw = await requestCompletion({
    apiKey,
    model,
    messages,
    temperature: 0.3,
    maxTokens: 1100,
    allowFallbacks,
  });

  return cleanSummaryText(raw);
}

export async function updateStateCard({
  apiKey,
  model,
  botName,
  userName,
  existingStateCard = "",
  newSummaryBlocks = [],
  recentMessages = [],
  allowFallbacks = true,
}) {
  const userParts = [];
  if (existingStateCard?.trim()) {
    userParts.push(`Current Pinned State Card:\n${existingStateCard.trim()}`);
  }
  if (Array.isArray(newSummaryBlocks) && newSummaryBlocks.length > 0) {
    const blocksText = newSummaryBlocks
      .map((b, i) => `### ${b.rangeLabel || `Block ${i + 1}`}\n${b.content}`)
      .join("\n\n");
    userParts.push(`Recent Archived Summary Blocks:\n${blocksText}`);
  }
  if (Array.isArray(recentMessages) && recentMessages.length > 0) {
    const transcript = formatTranscript(recentMessages, botName, userName);
    if (transcript) {
      userParts.push(`Latest Verbatim Scene Excerpt:\n${transcript}`);
    }
  }
  userParts.push(`Updated Pinned State Card (120–220 words max):`);

  const messages = [
    {
      role: "system",
      content:
        `You are a neutral, objective continuity tracker maintaining a compact Pinned Story State Card for a private creative roleplay between ${botName} and ${userName}.\n` +
        `Update the state card using these exact plain-text labeled sections (no markdown headers, no commentary):\n` +
        `Location & Time:\n` +
        `Characters & Status:\n` +
        `Active Goals & Threads:\n` +
        `Promises & Secrets:\n` +
        `Key Items:\n\n` +
        `Keep it tight (120–220 words max). Preserve facts that remain true, update anything that changed, and remove resolved threads or discarded items. Write "None" if a section is empty.`,
    },
    {
      role: "user",
      content: userParts.join("\n\n"),
    },
  ];

  const raw = await requestCompletion({
    apiKey,
    model,
    messages,
    temperature: 0.3,
    maxTokens: 700,
    allowFallbacks,
  });

  return cleanSummaryText(raw);
}

// --- ORCHESTRATION ---

export async function processRollingMemory({
  chat,
  bot,
  persona,
  settings,
  overheadTokens = 0,
  evaluatedLore = [],
  onStatus,
  forceOneChunk = false,
}) {
  if (!chat || !bot) {
    return { compressed: false, blocksAdded: 0, masterUpdated: false, stateCardUpdated: false, warnings: [] };
  }
  if (!Array.isArray(chat.summaryBlocks)) chat.summaryBlocks = [];
  chat.archivedCount = getSafeArchivedCount(chat);

  const config = normalizeMemoryConfig(settings?.memoryConfig);
  const model = resolveMemoryModel(settings, bot, chat);

  if (!settings?.apiKey?.trim() || !model) {
    if (forceOneChunk) throw new Error("Missing API key or summarizer model slug.");
    return { compressed: false, blocksAdded: 0, masterUpdated: false, stateCardUpdated: false, warnings: [] };
  }

  const charName = bot.name;
  const userName = persona?.name || "User";
  const r = (t) => replacePlaceholders(t, charName, userName);
  const allowFallbacks = settings.allowFallbacks !== false;

  const evalCurrent = () => {
    const activeSlice = getActiveHistorySlice(chat);
    const selection = selectMemoryForPrompt({
      chat,
      bot,
      persona,
      historySlice: activeSlice,
      evaluatedLore,
      memoryConfig: config,
    });
    const plan = computeCompressionPlan({
      chat,
      bot,
      persona,
      overheadTokens,
      memoryTokens: selection.tokens.total,
      memoryConfig: config,
    });
    return { activeSlice, selection, plan };
  };

  let { activeSlice, plan } = evalCurrent();

  if (!forceOneChunk && !plan.shouldTrigger) {
    return { compressed: false, blocksAdded: 0, masterUpdated: false, stateCardUpdated: false, warnings: [] };
  }

  if (forceOneChunk) {
    const manualArchivable = Math.max(0, activeSlice.length - config.keepRecentMessages);
    if (manualArchivable < MIN_CHUNK_MESSAGES) {
      return { compressed: false, blocksAdded: 0, masterUpdated: false, stateCardUpdated: false, warnings: [] };
    }
  }

  let chunksCreated = 0;
  const newlyCreatedBlocks = [];
  const warnings = [];

  while (true) {
    const maxArchivable = forceOneChunk
      ? Math.max(0, activeSlice.length - config.keepRecentMessages)
      : plan.archivableCount;

    const shouldContinue = forceOneChunk
      ? chunksCreated === 0 && maxArchivable >= MIN_CHUNK_MESSAGES
      : chunksCreated < MAX_CHUNKS_PER_PASS &&
        maxArchivable >= MIN_CHUNK_MESSAGES &&
        (plan.totalTokens > plan.targetTokens || plan.activeMessageCount > plan.maxActiveMessages);

    if (!shouldContinue) break;

    const chunkSize = pickNextChunkSize(activeSlice, maxArchivable, config, r);
    const startIdx = chat.archivedCount;
    const endIdx = Math.min(chat.messages.length, startIdx + chunkSize);
    if (endIdx <= startIdx) break;

    const batch = chat.messages.slice(startIdx, endIdx);
    const rangeLabel = `Msgs ${startIdx + 1}–${endIdx}`;

    onStatus?.(`Summarizing ${rangeLabel}...`);
    const { content, keywords } = await summarizeMessageBatch({
      apiKey: settings.apiKey,
      model,
      botName: charName,
      userName,
      messagesBatch: batch,
      allowFallbacks,
    });

    const newBlock = {
      id: uid("sum"),
      content,
      keywords,
      rangeLabel,
      startCount: startIdx + 1,
      endCount: endIdx,
      tokenEstimate: estimateTokens(content),
      createdAt: Date.now(),
    };

    chat.summaryBlocks.push(newBlock);
    chat.archivedCount = endIdx;
    newlyCreatedBlocks.push(newBlock);
    chunksCreated++;

    ({ activeSlice, plan } = evalCurrent());
  }

  let masterUpdated = false;
  let stateCardUpdated = false;

  // 1. Incremental Master Synopsis update (isolated try/catch)
  if (config.masterSummaryEnabled) {
    const olderCount = Math.max(0, chat.summaryBlocks.length - config.recentSummaryCount);
    const prevCovered = Number(chat.masterSummary?.coveredBlockCount) || 0;
    if (olderCount > 0 && prevCovered < olderCount) {
      const newlyAged = chat.summaryBlocks.slice(prevCovered, olderCount);
      try {
        onStatus?.("Updating Master Story Synopsis...");
        const masterText = await updateMasterSummary({
          apiKey: settings.apiKey,
          model,
          botName: charName,
          userName,
          existingMaster: chat.masterSummary?.content || "",
          newBlocks: newlyAged,
          allowFallbacks,
        });
        if (masterText) {
          const lastAgedIdx = olderCount - 1;
          chat.masterSummary = {
            content: masterText,
            coveredBlockCount: olderCount,
            coveredEndCount: getBlockEndCount(
              chat.summaryBlocks[lastAgedIdx],
              lastAgedIdx,
              chat.summaryBlocks.length,
              chat.archivedCount
            ),
            updatedAt: Date.now(),
          };
          masterUpdated = true;
        }
      } catch (err) {
        warnings.push(`Master Synopsis update failed: ${err.message}`);
      }
    }
  }

  // 2. Auto-update Pinned State Card unless locked (isolated try/catch)
  if (config.stateCardEnabled && newlyCreatedBlocks.length > 0 && !chat.stateCard?.locked) {
    try {
      onStatus?.("Updating Pinned State Card...");
      const stateText = await updateStateCard({
        apiKey: settings.apiKey,
        model,
        botName: charName,
        userName,
        existingStateCard: chat.stateCard?.content || "",
        newSummaryBlocks: newlyCreatedBlocks,
        recentMessages: [],
        allowFallbacks,
      });
      if (stateText) {
        chat.stateCard = {
          content: stateText,
          endCount: chat.archivedCount,
          locked: false,
          updatedAt: Date.now(),
        };
        stateCardUpdated = true;
      }
    } catch (err) {
      warnings.push(`State Card update failed: ${err.message}`);
    }
  }

  return {
    compressed: chunksCreated > 0 || masterUpdated || stateCardUpdated,
    blocksAdded: chunksCreated,
    masterUpdated,
    stateCardUpdated,
    warnings,
  };
}

export async function rebuildMasterSummary({ chat, bot, persona, settings, onStatus }) {
  if (!chat || !bot) return { updated: false, reason: "No active chat." };
  const blocks = Array.isArray(chat.summaryBlocks) ? chat.summaryBlocks : [];
  const config = normalizeMemoryConfig(settings?.memoryConfig);
  const olderCount = Math.max(0, blocks.length - config.recentSummaryCount);

  if (olderCount === 0) {
    chat.masterSummary = null;
    return {
      updated: false,
      reason: "All blocks already fit in the Recent Detailed window.",
    };
  }

  const model = resolveMemoryModel(settings, bot, chat);
  if (!settings?.apiKey?.trim() || !model) {
    throw new Error("Missing API key or summarizer model slug.");
  }

  const charName = bot.name;
  const userName = persona?.name || "User";
  const allowFallbacks = settings.allowFallbacks !== false;

  let masterText = "";
  const BATCH_SIZE = 10;
  for (let i = 0; i < olderCount; i += BATCH_SIZE) {
    const slice = blocks.slice(i, Math.min(olderCount, i + BATCH_SIZE));
    onStatus?.(
      `Rebuilding Master Synopsis (${i + 1}–${Math.min(olderCount, i + BATCH_SIZE)} / ${olderCount})...`
    );
    masterText = await updateMasterSummary({
      apiKey: settings.apiKey,
      model,
      botName: charName,
      userName,
      existingMaster: masterText,
      newBlocks: slice,
      allowFallbacks,
    });
  }

  const lastAgedIdx = olderCount - 1;
  chat.masterSummary = {
    content: masterText,
    coveredBlockCount: olderCount,
    coveredEndCount: getBlockEndCount(
      blocks[lastAgedIdx],
      lastAgedIdx,
      blocks.length,
      getSafeArchivedCount(chat)
    ),
    updatedAt: Date.now(),
  };

  return { updated: true };
}

export async function refreshStateCard({ chat, bot, persona, settings, onStatus }) {
  if (!chat || !bot) return { updated: false };
  const model = resolveMemoryModel(settings, bot, chat);
  if (!settings?.apiKey?.trim() || !model) {
    throw new Error("Missing API key or summarizer model slug.");
  }

  const blocks = Array.isArray(chat.summaryBlocks) ? chat.summaryBlocks : [];
  const newestBlocks = blocks.slice(-3);
  const recentMessages = getActiveHistorySlice(chat).slice(-12);

  if (newestBlocks.length === 0 && recentMessages.length === 0) {
    return { updated: false, reason: "No messages or memory blocks to track yet." };
  }

  onStatus?.("Refreshing Pinned State Card...");
  const stateText = await updateStateCard({
    apiKey: settings.apiKey,
    model,
    botName: bot.name,
    userName: persona?.name || "User",
    existingStateCard: chat.stateCard?.content || "",
    newSummaryBlocks: newestBlocks,
    recentMessages,
    allowFallbacks: settings.allowFallbacks !== false,
  });

  if (!stateText) {
    return { updated: false, reason: "Model returned empty state card." };
  }

  chat.stateCard = {
    content: stateText,
    endCount: Array.isArray(chat.messages) ? chat.messages.length : 0,
    locked: Boolean(chat.stateCard?.locked),
    updatedAt: Date.now(),
  };

  return { updated: true };
}
