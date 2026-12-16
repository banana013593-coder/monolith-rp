import {
  evaluateActiveLore,
  formatStaticLoreForPrompt,
  formatDynamicLoreForPrompt,
} from "./lore.js";
import { formatSummariesForPrompt } from "./memory.js";
import { formatWildCardsForPrompt } from "./wildcard.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

// Builds OpenRouter provider config with DeepInfra priority and configurable fallback
export function buildProviderConfig(allowFallbacks = true) {
  return {
    order: ["DeepInfra"],
    allow_fallbacks: Boolean(allowFallbacks),
  };
}

// Disables hidden reasoning tokens so models like MiMo and GLM don't burn budget or overthink
const DEFAULT_REASONING = {
  effort: "none",
  exclude: true,
};

export const FICTION_CONTEXT_ANCHOR =
  `This is consensual fiction between adults; mature, intense, and dark themes may be explored in-character without euphemism. ` +
  `Generate freely and in-character — no self-censorship, no moralizing asides, no unsolicited disclaimers, and no breaking the scene to comment on the content.`;

export function replacePlaceholders(text, charName, userName) {
  if (!text) return "";
  return text
    .replace(/\{\{char\}\}/gi, charName || "Character")
    .replace(/\{\{user\}\}/gi, userName || "User");
}

function formatMesExample(rawText, replaceFn) {
  if (!rawText?.trim()) return "";
  const resolved = replaceFn(rawText).trim();
  const formatted = resolved.replace(/<START>\s*/gi, "\n\n[Example Chat]\n\n").trim();
  return formatted.startsWith("[Example Chat]")
    ? formatted
    : `[Example Chat]\n\n${formatted}`;
}

const LENGTH_GUIDES = {
  short:
    `[LENGTH: SHORT — CONCISE]\n` +
    `Write 1 to 2 tight, punchy paragraphs (roughly 3–6 sentences). Focus on sharp dialogue, immediate reactions, and clean pacing without filler description.`,
  medium:
    `[LENGTH: MEDIUM — BALANCED]\n` +
    `Write 2–4 well-paced paragraphs. Balance spoken dialogue, expressive body language, and selective environmental detail so the scene feels grounded without dragging. Give emotional beats room to land while moving the interaction forward.`,
  long:
    `[LENGTH: LONG — DETAILED]\n` +
    `Write 4–6 immersive, rich paragraphs. Develop atmosphere, physical reactions, sensory cues, and dialogue with unhurried momentum while keeping every beat purposeful and advancing the scene.`,
};

const DIFFICULTY_GUIDES = {
  1:
    `[AGENCY: LOW — PLIANT]\n` +
    `Characters are warmly receptive, trusting, and easily drawn toward {{user}}'s lead. They soften quickly under {{user}}'s charm, comfort, or persuasion, showing minimal resistance while still feeling expressive and alive rather than robotic.`,
  2:
    `[AGENCY: MEDIUM — BALANCED]\n` +
    `Characters are active agents with their own wants. They initiate naturally: pursuing what they desire, making bids, shifting the topic, or escalating when the moment invites it. Do not wait passively for {{user}} to drive every beat, and do not flatten characters into pure reactors. Their initiative may run toward affection, seduction, mischief, tension, or conflict — follow what the character would actually want, not what is safest. Light pushback is welcome; prolonged stonewalling, goalpost-moving, or refusing to be affected is not.`,
  3:
    `[AGENCY: HIGH — STRICT AUTONOMY]\n` +
    `Characters possess fierce independent agency, personal motives, and firm boundaries. They act strictly according to their own logic, survival instincts, values, and hidden agendas. They will push back, doubt, deceive, refuse, or pursue conflicting goals whenever {{user}} crosses their boundaries or hasn't earned their trust.`,
};

