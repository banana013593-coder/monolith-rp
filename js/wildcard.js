import { uid, saveChat } from "./db.js";
import { requestCompletion, replacePlaceholders } from "./api.js";

const $ = (id) => document.getElementById(id);

const wcState = {
  ctx: null,
  isOpen: false,
  dealtCards: [],
  pickedIndex: -1,
  abortController: null,
};

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function rollInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function rollStep(min, max, step = 5) {
  const steps = Math.floor((max - min) / step);
  return min + rollInt(0, steps) * step;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function buildRolledBlueprints() {
  const types = shuffleArray(["bless", "curse", "unique"]);
  return types.map((type) => {
    const totalTurns = rollInt(2, 5);
    if (type === "bless") {
      return {
        type: "bless",
        positivePct: rollStep(10, 100, 5),
        negativePct: 0,
        totalTurns,
      };
    }
    if (type === "curse") {
      return {
        type: "curse",
        positivePct: 0,
        negativePct: -rollStep(10, 100, 5),
        totalTurns,
      };
    }
    return {
      type: "unique",
      positivePct: rollStep(100, 250, 10),
      negativePct: -rollStep(100, 250, 10),
      totalTurns,
    };
  });
}

function buildFallbackCards(blueprints) {
  const fallbackPool = {
    bless: {
      title: "Velvet Windfall",
      effect: "Fortune bends subtly in your favor—an unexpected opening, lucky timing, or favorable shift aids your next moves.",
      igorQuote: "Even in the darkest corridor, fate leaves a lantern lit.",
    },
    curse: {
      title: "Cracked Hourglass",
      effect: "Misfortune closes in—unlucky complications, strained nerves, or sudden obstacles press against your plans.",
      igorQuote: "Every debt to fate collects its interest in due time.",
    },
    unique: {
      title: "Shattered Arcana",
      effect: "An extreme double-edged anomaly erupts: an overwhelming surge of advantage collides directly with a catastrophic complication.",
      igorQuote: "A volatile arcana indeed... triumph and ruin bound to the same breath.",
    },
  };

  return blueprints.map((bp) => {
    const fb = fallbackPool[bp.type];
    return {
      id: uid("wc"),
      type: bp.type,
      title: fb.title,
      effect: fb.effect,
      igorQuote: fb.igorQuote,
      positivePct: bp.positivePct,
      negativePct: bp.negativePct,
      totalTurns: bp.totalTurns,
      remainingTurns: bp.totalTurns,
      lingering: false,
      createdAt: Date.now(),
    };
  });
}

function parseJsonArraySafe(raw) {
  let cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();

  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence) cleaned = fence[1].trim();

  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Igor did not return a JSON array.");
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed)) throw new Error("Invalid card payload.");
  return parsed;
}

