import { evaluateActiveLore, formatLoreForPrompt } from "./lore.js";
import { formatSummariesForPrompt } from "./memory.js";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

// Unchangeable baseline provider configuration
const PROVIDER_BASELINE = {
  order: ["DeepInfra"],
  allow_fallbacks: true,
};

export function replacePlaceholders(text, charName, userName) {
  if (!text) return "";
  return text
    .replace(/\{\{char\}\}/gi, charName || "Character")
    .replace(/\{\{user\}\}/gi, userName || "User");
}

const LENGTH_GUIDES = {
  short: "Keep responses concise: 1 short paragraph (roughly 2 to 4 sentences). Punchy pacing.",
  medium: "Write balanced responses: 2 to 3 paragraphs combining natural dialogue, actions, and scene cues.",
  long: "Write detailed, immersive responses: 4 to 6 rich paragraphs with sensory detail, inner expression, and thorough scene progression.",
};

const DIFFICULTY_GUIDES = {
  1: "Agency Level 1 (Pliant): {{char}} is warmly receptive, trusting, and easily charmed or swayed by {{user}}. They lean into {{user}}'s lead and emotional cues with minimal resistance.",
  2: "Agency Level 2 (Balanced): {{char}} behaves realistically—neither overly submissive nor artificially stubborn. They weigh {{user}}'s words against their own mood, personality, and context.",
  3: "Agency Level 3 (Strict Autonomy): {{char}} has full independent agency, personal motives, and firm boundaries. They act strictly according to their own logic, values, and goals, and will push back, refuse, or act independently whenever {{user}} conflicts with their autonomy.",
};

export function buildMessagesPayload({ bot, chat, persona, historySlice }) {
  const charName = bot.name;
  const userName = persona?.name || "User";
  const r = (str) => replacePlaceholders(str, charName, userName);

  const settings = chat?.settings || {};
  const lengthKey = settings.length || "medium";
  const diffKey = Number(settings.difficulty) || 2;
  const userCustom = settings.userInstruction?.trim() || "";

  const systemParts = [];

  // 1. HIGHEST PRIORITY: User Custom Instruction
  if (userCustom) {
    systemParts.push(
      `[HIGHEST PRIORITY — USER CUSTOM INSTRUCTION]\n` +
      `Follow this instruction above all other rules, defaults, or tone settings:\n${r(userCustom)}`
    );
  }

  // 2. Roleplay Baseline, Strict Formatting, Length & Agency Difficulty
  systemParts.push(
    `[Roleplay Rules]\n` +
    `- Write in-character as ${charName}. Stay immersive and never speak, decide, or act on behalf of ${userName}.\n` +
    `- Formatting rule: Strictly use "double quotes" ONLY for spoken dialogue, and *single asterisks* ONLY for physical actions, body language, or narration. Never wrap spoken dialogue in asterisks, and ensure every opening asterisk has a matching closing asterisk.\n` +
    `- Length target: ${LENGTH_GUIDES[lengthKey] || LENGTH_GUIDES.medium}\n` +
    `- ${r(DIFFICULTY_GUIDES[diffKey] || DIFFICULTY_GUIDES[2])}`
  );

  // 3. Bot Core Identity & Scenario
  systemParts.push(`[Character: ${charName}]\n${r(bot.description)}`);

  if (bot.customInstruction?.trim()) {
    systemParts.push(`[Scenario & Style Instructions]\n${r(bot.customInstruction)}`);
  }

  // 4. Active User Persona
  if (persona && persona.content?.trim()) {
    systemParts.push(`[User Persona: ${userName}]\n${r(persona.content)}`);
  } else {
    systemParts.push(`[User Name]\nThe user is named ${userName}.`);
  }

  // 4.5. Rolling Memory Summary Blocks (Compressed past history)
  const summaryPromptBlock = formatSummariesForPrompt(chat?.summaryBlocks, r);
  if (summaryPromptBlock) {
    systemParts.push(summaryPromptBlock);
  }

  // 5. Dynamically Activated Lore Pieces (Evaluated against historySlice)
  const evaluatedLore = evaluateActiveLore(bot, chat, historySlice);
  const loreBlock = formatLoreForPrompt(evaluatedLore, r);
  if (loreBlock) {
    systemParts.push(loreBlock);
  }

  // Reinforce User Custom Instruction at the tail of system prompt if present
  if (userCustom) {
    systemParts.push(`[Reminder — Obey Top Priority Instruction]: ${r(userCustom)}`);
  }

  const messages = [
    { role: "system", content: systemParts.join("\n\n") },
  ];

  for (const msg of historySlice) {
    const text = msg.swipes[msg.activeSwipe] ?? "";
    if (!text.trim()) continue;
    messages.push({
      role: msg.role,
      content: r(text),
    });
  }

  return messages;
}

export async function streamCompletion({
  apiKey,
  model,
  messages,
  signal,
  onToken,
}) {
  if (!apiKey?.trim()) {
    throw new Error("Missing OpenRouter API Key. Add it in API & Backup Settings.");
  }
  if (!model?.trim()) {
    throw new Error("No model slug specified.");
  }

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey.trim()}`,
      "Content-Type": "application/json",
      "HTTP-Referer": window.location.origin,
      "X-Title": "Monolith RP",
    },
    body: JSON.stringify({
      model: model.trim(),
      messages,
      stream: true,
      provider: PROVIDER_BASELINE,
    }),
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
  signal,
}) {
  if (!apiKey?.trim()) {
    throw new Error("Missing OpenRouter API Key. Add it in API & Backup Settings.");
  }
  if (!model?.trim()) {
    throw new Error("No model slug specified.");
  }

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey.trim()}`,
      "Content-Type": "application/json",
      "HTTP-Referer": window.location.origin,
      "X-Title": "Monolith RP",
    },
    body: JSON.stringify({
      model: model.trim(),
      messages,
      temperature,
      stream: false,
      provider: PROVIDER_BASELINE,
    }),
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