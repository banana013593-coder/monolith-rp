export const MAX_LORE_PIECES = Infinity;

export const LORE_TYPES = [
  { key: "character", label: "Character", defaultAlways: false },
  { key: "premise",   label: "Premise",   defaultAlways: true  },
  { key: "race",      label: "Race / Species", defaultAlways: false },
  { key: "location",  label: "Location",  defaultAlways: false },
  { key: "rules",     label: "Rules",     defaultAlways: true  },
  { key: "items",     label: "Items",     defaultAlways: false },
];

export function getLoreTypeLabel(typeKey) {
  return LORE_TYPES.find((t) => t.key === typeKey)?.label || typeKey;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesTerm(haystackLower, term) {
  const clean = term.trim().toLowerCase();
  if (!clean) return false;
  // Use word boundaries for standard alphanumeric words so "cat" won't match "catch"
  if (/^[a-z0-9\s'-]+$/i.test(clean)) {
    const regex = new RegExp(`\\b${escapeRegex(clean)}\\b`, "i");
    return regex.test(haystackLower);
  }
  return haystackLower.includes(clean);
}

/**
 * Evaluates all lore pieces on a bot against the recent chat window.
 * Returns an array of { piece, active, status, matchedTerm }
 * status: "pinned" | "always" | "matched" | "muted" | "idle"
 */
export function evaluateActiveLore(bot, chat, messagesSlice = null, scanDepth = null) {
  const loreList = Array.isArray(bot?.lore) ? bot.lore : [];
  if (loreList.length === 0) return [];

  const pinned = new Set(chat?.settings?.pinnedLoreIds || []);
  const disabled = new Set(chat?.settings?.disabledLoreIds || []);

  const depth = scanDepth ?? bot?.loreScanDepth ?? 6;
  const allMessages = Array.isArray(chat?.messages) ? chat.messages : [];
  let sourceMessages = messagesSlice ?? allMessages;

  // Pad from messages immediately preceding the active slice if fewer than scanDepth
  if (messagesSlice && sourceMessages.length < depth && allMessages.length > sourceMessages.length) {
    let sliceStartIdx = allMessages.length - sourceMessages.length;
    if (sourceMessages.length > 0) {
      const firstIdx = allMessages.findIndex((m) => m.id === sourceMessages[0].id);
      if (firstIdx !== -1) sliceStartIdx = firstIdx;
    } else if (allMessages.length > 0) {
      const last = allMessages[allMessages.length - 1];
      const lastText = last?.swipes?.[last.activeSwipe] || "";
      if (!lastText.trim()) sliceStartIdx = allMessages.length - 1;
    }
    const padStart = Math.max(0, sliceStartIdx - (depth - sourceMessages.length));
    sourceMessages = [...allMessages.slice(padStart, sliceStartIdx), ...sourceMessages];
  }

  const recentWindow = sourceMessages.slice(-depth);
  const combinedText = recentWindow
    .map((m) => (m.swipes?.[m.activeSwipe] || ""))
    .join("\n")
    .toLowerCase();

  return loreList.map((piece) => {
    if (disabled.has(piece.id)) {
      return { piece, active: false, status: "muted", matchedTerm: null };
    }
    if (pinned.has(piece.id)) {
      return { piece, active: true, status: "pinned", matchedTerm: null };
    }
    if (piece.alwaysActive) {
      return { piece, active: true, status: "always", matchedTerm: null };
    }

    // Use explicit keywords when present; only fall back to entry name if keywords are empty
    const explicitKeys = (piece.keywords || []).filter(Boolean);
    const primaryTerms = explicitKeys.length > 0 ? explicitKeys : [piece.name].filter(Boolean);

    let matchedPrimary = null;
    for (const term of primaryTerms) {
      if (matchesTerm(combinedText, term)) {
        matchedPrimary = term;
        break;
      }
    }

    if (matchedPrimary) {
      // Optional V2 selective logic (AND ANY secondary key)
      const secKeys = (piece.secondaryKeywords || []).filter(Boolean);
      if (piece.selective && secKeys.length > 0) {
        const matchedSecondary = secKeys.find((term) => matchesTerm(combinedText, term));
        if (!matchedSecondary) {
          return { piece, active: false, status: "idle", matchedTerm: null };
        }
        return {
          piece,
          active: true,
          status: "matched",
          matchedTerm: `${matchedPrimary} + ${matchedSecondary}`,
        };
      }
      return { piece, active: true, status: "matched", matchedTerm: matchedPrimary };
    }

    return { piece, active: false, status: "idle", matchedTerm: null };
  });
}

function renderLoreItems(items, replaceFn, headerTitle) {
  if (items.length === 0) return "";

  const sorted = [...items].sort(
    (a, b) => (a.piece.insertionOrder ?? 200) - (b.piece.insertionOrder ?? 200)
  );

  const lines = [
    headerTitle,
    "Treat the following entries as established canon facts:",
  ];

  for (const { piece } of sorted) {
    const typeLabel = getLoreTypeLabel(piece.type);
    lines.push(`\n### [${typeLabel}] ${replaceFn(piece.name)}`);
    lines.push(replaceFn(piece.content));
  }

  return lines.join("\n");
}

export function formatStaticLoreForPrompt(evaluatedList, replaceFn, position = null) {
  const staticItems = evaluatedList.filter((item) => {
    if (!item.active || item.status !== "always") return false;
    if (!position) return true;
    const pos = item.piece.position === "before_char" ? "before_char" : "after_char";
    return pos === position;
  });

  const header =
    position === "before_char"
      ? "[CORE WORLD RULES & PERMANENT LORE]"
      : "[PERMANENT LORE]";

  return renderLoreItems(staticItems, replaceFn, header);
}

export function formatDynamicLoreForPrompt(evaluatedList, replaceFn) {
  const dynamicItems = evaluatedList.filter(
    (item) => item.active && (item.status === "matched" || item.status === "pinned")
  );
  return renderLoreItems(dynamicItems, replaceFn, "[CURRENTLY ACTIVE SCENE LORE]");
}