async function generateIgorCards({ bot, chat, persona, settings, blueprints, signal }) {
  const model =
    settings?.wildCardModel?.trim() ||
    settings?.summaryModel?.trim() ||
    chat?.settings?.modelSlug?.trim() ||
    bot?.modelSlug?.trim() ||
    settings?.chatModel?.trim();

  if (!settings?.apiKey?.trim() || !model) {
    return buildFallbackCards(blueprints);
  }

  const charName = bot?.name || "Character";
  const userName = persona?.name || "User";
  const r = (str) => replacePlaceholders(str, charName, userName);

  const recentMsgs = (chat?.messages || []).slice(-6);
  const transcript = recentMsgs
    .map((m) => {
      const who = m.role === "assistant" ? charName : userName;
      const txt = r(m.swipes?.[m.activeSwipe] || "").trim().slice(0, 700);
      return txt ? `${who}: ${txt}` : "";
    })
    .filter(Boolean)
    .join("\n\n");

  const slotSpecs = blueprints
    .map((bp, idx) => {
      if (bp.type === "bless") {
        return `Slot ${idx}: BLESS (+${bp.positivePct}% positive fortune, lasts ${bp.totalTurns} turns)`;
      }
      if (bp.type === "curse") {
        return `Slot ${idx}: CURSE (${bp.negativePct}% negative misfortune, lasts ${bp.totalTurns} turns)`;
      }
      return `Slot ${idx}: UNIQUE (EXTREME DOUBLE-EDGED: +${bp.positivePct}% massive boon AND ${bp.negativePct}% massive drawback, lasts ${bp.totalTurns} turns)`;
    })
    .join("\n");

  const systemPrompt =
    `You are Igor, an enigmatic external observer watching the fictional roleplay scene involving ${userName} and ${charName}.\n` +
    `Generate 3 distinct, concrete, scene-relevant Wild Cards for the exact rolled slots below.\n` +
    `Rules:\n` +
    `- Tailor every card to the current setting, genre, tone, and immediate events of the conversation.\n` +
    `- Scale the dramatic intensity strictly to the rolled percentage: 10-30% = subtle/minor shift, 40-70% = noticeable event/trait, 80-100% = major turning point, 100%-250% (UNIQUE) = extreme, chaotic, reality-bending boon paired with an equally severe drawback.\n` +
    `- Never write numerical HP/stat bars; express effects as tangible narrative fortune, character quirks, environmental shifts, luck, or sudden complications.\n` +
    `- Keep "title" to 2-4 evocative tarot-like words.\n` +
    `- Keep "effect" to 1-2 crisp sentences describing what manifests over the active turns.\n` +
    `- Keep "igorQuote" to 1 short cryptic line spoken by Igor.\n` +
    `Return ONLY a valid JSON array of 3 objects in slot order (0, 1, 2):\n` +
    `[{"slot":0,"title":"...","effect":"...","igorQuote":"..."}]`;

  const userPrompt =
    `[Rolled Card Slots]\n${slotSpecs}\n\n` +
    `[Recent Roleplay Context]\n${transcript || "(Opening of the story)"}`;

  try {
    const raw = await requestCompletion({
      apiKey: settings.apiKey,
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.9,
      maxTokens: 900,
      useProviderOrder: false,
      signal,
    });

    const parsed = parseJsonArraySafe(raw);
    const fallbacks = buildFallbackCards(blueprints);

    return blueprints.map((bp, idx) => {
      const match =
        parsed.find((item) => Number(item?.slot) === idx) || parsed[idx] || null;
      const fb = fallbacks[idx];
      return {
        id: uid("wc"),
        type: bp.type,
        title: String(match?.title || fb.title).trim().slice(0, 48),
        effect: String(match?.effect || fb.effect).trim().slice(0, 320),
        igorQuote: String(match?.igorQuote || fb.igorQuote).trim().slice(0, 160),
        positivePct: bp.positivePct,
        negativePct: bp.negativePct,
        totalTurns: bp.totalTurns,
        remainingTurns: bp.totalTurns,
        lingering: false,
        createdAt: Date.now(),
      };
    });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    console.warn("[WildCard] Fallback cards used:", err);
    return buildFallbackCards(blueprints);
  }
}

// --- PROMPT INJECTION FORMATTER (Used by js/api.js) ---

export function formatPotencyText(card) {
  if (!card) return "";
  if (card.type === "bless") return `+${Math.abs(card.positivePct || 0)}%`;
  if (card.type === "curse") return `-${Math.abs(card.negativePct || 0)}%`;
  return `+${Math.abs(card.positivePct || 0)}% / -${Math.abs(card.negativePct || 0)}%`;
}

export function formatWildCardsForPrompt(chat, replaceFn = (s) => s) {
  const cards = Array.isArray(chat?.wildCards) ? chat.wildCards : [];
  if (cards.length === 0) return "";

  const lines = [
    "[ACTIVE FATE MODIFIERS — WEAVE ORGANICALLY INTO THIS SCENE]",
    "The following fate modifiers are currently active for this interaction. Manifest their effects naturally through events, luck, reactions, atmosphere, or character behavior scaled to each percentage (10-30% subtle, 40-70% clear, 80-100% major, 150-250% extreme). NEVER mention 'Igor', 'Wild Cards', 'modifiers', or percentages in-character:",
  ];

  for (const c of cards) {
    const typeLabel =
      c.type === "bless" ? "BLESS" : c.type === "curse" ? "CURSE" : "UNIQUE";
    const potency = formatPotencyText(c);
    const turnNote = c.lingering
      ? "lingering fate"
      : `${c.remainingTurns} turn${c.remainingTurns === 1 ? "" : "s"} left`;
    lines.push(
      `- [${typeLabel} ${potency} · ${turnNote}] ${replaceFn(c.title)}: ${replaceFn(c.effect)}`
    );
  }

  return lines.join("\n");
}

