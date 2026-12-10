import { uid } from "./db.js";
import { LORE_TYPES } from "./lore.js";

const VALID_LORE_TYPES = new Set(LORE_TYPES.map((t) => t.key));

function cleanKeyList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((k) => String(k || "").trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw.split(",").map((k) => k.trim()).filter(Boolean);
  }
  return [];
}

function inferLoreType(entry, alwaysActive) {
  const explicit = String(entry?.type || "").trim().toLowerCase();
  if (VALID_LORE_TYPES.has(explicit)) return explicit;

  const title = String(entry?.comment || entry?.name || "").toLowerCase();
  const order = Number(entry?.insertion_order);

  if (/\b(rule|rules|law|magic|system|mechanic|combat|power)\b/.test(title)) return "rules";
  if (/\b(item|items|weapon|artifact|relic|gear|tool|potion)\b/.test(title)) return "items";
  if (/\b(race|species|bloodline|clan|tribe|monster|creature)\b/.test(title)) return "race";
  if (/\b(location|place|city|town|room|building|world|realm|school|academy|district|region|base)\b/.test(title)) return "location";
  if (/\b(premise|lore|history|timeline|backstory|plot|secret|arc|event|mystery)\b/.test(title)) return "premise";

  if (alwaysActive || order <= 100) return "rules";
  if (order >= 300 && order < 400) return "location";
  if (order >= 400) return "premise";
  return "character";
}

function convertV2LoreEntries(characterBook) {
  const rawEntries = characterBook?.entries;
  if (!rawEntries) return [];

  const list = Array.isArray(rawEntries) ? rawEntries : Object.values(rawEntries);

  return list
    .filter((entry) => entry && entry.enabled !== false)
    .map((entry, idx) => {
      const keywords = cleanKeyList(entry.keys);
      const secondaryKeywords = cleanKeyList(entry.secondary_keys);
      const alwaysActive = Boolean(entry.constant);
      const name =
        String(entry.comment || entry.name || keywords[0] || `Entry ${idx + 1}`).trim();
      const content = String(entry.content || "").trim();
      const orderNum = Number(entry.insertion_order);
      const position =
        entry.position === "before_char" || entry.extensions?.position === 0
          ? "before_char"
          : "after_char";

      return {
        id: uid("lore"),
        type: inferLoreType(entry, alwaysActive),
        name,
        keywords,
        secondaryKeywords,
        selective: Boolean(entry.selective) && secondaryKeywords.length > 0,
        alwaysActive,
        insertionOrder: Number.isFinite(orderNum) ? orderNum : 200,
        position,
        content,
      };
    })
    .filter((item) => item.content);
}

function normalizeMonolithLore(rawLore) {
  if (!Array.isArray(rawLore)) return [];
  return rawLore
    .map((entry, idx) => {
      const alwaysActive = Boolean(entry?.alwaysActive);
      const orderNum = Number(entry?.insertionOrder);
      return {
        id: uid("lore"),
        type: inferLoreType(entry, alwaysActive),
        name: String(entry?.name || `Entry ${idx + 1}`).trim(),
        keywords: cleanKeyList(entry?.keywords),
        secondaryKeywords: cleanKeyList(entry?.secondaryKeywords),
        selective: Boolean(entry?.selective),
        alwaysActive,
        insertionOrder: Number.isFinite(orderNum) ? orderNum : 200,
        position: entry?.position === "before_char" ? "before_char" : "after_char",
        content: String(entry?.content || "").trim(),
      };
    })
    .filter((item) => item.name && item.content);
}

/**
 * Parses either a SillyTavern V2 ("chara_card_v2"), V1, or Monolith single-bot JSON.
 */
export function parseBotJson(rawText) {
  let cleaned = String(rawText || "").trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  let json;
  try {
    json = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Invalid JSON file: ${err.message}`);
  }

  if (!json || typeof json !== "object") {
    throw new Error("JSON file does not contain a valid bot object.");
  }

  if (json.app === "MonolithRP") {
    throw new Error("That is a full Monolith backup. Import it under API & Backup Settings instead.");
  }

  // SillyTavern V2 Card (chara_card_v2)
  if (json.spec === "chara_card_v2" || (json.data && typeof json.data === "object" && json.data.name)) {
    const d = json.data;
    const name = String(d.name || "").trim();
    if (!name) throw new Error("SillyTavern V2 card is missing data.name.");

    const customInstParts = [
      String(d.system_prompt || "").trim(),
      String(d.post_history_instructions || "").trim(),
    ].filter(Boolean);

    const avatar =
      typeof d.avatar === "string" && d.avatar.startsWith("data:image/")
        ? d.avatar
        : "";

    const rawScanDepth = Number(d.character_book?.scan_depth);

    return {
      id: uid("bot"),
      name,
      avatar,
      modelSlug: "",
      description: String(d.description || "").trim(),
      personality: String(d.personality || "").trim(),
      scenario: String(d.scenario || "").trim(),
      greeting: String(d.first_mes || "").trim(),
      mesExample: String(d.mes_example || "").trim(),
      customInstruction: customInstParts.join("\n\n"),
      loreScanDepth: Number.isFinite(rawScanDepth) && rawScanDepth > 0 ? rawScanDepth : 6,
      lore: convertV2LoreEntries(d.character_book),
    };
  }

  // Monolith Single-Bot JSON or SillyTavern V1 Flat JSON
  const name = String(json.name || "").trim();
  if (!name) {
    throw new Error("Unrecognized bot JSON (missing name).");
  }

  const avatar =
    typeof json.avatar === "string" && json.avatar.startsWith("data:image/")
      ? json.avatar
      : "";

  return {
    id: uid("bot"),
    name,
    avatar,
    modelSlug: String(json.modelSlug || "").trim(),
    description: String(json.description || "").trim(),
    personality: String(json.personality || "").trim(),
    scenario: String(json.scenario || "").trim(),
    greeting: String(json.greeting || json.first_mes || "").trim(),
    mesExample: String(json.mesExample || json.mes_example || "").trim(),
    customInstruction: String(json.customInstruction || json.system_prompt || "").trim(),
    loreScanDepth: Number(json.loreScanDepth) || 6,
    lore: json.character_book
      ? convertV2LoreEntries(json.character_book)
      : normalizeMonolithLore(json.lore),
  };
}