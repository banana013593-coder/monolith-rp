export const MAX_LORE_PIECES = 25;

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
export function evaluateActiveLore(bot, chat, messagesSlice = null, scanDepth = 6) {
  const loreList = Array.isArray(bot?.lore) ? bot.lore : [];
  if (loreList.length === 0) return [];

  const pinned = new Set(chat?.settings?.pinnedLoreIds || []);
  const disabled = new Set(chat?.settings?.disabledLoreIds || []);

  const sourceMessages = messagesSlice ?? chat?.messages ?? [];
  const recentWindow = sourceMessages.slice(-scanDepth);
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

    // Check name + trigger keywords against recent messages
    const terms = [piece.name, ...(piece.keywords || [])].filter(Boolean);
    for (const term of terms) {
      if (matchesTerm(combinedText, term)) {
        return { piece, active: true, status: "matched", matchedTerm: term };
      }
    }

    return { piece, active: false, status: "idle", matchedTerm: null };
  });
}

export function formatLoreForPrompt(evaluatedList, replaceFn) {
  const activeItems = evaluatedList.filter((item) => item.active);
  if (activeItems.length === 0) return "";

  const grouped = {};
  for (const { piece } of activeItems) {
    if (!grouped[piece.type]) grouped[piece.type] = [];
    grouped[piece.type].push(piece);
  }

  const lines = [
    "[CURRENTLY ACTIVE SCENE LORE]",
    "The following lore pieces are active in the current scene. Treat them as canon facts:",
  ];

  for (const typeDef of LORE_TYPES) {
    const entries = grouped[typeDef.key];
    if (!entries || entries.length === 0) continue;
    lines.push(`\n## ${typeDef.label.toUpperCase()}`);
    for (const entry of entries) {
      lines.push(`- ${replaceFn(entry.name)}: ${replaceFn(entry.content)}`);
    }
  }

  return lines.join("\n");
}