// --- CHAT STATE HELPERS & TURN LIFECYCLE ---

export function ensureWildCardState(chat) {
  if (!chat) return;
  if (!Array.isArray(chat.wildCards)) chat.wildCards = [];
  if (!Number.isFinite(chat.wildCardTurnCounter)) chat.wildCardTurnCounter = 0;
  if (!chat.settings) chat.settings = {};
  if (typeof chat.settings.wildCardEnabled !== "boolean") {
    chat.settings.wildCardEnabled = true;
  }
  const rawInt = Number(chat.settings.wildCardInterval);
  chat.settings.wildCardInterval =
    Number.isFinite(rawInt) && rawInt >= 2 && rawInt <= 5 ? Math.round(rawInt) : 3;
}

/**
 * Called after a new user turn completes an assistant reply (NOT on Swipe/Regen).
 * 1. Ticks active cards: decrements remaining turns; once turns hit 0, rolls 50% chance to remove.
 * 2. Increments event counter; triggers Igor's Special Event when interval is reached.
 */
export async function handleWildCardTurnComplete(chat) {
  if (!chat) return;
  ensureWildCardState(chat);

  const removedTitles = [];
  const nextCards = [];

  for (const card of chat.wildCards) {
    if (card.lingering) {
      // Already finished its duration -> 50% chance to be removed each turn
      if (Math.random() < 0.5) {
        removedTitles.push(card.title);
      } else {
        nextCards.push(card);
      }
      continue;
    }

    const left = (Number(card.remainingTurns) || 1) - 1;
    if (left <= 0) {
      // Duration just finished -> 50% chance to be removed, 50% lingers
      if (Math.random() < 0.5) {
        removedTitles.push(card.title);
      } else {
        card.remainingTurns = 0;
        card.lingering = true;
        nextCards.push(card);
      }
    } else {
      card.remainingTurns = left;
      nextCards.push(card);
    }
  }

  chat.wildCards = nextCards;

  let shouldTriggerEvent = false;
  if (chat.settings.wildCardEnabled) {
    chat.wildCardTurnCounter = (Number(chat.wildCardTurnCounter) || 0) + 1;
    if (chat.wildCardTurnCounter >= chat.settings.wildCardInterval) {
      chat.wildCardTurnCounter = 0;
      shouldTriggerEvent = true;
    }
  }

  await saveChat(chat);
  renderWildCardBar();
  wcState.ctx?.refreshSidebarControls?.();

  if (removedTitles.length > 0) {
    wcState.ctx?.showToast(
      `🃏 Fate faded: ${removedTitles.join(", ")}`
    );
  }

  if (shouldTriggerEvent) {
    await triggerWildCardEvent({ manual: false });
  }
}

// --- TOP ACTIVE CARDS BAR & INSPECTOR MODAL ---

export function renderWildCardBar() {
  const bar = $("wildcard-active-bar");
  const list = $("wildcard-active-list");
  const countEl = $("wildcard-deck-count");
  if (!bar || !list) return;

  const chat = wcState.ctx?.getActiveChat();
  const cards = Array.isArray(chat?.wildCards) ? chat.wildCards : [];

  if (!chat || cards.length === 0) {
    bar.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  bar.classList.remove("hidden");
  if (countEl) countEl.textContent = String(cards.length);
  list.innerHTML = "";

  for (const card of cards) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `wc-chip is-${card.type}`;
    const turnTag = card.lingering ? "50%" : `${card.remainingTurns}t`;
    chip.title = `${card.title} (${formatPotencyText(card)}) — ${card.effect}`;

    chip.innerHTML = `
      <span class="wc-chip-dot"></span>
      <span class="wc-chip-title">${escapeHtml(card.title)}</span>
      <span class="wc-chip-pct">${escapeHtml(formatPotencyText(card))}</span>
      <span class="wc-chip-turns">${escapeHtml(turnTag)}</span>
    `;

    chip.onclick = () => openWildCardDeckModal();
    list.appendChild(chip);
  }
}

export function openWildCardDeckModal() {
  const chat = wcState.ctx?.getActiveChat();
  if (!chat) return;
  ensureWildCardState(chat);
  renderWildCardDeckModal();
  $("modal-wildcard-deck").classList.remove("hidden");
}