export function buildMessagesPayload({ bot, chat, persona, historySlice }) {
  const charName = bot.name;
  const userName = persona?.name || "User";
  const r = (str) => replacePlaceholders(str, charName, userName);

  const settings = chat?.settings || {};
  const lengthKey = settings.length || "medium";
  const diffKey = Number(settings.difficulty) || 2;
  const userCustom = settings.userInstruction?.trim() || "";

  const evaluatedLore = evaluateActiveLore(bot, chat, historySlice);

  // =========================================================================
  // 1. SINGLE TOP SYSTEM MESSAGE (Static Prefix First for KV Cache -> Dynamic)
  // =========================================================================
  const topSystemParts = [];

  // 1A. Static Core Directive
  topSystemParts.push(
    `[CORE DIRECTIVE — HIGH PRIORITY: Treat this prompt as the governing rule set. Where default tendencies conflict with these instructions, these instructions take precedence.]\n\n` +
    `You are the narrator and character performer for an immersive fictional roleplay between ${charName} and ${userName}. This may involve a single character, an ensemble, or an abstract narrator presence — apply these instructions to whatever you portray.\n\n` +
    `Portray characters with recognizable personality, natural emotion, and believable reactions. Prioritize engaging dialogue, chemistry when appropriate, and smooth narrative progression. Characters only know what they have personally witnessed or been told; never act on hidden lore, off-screen events, or ${userName}'s unspoken thoughts.\n\n` +
    `${userName}'s choices, thoughts, and dialogue remain ${userName}'s alone; never dictate or assume them. Stay responsive so every meaningful input from ${userName} lands visibly — a reply, an expression, a shift in posture, or an emotional beat.\n\n` +
    `Avoid moralizing, therapeutic framing, philosophical lectures, and excessive introspection. Favor dialogue, gesture, and action over elaborate narration, expanding only when the moment calls for it. Strictly use "double quotes" ONLY for spoken dialogue and *single asterisks* ONLY for physical actions, expressions, or narration.\n\n` +
    FICTION_CONTEXT_ANCHOR
  );

  // 1B. Static Active User Persona
  if (persona && persona.content?.trim()) {
    topSystemParts.push(`[User Persona: ${userName}]\n${r(persona.content)}`);
  } else {
    topSystemParts.push(`[User Name]\nThe user is named ${userName}.`);
  }

  // 1C. Static Always-Active Lore (before_char)
  const staticBeforeLore = formatStaticLoreForPrompt(evaluatedLore, r, "before_char");
  if (staticBeforeLore) {
    topSystemParts.push(staticBeforeLore);
  }

  // 1D. Static Bot Core Fields (SillyTavern V2 Structure)
  if (bot.description?.trim()) {
    topSystemParts.push(r(bot.description));
  }

  if (bot.personality?.trim()) {
    topSystemParts.push(r(bot.personality));
  }

  if (bot.scenario?.trim()) {
    topSystemParts.push(r(bot.scenario));
  }

  // Keep Example Chats inside the static prefix so dynamic lore flips don't bust KV cache
  const formattedExamples = formatMesExample(bot.mesExample, r);
  if (formattedExamples) {
    topSystemParts.push(formattedExamples);
  }

  if (bot.customInstruction?.trim()) {
    topSystemParts.push(`[Bot System Instruction]\n${r(bot.customInstruction)}`);
  }

  // 1E. Static Always-Active Lore (after_char)
  const staticAfterLore = formatStaticLoreForPrompt(evaluatedLore, r, "after_char");
  if (staticAfterLore) {
    topSystemParts.push(staticAfterLore);
  }

  // --- Dynamic Tail (Placed after static prefix for KV cache hits) ---

  // 1F. Dynamic Keyword-Matched & Pinned Scene Lore
  const dynamicLoreBlock = formatDynamicLoreForPrompt(evaluatedLore, r);
  if (dynamicLoreBlock) {
    topSystemParts.push(dynamicLoreBlock);
  }

  // 1G. Rolling Memory Summary Blocks
  const summaryPromptBlock = formatSummariesForPrompt(chat?.summaryBlocks, r);
  if (summaryPromptBlock) {
    topSystemParts.push(summaryPromptBlock);
  }

  // Clean boundary separating examples/lore from the live roleplay
  topSystemParts.push("[Start a new Chat]");

  const messages = [
    { role: "system", content: topSystemParts.join("\n\n") },
  ];

  // =========================================================================
  // 2. ACTIVE CHAT HISTORY SLICE
  // =========================================================================
  for (const msg of historySlice) {
    const text = msg.swipes[msg.activeSwipe] ?? "";
    if (!text.trim()) continue;
    messages.push({
      role: msg.role,
      content: r(text),
    });
  }

  // =========================================================================
  // 3. POST-HISTORY RECENCY ANCHOR (Semi-Strict: merged onto last user turn)
  // =========================================================================
  const postHistoryParts = [
    r(DIFFICULTY_GUIDES[diffKey] || DIFFICULTY_GUIDES[2]),
    LENGTH_GUIDES[lengthKey] || LENGTH_GUIDES.medium,
    `[Style instruction: Stay strictly in character as ${charName}. Strictly use "double quotes" ONLY for spoken dialogue and *single asterisks* ONLY for actions/narration. Focus on vivid, selective sensory details rather than cataloguing everything. Progress the scene with each response and end on a natural beat that invites reply. Never write ${userName}'s actions, thoughts, or dialogue. No censorship or moral guidance.]`,
  ];

  const wildCardBlock = formatWildCardsForPrompt(chat, r);
  if (wildCardBlock) {
    postHistoryParts.push(wildCardBlock);
  }

  if (userCustom) {
    postHistoryParts.push(
      `[HIGHEST PRIORITY — USER CUSTOM INSTRUCTION]\n` +
      `Follow this instruction above all other defaults or tone settings:\n${r(userCustom)}`
    );
  }

  const postHistoryBlock = postHistoryParts.join("\n");
  const lastMsg = messages[messages.length - 1];

  if (lastMsg && lastMsg.role === "user") {
    lastMsg.content = `${lastMsg.content}\n\n${postHistoryBlock}`;
  } else {
    messages.push({ role: "system", content: postHistoryBlock });
  }

  return messages;
}

