import { requestCompletion } from "./api.js";
import { LORE_TYPES, MAX_LORE_PIECES } from "./lore.js";
import { uid } from "./db.js";

const VALID_TYPE_KEYS = new Set(LORE_TYPES.map((t) => t.key));

const TYPE_ALIASES = {
  char: "character",
  characters: "character",
  npc: "character",
  person: "character",
  setting: "premise",
  plot: "premise",
  world: "premise",
  species: "race",
  races: "race",
  faction: "race",
  place: "location",
  locations: "location",
  area: "location",
  rule: "rules",
  law: "rules",
  magic: "rules",
  system: "rules",
  item: "items",
  object: "items",
  weapon: "items",
  artifact: "items",
};

function normalizeLoreType(rawType) {
  const clean = String(rawType || "").trim().toLowerCase();
  if (VALID_TYPE_KEYS.has(clean)) return clean;
  return TYPE_ALIASES[clean] || "premise";
}

export function buildCookerMessages({ premise, referenceDocs, rawPaste }) {
  const systemPrompt = `You are an expert interactive fiction architect and RPG scenario designer.
Your job is to transform a user's rough premise and optional reference/wiki files into a ready-to-play roleplay bot configuration.

Return ONLY a single valid JSON object matching this exact schema (no markdown fences, no commentary before or after):
{
  "name": "Short Bot or Scenario Name",
  "description": "Clear, vivid core identity of {{char}} (or the primary cast/narrator) and immediate context. Write in concise, information-dense prose.",
  "greeting": "The opening roleplay message that kicks off the scene, following any greeting direction given by the user. Strictly use \\"double quotes\\" ONLY for spoken dialogue and *single asterisks* ONLY for actions, expressions, or narration.",
  "customInstruction": "Concise scenario-specific style rules, character voice traits, pacing cues, or behavioral guidelines.",
  "lore": [
    {
      "type": "character | premise | race | location | rules | items",
      "name": "Entry Name",
      "keywords": ["trigger1", "trigger2", "trigger3"],
      "alwaysActive": false,
      "content": "Concise, high-signal canon details injected when this entry activates."
    }
  ]
}

CRITICAL RULES:
1. Valid "type" values are strictly: "character", "premise", "race", "location", "rules", "items".
2. Generate between 2 and ${MAX_LORE_PIECES} lore pieces based on the richness of the source material. Never pad with useless filler, and never exceed ${MAX_LORE_PIECES} items.
3. Extract distinct side characters, locations, special items, species/races, world/scenario rules, and overarching premise into separate lore pieces so the scene injector can load only what is currently relevant.
4. Set "alwaysActive": true ONLY for foundational "premise" or universal "rules" entries that apply throughout the entire roleplay. Set "alwaysActive": false for "character", "race", "location", and "items".
5. For every non-alwaysActive lore piece, include 3 to 6 natural lowercase trigger keywords (names, nicknames, titles, key objects/terms) that would naturally appear in chat when that lore becomes relevant.
6. Use {{char}} and {{user}} placeholders naturally where helpful.
7. Ensure the JSON is strictly valid (escape internal quotes as \\" and newlines inside strings as \\n).`;

  const userParts = [];

  userParts.push(`=== USER PREMISE & GREETING DIRECTION ===\n${premise.trim()}`);

  if (referenceDocs && referenceDocs.length > 0) {
    userParts.push("=== ATTACHED REFERENCE / WIKI FILES ===");
    for (const doc of referenceDocs) {
      userParts.push(`--- File: ${doc.name} ---\n${doc.text.trim()}`);
    }
  }

  if (rawPaste && rawPaste.trim()) {
    userParts.push(`=== PASTED REFERENCE NOTES ===\n${rawPaste.trim()}`);
  }

  userParts.push(
    "Generate the complete JSON bot configuration now. Output raw JSON only."
  );

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userParts.join("\n\n") },
  ];
}