function renderWildCardDeckModal() {
  const chat = wcState.ctx?.getActiveChat();
  const body = $("wildcard-deck-list");
  if (!chat || !body) return;

  const cards = chat.wildCards || [];
  body.innerHTML = "";

  if (cards.length === 0) {
    body.innerHTML = `<div class="hint" style="padding:10px 2px;">No active Wild Cards in this chat.</div>`;
    return;
  }

  for (const card of cards) {
    const el = document.createElement("div");
    el.className = `wc-deck-card is-${card.type}`;

    const typeLabel =
      card.type === "bless" ? "BLESS" : card.type === "curse" ? "CURSE" : "UNIQUE";
    const statusText = card.lingering
      ? "Finished · 50% fade chance per turn"
      : `${card.remainingTurns} / ${card.totalTurns} turns left (then 50% fade)`;

    el.innerHTML = `
      <div class="wc-deck-top">
        <span class="wc-type-badge is-${card.type}">${typeLabel}</span>
        <span class="wc-deck-pct is-${card.type}">${escapeHtml(formatPotencyText(card))}</span>
      </div>
      <div class="wc-deck-title">${escapeHtml(card.title)}</div>
      <div class="wc-deck-effect">${escapeHtml(card.effect)}</div>
      ${
        card.igorQuote
          ? `<div class="wc-deck-quote">"${escapeHtml(card.igorQuote)}" — Igor</div>`
          : ""
      }
      <div class="wc-deck-foot">
        <span class="hint" style="margin:0;">${escapeHtml(statusText)}</span>
      </div>
    `;

    const banishBtn = document.createElement("button");
    banishBtn.type = "button";
    banishBtn.className = "msg-btn";
    banishBtn.textContent = "Banish";
    banishBtn.onclick = async () => {
      chat.wildCards = chat.wildCards.filter((c) => c.id !== card.id);
      await saveChat(chat);
      renderWildCardBar();
      renderWildCardDeckModal();
      wcState.ctx?.showToast(`Banished "${card.title}"`);
    };

    el.querySelector(".wc-deck-foot").appendChild(banishBtn);
    body.appendChild(el);
  }
}

// --- SPECIAL EVENT BANNER & 3-CARD FACE-DOWN DEAL OVERLAY ---

function closeWildCardOverlay() {
  if (wcState.abortController) {
    wcState.abortController.abort();
    wcState.abortController = null;
  }
  wcState.isOpen = false;
  wcState.dealtCards = [];
  wcState.pickedIndex = -1;
  $("wildcard-overlay")?.classList.add("hidden");
}

function renderDealtCardsStage() {
  const grid = $("wc-cards-grid");
  const subtitle = $("wc-stage-subtitle");
  const acceptBtn = $("btn-wc-accept");
  const skipBtn = $("btn-wc-skip");
  if (!grid) return;

  grid.innerHTML = "";
  if (subtitle) {
    subtitle.textContent =
      "\"Welcome. Three threads of fate lie before you—choose one blindly.\" — Igor";
  }
  if (acceptBtn) acceptBtn.classList.add("hidden");
  if (skipBtn) skipBtn.classList.remove("hidden");

  const numerals = ["I", "II", "III"];

  wcState.dealtCards.forEach((card, idx) => {
    const slot = document.createElement("button");
    slot.type = "button";
    slot.className = "wc-tarot-slot";
    slot.style.animationDelay = `${idx * 90}ms`;
    slot.dataset.cardIndex = String(idx);

    const typeLabel =
      card.type === "bless" ? "BLESS" : card.type === "curse" ? "CURSE" : "UNIQUE";

    slot.innerHTML = `
      <div class="wc-tarot-inner">
        <div class="wc-tarot-face wc-tarot-back">
          <div class="wc-back-frame">
            <span class="wc-back-numeral">${numerals[idx]}</span>
            <div class="wc-back-emblem">✦</div>
            <span class="wc-back-label">ARCANA</span>
            <span class="wc-back-sub">Tap to reveal</span>
          </div>
        </div>
        <div class="wc-tarot-face wc-tarot-front is-${card.type}">
          <div class="wc-front-top">
            <span class="wc-type-badge is-${card.type}">${typeLabel}</span>
            <span class="wc-front-turns">${card.totalTurns} Turns</span>
          </div>
          <div class="wc-front-pct is-${card.type}">${escapeHtml(formatPotencyText(card))}</div>
          <div class="wc-front-title">${escapeHtml(card.title)}</div>
          <div class="wc-front-effect">${escapeHtml(card.effect)}</div>
          <div class="wc-front-quote">"${escapeHtml(card.igorQuote)}"</div>
        </div>
      </div>
    `;

    slot.onclick = () => {
      if (wcState.pickedIndex !== -1) return;
      wcState.pickedIndex = idx;

      grid.querySelectorAll(".wc-tarot-slot").forEach((el, i) => {
        if (i === idx) {
          el.classList.add("is-flipped", "is-chosen");
        } else {
          el.classList.add("is-unchosen");
        }
      });

      if (subtitle) {
        subtitle.textContent = `"${card.igorQuote}" — Igor`;
      }
      if (acceptBtn) {
        acceptBtn.textContent = `Accept "${card.title}"`;
        acceptBtn.classList.remove("hidden");
      }
      if (skipBtn) skipBtn.classList.add("hidden");
    };

    grid.appendChild(slot);
  });
}