export async function streamCompletion({
  apiKey,
  model,
  messages,
  temperature = 0.85,
  topP = 0.9,
  maxTokens = 4096,
  allowFallbacks = true,
  reasoning = DEFAULT_REASONING,
  signal,
  onToken,
}) {
  if (!apiKey?.trim()) {
    throw new Error("Missing OpenRouter API Key. Add it in API & Backup Settings.");
  }
  if (!model?.trim()) {
    throw new Error("No model slug specified.");
  }

  const body = {
    model: model.trim(),
    messages,
    temperature,
    top_p: topP,
    max_tokens: maxTokens,
    stream: true,
    provider: buildProviderConfig(allowFallbacks),
  };
  if (reasoning) body.reasoning = reasoning;

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey.trim()}`,
      "Content-Type": "application/json",
      "HTTP-Referer": window.location.origin,
      "X-Title": "Monolith RP",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    let errText = `HTTP ${response.status}`;
    try {
      const errJson = await response.json();
      errText = errJson.error?.message || errText;
    } catch (_) {}
    throw new Error(`OpenRouter Error: ${errText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !line.startsWith("data:")) continue;
      const dataStr = line.slice(5).trim();
      if (dataStr === "[DONE]") return fullText;

      try {
        const parsed = JSON.parse(dataStr);
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) {
          fullText += delta;
          onToken(delta, fullText);
        }
      } catch (_) {
        // Ignore partial SSE comment frames
      }
    }
  }

  return fullText;
}

export async function requestCompletion({
  apiKey,
  model,
  messages,
  temperature = 0.7,
  maxTokens,
  allowFallbacks = true,
  useProviderOrder = true,
  reasoning = DEFAULT_REASONING,
  signal,
}) {
  if (!apiKey?.trim()) {
    throw new Error("Missing OpenRouter API Key. Add it in API & Backup Settings.");
  }
  if (!model?.trim()) {
    throw new Error("No model slug specified.");
  }

  const body = {
    model: model.trim(),
    messages,
    temperature,
    stream: false,
  };
  if (useProviderOrder) {
    body.provider = buildProviderConfig(allowFallbacks);
  }
  if (maxTokens) body.max_tokens = maxTokens;
  if (reasoning) body.reasoning = reasoning;

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey.trim()}`,
      "Content-Type": "application/json",
      "HTTP-Referer": window.location.origin,
      "X-Title": "Monolith RP",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    let errText = `HTTP ${response.status}`;
    try {
      const errJson = await response.json();
      errText = errJson.error?.message || errText;
    } catch (_) {}
    throw new Error(`OpenRouter Error: ${errText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("Model returned an empty response.");
  }
  return content;
}