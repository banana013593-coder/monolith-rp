import { requestCompletion, replacePlaceholders } from "./api.js";
import { uid } from "./db.js";

export const SUMMARY_TRIGGER_COUNT = 40;
export const SUMMARY_CHUNK_SIZE = 30;
export const MAX_SUMMARY_BLOCKS = 10;

export function getSafeArchivedCount(chat) {
  const total = Array.isArray(chat?.messages) ? chat.messages.length : 0;
  const raw = Number(chat?.archivedCount) || 0;
  return Math.max(0, Math.min(raw, total));
}

export function getActiveHistorySlice(chat) {
  if (!chat || !Array.isArray(chat.messages)) return [];
  return chat.messages.slice(getSafeArchivedCount(chat));
}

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

function formatTranscript(messages, charName, userName) {
  const r = (t) => replacePlaceholders(t, charName, userName);
  return messages
    .map((msg) => {
      const speaker = msg.role === "assistant" ? charName : userName;
      const text = r(msg.swipes?.[msg.activeSwipe] || "").trim();
      return text ? `${speaker}: ${text}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function cleanSummaryText(raw) {
  return String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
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
        `Omit: filler prose, repetitive dialogue, commentary, or disclaimers. Write in past tense, third-person objective style.`,
    },
    {
      role: "user",
      content: `Summarize this fictional roleplay segment:\n\n${transcript}`,
    },
  ];

  const summary = await requestCompletion({
    apiKey,
    model,
    messages,
    temperature: 0.3,
    allowFallbacks,
  });

  return cleanSummaryText(summary);
}

export async function mergeTwoSummaryBlocks({
  apiKey,
  model,
  botName,
  userName,
  blockA,
  blockB,
  allowFallbacks = true,
}) {
  const messages = [
    {
      role: "system",
      content:
        `You are a neutral fictional narrative archivist. Merge two consecutive chronological memory blocks for a fictional roleplay between ${botName} and ${userName} into a single cohesive summary block (200–300 words).\n` +
        `Keep all major plot points, character developments, injuries, promises, locations, and key items from both blocks in chronological order without redundancy or commentary.`,
    },
    {
      role: "user",
      content:
        `Block 1:\n${blockA.content}\n\n` +
        `Block 2:\n${blockB.content}\n\n` +
        `Merged chronological summary:`,
    },
  ];

  const merged = await requestCompletion({
    apiKey,
    model,
    messages,
    temperature: 0.3,
    allowFallbacks,
  });

  return cleanSummaryText(merged);
}

/**
 * Checks if active unsummarized messages reached 40.
 * If so, summarizes the oldest 30 into a block and trims them from the active prompt window
 * (leaving the newest 10 messages intact). If summaryBlocks reaches 10 before adding,
 * merges pairs (1+2, 3+4, 5+6, 7+8, 9+10) down to 5 blocks first.
 */
export async function processRollingMemory({
  chat,
  bot,
  persona,
  settings,
  onStatus,
  forceOneChunk = false,
}) {
  if (!chat || !bot) return false;
  if (!Array.isArray(chat.summaryBlocks)) chat.summaryBlocks = [];
  chat.archivedCount = getSafeArchivedCount(chat);

  const model =
    settings.summaryModel?.trim() ||
    chat?.settings?.modelSlug?.trim() ||
    bot?.modelSlug?.trim() ||
    settings.chatModel?.trim();

  if (!settings.apiKey?.trim() || !model) {
    if (forceOneChunk) throw new Error("Missing API key or summarizer model slug.");
    return false;
  }

  const charName = bot.name;
  const userName = persona?.name || "User";
  let didCompress = false;

  const shouldRun = () => {
    const activeCount = chat.messages.length - chat.archivedCount;
    if (forceOneChunk) return !didCompress && activeCount >= SUMMARY_CHUNK_SIZE;
    return activeCount >= SUMMARY_TRIGGER_COUNT;
  };

  while (shouldRun()) {
    if (chat.summaryBlocks.length >= MAX_SUMMARY_BLOCKS) {
      onStatus?.("Compressing 10 memory blocks into 5...");
      const compressed = [];
      const pairLimit = Math.floor(chat.summaryBlocks.length / 2) * 2;

      for (let i = 0; i < pairLimit; i += 2) {
        const b1 = chat.summaryBlocks[i];
        const b2 = chat.summaryBlocks[i + 1];
        const mergedText = await mergeTwoSummaryBlocks({
          apiKey: settings.apiKey,
          model,
          botName: charName,
          userName,
          blockA: b1,
          blockB: b2,
          allowFallbacks: settings.allowFallbacks !== false,
        });
        compressed.push({
          id: uid("sum"),
          content: mergedText,
          rangeLabel: `${b1.rangeLabel || "Part"} + ${b2.rangeLabel || "Part"}`,
          createdAt: Date.now(),
        });
      }

      if (chat.summaryBlocks.length % 2 === 1) {
        compressed.push(chat.summaryBlocks[chat.summaryBlocks.length - 1]);
      }

      chat.summaryBlocks = compressed;
    }

    const startIdx = chat.archivedCount;
    const endIdx = startIdx + SUMMARY_CHUNK_SIZE;
    const batch = chat.messages.slice(startIdx, endIdx);
    const rangeLabel = `Msgs ${startIdx + 1}–${endIdx}`;

    onStatus?.(`Summarizing ${rangeLabel}...`);
    const summaryText = await summarizeMessageBatch({
      apiKey: settings.apiKey,
      model,
      botName: charName,
      userName,
      messagesBatch: batch,
      allowFallbacks: settings.allowFallbacks !== false,
    });

    chat.summaryBlocks.push({
      id: uid("sum"),
      content: summaryText,
      rangeLabel,
      createdAt: Date.now(),
    });

    chat.archivedCount = endIdx;
    didCompress = true;
  }

  return didCompress;
}