export async function triggerWildCardEvent({ manual = false } = {}) {
  const bot = wcState.ctx?.getActiveBot();
  const chat = wcState.ctx?.getActiveChat();
  const persona = wcState.ctx?.getActivePersona();
  const settings = wcState.ctx?.getSettings();
  if (!bot || !chat || wcState.isOpen) return;

  ensureWildCardState(chat);
  if (manual) {
    chat.wildCardTurnCounter = 0;
    await saveChat(chat);
    wcState.ctx?.refreshSidebarControls?.();
  }

  wcState.isOpen = true;
  wcState.pickedIndex = -1;
  wcState.dealtCards = [];

  const controller = new AbortController();
  wcState.abortController = controller;

  const overlay = $("wildcard-overlay");
  const banner = $("wc-event-banner");
  const stage = $("wc-deal-stage");

  overlay.classList.remove("hidden");
  stage.classList.add("hidden");
  banner.classList.remove("hidden", "is-leaving");
  // Restart banner slide-in animation
  banner.classList.remove("is-entering");
  void banner.offsetWidth;
  banner.classList.add("is-entering");

  const blueprints = buildRolledBlueprints();
  const minBannerWait = new Promise((r) => setTimeout(r, 1450));

  try {
    const [cards] = await Promise.all([
      generateIgorCards({
        bot,
        chat,
        persona,
        settings,
        blueprints,
        signal: controller.signal,
      }),
      minBannerWait,
    ]);

    if (controller.signal.aborted || !wcState.isOpen) return;

    wcState.dealtCards = cards;
    banner.classList.add("is-leaving");
    await new Promise((r) => setTimeout(r, 260));
    if (controller.signal.aborted || !wcState.isOpen) return;

    banner.classList.add("hidden");
    renderDealtCardsStage();
    stage.classList.remove("hidden");
  } catch (err) {
    if (err.name !== "AbortError") {
      wcState.ctx?.showToast(err.message || "Wild Card event failed");
      closeWildCardOverlay();
    }
  }
}

export function initWildCard(ctx) {
  wcState.ctx = ctx;

  $("btn-wc-open-deck")?.addEventListener("click", openWildCardDeckModal);

  $("btn-wc-accept")?.addEventListener("click", async () => {
    const chat = ctx.getActiveChat();
    const chosen = wcState.dealtCards[wcState.pickedIndex];
    if (!chat || !chosen) {
      closeWildCardOverlay();
      return;
    }

    ensureWildCardState(chat);
    chat.wildCards.push(chosen);
    await saveChat(chat);
    closeWildCardOverlay();
    renderWildCardBar();
    ctx.refreshSidebarControls?.();
    ctx.showToast(`🃏 Fate Bound: ${chosen.title} (${formatPotencyText(chosen)})`);
  });

  $("btn-wc-skip")?.addEventListener("click", () => {
    closeWildCardOverlay();
    ctx.showToast("Ignored Igor's deal");
  });

  $("modal-wildcard-deck")?.addEventListener("click", (e) => {
    if (e.target === $("modal-wildcard-deck")) {
      $("modal-wildcard-deck").classList.add("hidden");
    }
  });
}