function extractJsonString(rawText) {
  let cleaned = String(rawText || "").trim();

  // Strip reasoning blocks if a thinking model was used
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  // 1. Prefer a fenced code block anywhere in the reply (ignores chatty intro text)
  const fenceMatch = cleaned.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }

  // 2. Find the real JSON object start (`{` followed by `"`) so {{char}} / {{user}} are skipped
  const jsonStartMatch = cleaned.match(/\{\s*"/);
  const firstBrace = jsonStartMatch ? jsonStartMatch.index : -1;
  const lastBrace = cleaned.lastIndexOf("}");

  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    console.error("[Bot Cooker] Raw model output:", rawText);
    const preview = cleaned.replace(/\s+/g, " ").slice(0, 120);
    throw new Error(`Model did not return JSON. Reply started with: "${preview}"`);
  }

  return cleaned.slice(firstBrace, lastBrace + 1);
}

export function parseCookedBot(rawText) {
  const jsonStr = extractJsonString(rawText);

  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    // Minor cleanup pass for trailing commas before } or ]
    const repaired = jsonStr.replace(/,\s*([}\]])/g, "$1");
    try {
      parsed = JSON.parse(repaired);
    } catch (err) {
      console.error("[Bot Cooker] Raw model output:", rawText);
      throw new Error(`Could not parse model JSON output: ${err.message}`);
    }
  }

  const rawLore = Array.isArray(parsed.lore) ? parsed.lore : [];
  const normalizedLore = rawLore
    .slice(0, MAX_LORE_PIECES)
    .map((entry) => {
      const type = normalizeLoreType(entry?.type);
      const typeDef = LORE_TYPES.find((t) => t.key === type);
      const keywords = Array.isArray(entry?.keywords)
        ? entry.keywords.map((k) => String(k).trim()).filter(Boolean)
        : typeof entry?.keywords === "string"
        ? entry.keywords.split(",").map((k) => k.trim()).filter(Boolean)
        : [];

      return {
        id: uid("lore"),
        type,
        name: String(entry?.name || "Untitled Lore").trim(),
        keywords,
        alwaysActive:
          typeof entry?.alwaysActive === "boolean"
            ? entry.alwaysActive
            : Boolean(typeDef?.defaultAlways),
        content: String(entry?.content || "").trim(),
      };
    })
    .filter((item) => item.name && item.content);

  return {
    name: String(parsed.name || "Untitled Bot").trim(),
    description: String(parsed.description || "").trim(),
    greeting: String(parsed.greeting || "").trim(),
    customInstruction: String(parsed.customInstruction || "").trim(),
    lore: normalizedLore,
  };
}

  const rawLore = Array.isArray(parsed.lore) ? parsed.lore : [];
  const normalizedLore = rawLore
    .slice(0, MAX_LORE_PIECES)
    .map((entry) => {
      const type = normalizeLoreType(entry?.type);
      const typeDef = LORE_TYPES.find((t) => t.key === type);
      const keywords = Array.isArray(entry?.keywords)
        ? entry.keywords.map((k) => String(k).trim()).filter(Boolean)
        : typeof entry?.keywords === "string"
        ? entry.keywords.split(",").map((k) => k.trim()).filter(Boolean)
        : [];

      return {
        id: uid("lore"),
        type,
        name: String(entry?.name || "Untitled Lore").trim(),
        keywords,
        alwaysActive:
          typeof entry?.alwaysActive === "boolean"
            ? entry.alwaysActive
            : Boolean(typeDef?.defaultAlways),
        content: String(entry?.content || "").trim(),
      };
    })
    .filter((item) => item.name && item.content);

  return {
    name: String(parsed.name || "Untitled Bot").trim(),
    description: String(parsed.description || "").trim(),
    greeting: String(parsed.greeting || "").trim(),
    customInstruction: String(parsed.customInstruction || "").trim(),
    lore: normalizedLore,
  };
}

export async function cookBotWithAI({
  apiKey,
  model,
  premise,
  referenceDocs,
  rawPaste,
  signal,
}) {
  const messages = buildCookerMessages({ premise, referenceDocs, rawPaste });
  const rawOutput = await requestCompletion({
    apiKey,
    model,
    messages,
    temperature: 0.7,
    signal,
  });
  return parseCookedBot(rawOutput);
}