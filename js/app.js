import {
  uid,
  getSettings,
  saveSettings,
  getAllBots,
  saveBot,
  deleteBotAndChats,
  getChatsByBot,
  saveChat,
  deleteChat,
  getAllPersonas,
  savePersona,
  deletePersona,
  exportDatabase,
  importDatabase,
  pushToGist, 
  pullFromGist,
  deleteGallery,
  deleteVnAsset,
  exportGalleryPack,
  importGalleryPack,
} from "./db.js";

import { buildMessagesPayload, streamCompletion, replacePlaceholders } from "./api.js";

import {
  LORE_TYPES,
  getLoreTypeLabel,
  evaluateActiveLore,
} from "./lore.js";

import { parseBotJson } from "./importer.js";
import { initGallery, openGalleryModal, refreshGalleryBadge } from "./gallery.js";
import {
  initTts,
  openVoicesModal,
  toggleMessageVoice,
  stopActiveAudio,
  refreshTtsButtons,
} from "./tts.js";

import {
  initVn,
  toggleVnMode,
  isVnModeActive,
  syncVnFromApp,
  notifyVnStreamStart,
  notifyVnStreamEnd,
} from "./vn.js";

import { stopActiveSfx, testFreesoundKey } from "./sfx.js";
import {
  initWildCard,
  ensureWildCardState,
  renderWildCardBar,
  handleWildCardTurnComplete,
  triggerWildCardEvent,
} from "./wildcard.js";

import {
  SUMMARY_TRIGGER_COUNT,
  SUMMARY_CHUNK_SIZE,
  MAX_SUMMARY_BLOCKS,
  getSafeArchivedCount,
  getActiveHistorySlice,
  getBlockEndCount,
  reconcileMemoryAfterTruncate,
  processRollingMemory,
} from "./memory.js";

// --- APP STATE ---
const state = {
  settings: null,
  bots: [],
  personas: [],
  chats: [], // Chats for activeBotId
  activeBotId: null,
  activeChatId: null,
  isGenerating: false,
  abortController: null,
  editingMsgId: null,
  pendingBotAvatar: "",
  loreFilter: "all",
  editingLoreId: null,
  isSummarizing: false,
  autoScrollLocked: true,
  lastFeedScrollTop: 0,
};

const $ = (id) => document.getElementById(id);

// --- MARKDOWN RENDERER (Safe XSS + Strict Dialogue/Action Styling) ---
function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderMarkdown(rawText, charName, userName) {
  const resolved = replacePlaceholders(rawText || "", charName, userName);
  const paragraphs = resolved.split(/\n{2,}/);

  return paragraphs
    .map((para) => {
      let html = escapeHtml(para.trim());
      // Bold **text**
      html = html.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
      // Italics / Actions *text*
      html = html.replace(/\*([^*\n]+?)\*/g, '<em class="md-action">$1</em>');
      // Dialogue "text" or “text”
      html = html.replace(
        /(&quot;(?:(?!&quot;).)+?&quot;|“[^”\n]+?”)/g,
        '<span class="md-dialogue">$1</span>'
      );
      html = html.replace(/\n/g, "<br>");
      return `<p>${html}</p>`;
    })
    .join("");
}

// --- IMAGE COMPRESSION (256x256 center crop) ---
function compressAvatar(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const size = 256;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");

      const minSide = Math.min(img.width, img.height);
      const sx = (img.width - minSide) / 2;
      const sy = (img.height - minSide) / 2;
      ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);

      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

// --- HELPERS ---
function getActiveBot() {
  return state.bots.find((b) => b.id === state.activeBotId) || null;
}

function getActiveChat() {
  return state.chats.find((c) => c.id === state.activeChatId) || null;
}

function getActivePersona() {
  return state.personas.find((p) => p.id === state.settings?.activePersonaId) || null;
}

function renderAvatarEl(el, avatarData, fallbackName) {
  if (avatarData) {
    el.innerHTML = `<img src="${avatarData}" alt="" />`;
  } else {
    el.textContent = (fallbackName || "?").trim().charAt(0).toUpperCase() || "?";
  }
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

const COPY_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
const CHECK_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function updateSendButtonState() {
  const btn = $("btn-send");
  const input = $("chat-input");
  const chat = getActiveChat();
  if (!btn || !input) return;

  const lastMsg = chat?.messages?.[chat.messages.length - 1];
  const awaitingReply = Boolean(
    chat && !input.value.trim() && lastMsg && lastMsg.role === "user"
  );

  btn.textContent = awaitingReply ? "Reply" : "Send";
  btn.title = awaitingReply ? "Generate bot reply" : "Send";
}

function isMobile() {
  return window.innerWidth <= 860;
}

function closeMobileDrawers() {
  if (!isMobile()) return;
  $("left-sidebar").classList.add("collapsed");
  $("right-sidebar").classList.add("collapsed");
  $("drawer-backdrop").classList.add("hidden");
}

const AUTO_SCROLL_THRESHOLD = 80;

function getFeedDistanceFromBottom(feed = $("chat-feed")) {
  if (!feed) return 0;
  return Math.max(0, feed.scrollHeight - feed.scrollTop - feed.clientHeight);
}

function updateScrollBottomButton() {
  const btn = $("btn-scroll-bottom");
  const dot = $("scroll-stream-dot");
  const feed = $("chat-feed");
  if (!btn || !feed) return;

  const hasChat = Boolean(getActiveBot() && getActiveChat());
  const dist = getFeedDistanceFromBottom(feed);
  const hasOverflow = feed.scrollHeight - feed.clientHeight > AUTO_SCROLL_THRESHOLD;
  const showBtn = hasChat && hasOverflow && (!state.autoScrollLocked || dist > AUTO_SCROLL_THRESHOLD);

  btn.classList.toggle("hidden", !showBtn);
  if (dot) {
    dot.classList.toggle("hidden", !(showBtn && state.isGenerating));
  }
}

function scrollFeedToBottom(smooth = false) {
  const feed = $("chat-feed");
  if (!feed) return;
  state.autoScrollLocked = true;
  if (smooth && !state.isGenerating) {
    feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" });
  } else {
    feed.scrollTop = feed.scrollHeight;
    state.lastFeedScrollTop = feed.scrollTop;
  }
  updateScrollBottomButton();
}

// --- INITIALIZATION ---
async function init() {
  state.settings = await getSettings();
  state.bots = await getAllBots();
  state.personas = await getAllPersonas();

  if (isMobile()) {
    $("left-sidebar").classList.add("collapsed");
  }

  bindEvents();
  renderAll();

  if (state.bots.length > 0) {
    await selectBot(state.bots[0].id);
  }
}

// --- RENDERING ---
function renderAll() {
  renderBotList();
  renderChatList();
  renderPersonaList();
  renderHeaderAndRightBar();
  renderChatFeed({ scrollToBottom: true });
}

function renderBotList() {
  const list = $("bot-list");
  list.innerHTML = "";
  if (state.bots.length === 0) {
    list.innerHTML = `<div class="hint" style="padding:12px;">No bots yet. Import a V2 JSON or click "+ Create Bot" above.</div>`;
    return;
  }

  const userName = getActivePersona()?.name || "User";

  for (const bot of state.bots) {
    const card = document.createElement("div");
    card.className = `list-card ${bot.id === state.activeBotId ? "active" : ""}`;

    const avatar = document.createElement("div");
    avatar.className = "avatar avatar-md";
    renderAvatarEl(avatar, bot.avatar, bot.name);

    const rawPreview = bot.description || bot.scenario || bot.personality || "";
    const resolvedPreview = replacePlaceholders(rawPreview, bot.name, userName)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);

    const info = document.createElement("div");
    info.className = "list-card-info";
    info.innerHTML = `
      <div class="list-card-title">${escapeHtml(bot.name)}</div>
      <div class="list-card-sub">${escapeHtml(resolvedPreview)}</div>
    `;

    card.append(avatar, info);
    card.addEventListener("click", async () => {
      await selectBot(bot.id);
      closeMobileDrawers();
    });
    list.appendChild(card);
  }
}

function renderChatList() {
  const list = $("chat-list");
  const header = $("chat-list-header");
  const bot = getActiveBot();
  list.innerHTML = "";

  if (!bot) {
    header.textContent = "Select a bot first";
    return;
  }

  header.textContent = `Chats with ${bot.name} (${state.chats.length})`;

  for (const chat of state.chats) {
    const card = document.createElement("div");
    card.className = `list-card ${chat.id === state.activeChatId ? "active" : ""}`;

    const branchBadge = chat.parentChatId ? `<span class="branch-tag">Branch</span>` : "";
    const info = document.createElement("div");
    info.className = "list-card-info";
    info.innerHTML = `
      <div class="list-card-title">${escapeHtml(chat.title)}${branchBadge}</div>
      <div class="list-card-sub">${chat.messages.length} messages</div>
    `;

    const actions = document.createElement("div");
    actions.className = "list-card-actions";
    const delBtn = document.createElement("button");
    delBtn.className = "icon-btn";
    delBtn.style.width = "28px";
    delBtn.style.height = "28px";
    delBtn.style.fontSize = "13px";
    delBtn.title = "Delete Chat";
    delBtn.textContent = "✕";
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete "${chat.title}"?`)) return;
      await deleteChat(chat.id);
      state.chats = await getChatsByBot(bot.id);
      if (state.activeChatId === chat.id) {
        state.activeChatId = state.chats[0]?.id || null;
      }
      renderChatList();
      renderHeaderAndRightBar();
      renderChatFeed();
    });

    actions.appendChild(delBtn);
    card.append(info, actions);
    card.addEventListener("click", async () => {
      stopActiveAudio();
      stopActiveSfx();
      const healed = reconcileMemoryAfterTruncate(chat, { onlyImpossible: true });
      if (healed.changed) {
        await saveChat(chat);
        showToast(`Repaired ${healed.droppedBlocks} outdated memory block(s) on this branch`);
      }
      state.activeChatId = chat.id;
      state.editingMsgId = null;
      renderChatList();
      renderHeaderAndRightBar();
      renderChatFeed({ scrollToBottom: true });
      closeMobileDrawers();
    });
    list.appendChild(card);
  }
}

function renderPersonaList() {
  const list = $("persona-list");
  list.innerHTML = "";

  // Default (No Persona) option
  const defCard = document.createElement("div");
  defCard.className = `list-card ${!state.settings.activePersonaId ? "active" : ""}`;
  defCard.innerHTML = `
    <div class="list-card-info">
      <div class="list-card-title">Default (User)</div>
      <div class="list-card-sub">No custom persona description</div>
    </div>
  `;
  defCard.addEventListener("click", async () => {
    state.settings = await saveSettings({ ...state.settings, activePersonaId: null });
    renderPersonaList();
    renderHeaderAndRightBar();
    renderChatFeed();
  });
  list.appendChild(defCard);

  for (const p of state.personas) {
    const card = document.createElement("div");
    card.className = `list-card ${state.settings.activePersonaId === p.id ? "active" : ""}`;

    const info = document.createElement("div");
    info.className = "list-card-info";
    info.innerHTML = `
      <div class="list-card-title">${escapeHtml(p.name)}</div>
      <div class="list-card-sub">${escapeHtml(p.content || "No description")}</div>
    `;

    const editBtn = document.createElement("button");
    editBtn.className = "icon-btn";
    editBtn.style.width = "28px";
    editBtn.style.height = "28px";
    editBtn.style.fontSize = "13px";
    editBtn.textContent = "✎";
    editBtn.title = "Edit Persona";
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openPersonaModal(p);
    });

    card.append(info, editBtn);
    card.addEventListener("click", async () => {
      state.settings = await saveSettings({ ...state.settings, activePersonaId: p.id });
      renderPersonaList();
      renderHeaderAndRightBar();
      renderChatFeed();
      showToast(`Persona: ${p.name}`);
    });
    list.appendChild(card);
  }
}

function renderHeaderAndRightBar() {
  const bot = getActiveBot();
  const chat = getActiveChat();
  const persona = getActivePersona();

  if (bot) {
    renderAvatarEl($("active-bot-avatar"), bot.avatar, bot.name);
    $("active-bot-name").textContent = bot.name;
    $("active-chat-meta").textContent = chat ? chat.title : "No active chat";
    $("btn-edit-active-bot").classList.remove("hidden");
    $("btn-toggle-vn").classList.remove("hidden");
    $("btn-open-gallery").classList.remove("hidden");
    $("btn-open-voices").classList.remove("hidden");
  } else {
    renderAvatarEl($("active-bot-avatar"), "", "?");
    $("active-bot-name").textContent = "No Bot Selected";
    $("active-chat-meta").textContent = "Create or select a bot to begin";
    $("btn-toggle-vn").classList.add("hidden");
    $("btn-edit-active-bot").classList.add("hidden");
    $("btn-open-gallery").classList.add("hidden");
    $("btn-open-voices").classList.add("hidden");
    if (isVnModeActive()) toggleVnMode(false);
  }

  $("active-persona-badge").textContent = persona ? persona.name : "Default (User)";
  $("chat-model-slug").value = chat?.settings?.modelSlug || "";
  $("chat-model-slug").disabled = !chat;

  const canType = Boolean(bot && chat && !state.isGenerating);
  $("chat-input").disabled = !canType;
  $("btn-send").disabled = !canType;
  updateSendButtonState();
  renderRightSidebarControls();
  renderWildCardBar();
}

function renderChatFeed({ scrollToBottom = false } = {}) {
  const feed = $("chat-feed");
  const bot = getActiveBot();
  const chat = getActiveChat();
  const persona = getActivePersona();

  if (!bot || !chat) {
    feed.innerHTML = `
      <div class="empty-state">
        <h2>Ready to Roleplay</h2>
        <p>Add your OpenRouter key in <strong>API &amp; Backup Settings</strong>, then create a bot from the left panel.</p>
      </div>
    `;
    updateScrollBottomButton();
    return;
  }

  feed.classList.toggle("is-generating", state.isGenerating);

  const prevScrollTop = feed.scrollTop;
  let anchorMsgId = null;
  let anchorOffset = 0;

  if (!scrollToBottom && !state.autoScrollLocked) {
    const feedRect = feed.getBoundingClientRect();
    const rows = feed.querySelectorAll(".message-row[data-msg-id]");
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > feedRect.top + 4) {
        anchorMsgId = row.dataset.msgId;
        anchorOffset = rect.top - feedRect.top;
        break;
      }
    }
  }

  feed.innerHTML = "";
  const userName = persona?.name || "User";

  chat.messages.forEach((msg, index) => {
    const archivedCutoff = getSafeArchivedCount(chat);
    if (archivedCutoff > 0 && index === archivedCutoff) {
      const divider = document.createElement("div");
      divider.className = "memory-divider";
      divider.textContent = `Memory Cutoff · ${archivedCutoff} earlier messages compressed into ${chat.summaryBlocks?.length || 0} block(s)`;
      feed.appendChild(divider);
    }
    const row = document.createElement("div");
    row.className = `message-row role-${msg.role}`;
    row.dataset.msgId = msg.id;

    const avatar = document.createElement("div");
    avatar.className = "avatar avatar-sm";
    if (msg.role === "assistant") {
      renderAvatarEl(avatar, bot.avatar, bot.name);
    } else {
      renderAvatarEl(avatar, "", userName);
    }

    const wrap = document.createElement("div");
    wrap.className = "message-body-wrap";

    const sender = document.createElement("div");
    sender.className = "message-sender";
    sender.textContent = msg.role === "assistant" ? bot.name : userName;

    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    const activeText = msg.swipes[msg.activeSwipe] ?? "";

    if (state.editingMsgId === msg.id) {
      const ta = document.createElement("textarea");
      ta.className = "edit-textarea";
      ta.value = activeText;

      const editActions = document.createElement("div");
      editActions.className = "edit-actions";

      const btnCancel = document.createElement("button");
      btnCancel.className = "btn btn-ghost btn-sm";
      btnCancel.textContent = "Cancel";
      btnCancel.onclick = () => {
        state.editingMsgId = null;
        renderChatFeed();
      };

      const btnSave = document.createElement("button");
      btnSave.className = msg.role === "user" ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm";
      btnSave.textContent = "Save";
      btnSave.onclick = async () => {
        msg.swipes[msg.activeSwipe] = ta.value;
        state.editingMsgId = null;
        await saveChat(chat);
        renderChatFeed();
      };

      if (msg.role === "user") {
        const btnSaveSend = document.createElement("button");
        btnSaveSend.className = "btn btn-primary btn-sm";
        btnSaveSend.textContent = "Save & Send";
        btnSaveSend.onclick = async () => {
          const updatedText = ta.value.trim();
          if (!updatedText) {
            showToast("Message cannot be empty");
            return;
          }
          const trailingCount = chat.messages.length - 1 - index;
          if (trailingCount > 1) {
            const pastCutoff = index + 1 < getSafeArchivedCount(chat);
            const confirmMsg = pastCutoff
              ? `Save edit, delete ${trailingCount} later messages (past Memory Cutoff), and generate a new reply?`
              : `Save edit, delete ${trailingCount} later messages, and generate a new reply?`;
            if (!confirm(confirmMsg)) return;
          }

          stopActiveAudio();
          msg.swipes[msg.activeSwipe] = updatedText;
          chat.messages = chat.messages.slice(0, index + 1);
          reconcileMemoryAfterTruncate(chat);
          state.editingMsgId = null;
          await saveChat(chat);
          await generateAssistantReply();
        };

        editActions.append(btnCancel, btnSave, btnSaveSend);
      } else {
        editActions.append(btnCancel, btnSave);
      }

      bubble.append(ta, editActions);
    } else {
      bubble.innerHTML = activeText
        ? renderMarkdown(activeText, bot.name, userName)
        : `<p class="md-action">...</p>`;
    }

    // Message Action Controls
    const controls = document.createElement("div");
    controls.className = "message-controls";

    if (state.editingMsgId !== msg.id) {
      // Swipe switcher for assistant messages with > 1 swipe
      if (msg.role === "assistant" && msg.swipes.length > 1) {
        const nav = document.createElement("span");
        nav.className = "swipe-nav";

        const prev = document.createElement("button");
        prev.textContent = "◀";
        prev.disabled = msg.activeSwipe === 0;
        prev.onclick = async () => {
          stopActiveAudio();
          msg.activeSwipe--;
          await saveChat(chat);
          renderChatFeed();
        };

        const counter = document.createElement("span");
        counter.textContent = `${msg.activeSwipe + 1}/${msg.swipes.length}`;

        const next = document.createElement("button");
        next.textContent = "▶";
        next.disabled = msg.activeSwipe === msg.swipes.length - 1;
        next.onclick = async () => {
          stopActiveAudio();
          msg.activeSwipe++;
          await saveChat(chat);
          renderChatFeed();
        };

        nav.append(prev, counter, next);
        controls.appendChild(nav);
      }

      // Manual Fish Audio Voice button (assistant messages only)
      if (msg.role === "assistant" && activeText.trim()) {
        const btnVoice = makeMsgBtn("🔊 Voice", () => toggleMessageVoice(msg));
        btnVoice.classList.add("msg-tts-btn");
        btnVoice.dataset.ttsKey = `${msg.id}:${msg.activeSwipe}`;
        controls.appendChild(btnVoice);
      }

      // Regenerate / New Swipe (last assistant message, not greeting index 0)
      const isLast = index === chat.messages.length - 1;
      if (msg.role === "assistant" && isLast && index > 0) {
        const btnRegen = makeMsgBtn("↻ Swipe", () => regenerateLastMessage());
        controls.appendChild(btnRegen);
      }

      // Reply button when the latest message is from the user (e.g. after rewinding)
      if (msg.role === "user" && isLast) {
        controls.appendChild(makeMsgBtn("▶ Reply", () => generateAssistantReply()));
      }

      controls.appendChild(makeMsgBtn("Edit", () => {
        state.editingMsgId = msg.id;
        renderChatFeed();
      }));

      controls.appendChild(makeMsgBtn("Branch", () => branchFromMessage(index)));

      if (index < chat.messages.length - 1) {
        controls.appendChild(makeMsgBtn("Rewind", () => rewindToMessage(index)));
      }

      controls.appendChild(makeMsgBtn("Delete", () => deleteSingleMessage(index)));

      if (activeText.trim()) {
        const btnCopy = document.createElement("button");
        btnCopy.type = "button";
        btnCopy.className = "msg-btn msg-icon-btn";
        btnCopy.title = "Copy message";
        btnCopy.setAttribute("aria-label", "Copy message");
        btnCopy.innerHTML = COPY_ICON_SVG;
        btnCopy.onclick = async () => {
          const resolvedCopy = replacePlaceholders(activeText, bot.name, userName);
          const ok = await copyTextToClipboard(resolvedCopy);
          if (ok) {
            btnCopy.innerHTML = CHECK_ICON_SVG;
            btnCopy.classList.add("is-copied");
            showToast("Message copied");
            setTimeout(() => {
              btnCopy.innerHTML = COPY_ICON_SVG;
              btnCopy.classList.remove("is-copied");
            }, 1400);
          } else {
            showToast("Could not copy message");
          }
        };
        controls.appendChild(btnCopy);
      }
    }

    wrap.append(sender, bubble, controls);
    row.append(avatar, wrap);
    feed.appendChild(row);
  });

  if (scrollToBottom || state.autoScrollLocked) {
    state.autoScrollLocked = true;
    feed.scrollTop = feed.scrollHeight;
  } else if (anchorMsgId) {
    const safeId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(anchorMsgId) : anchorMsgId;
    const anchorEl = feed.querySelector(`[data-msg-id="${safeId}"]`);
    if (anchorEl) {
      const newFeedTop = feed.getBoundingClientRect().top;
      const newAnchorTop = anchorEl.getBoundingClientRect().top;
      feed.scrollTop += newAnchorTop - newFeedTop - anchorOffset;
    } else {
      feed.scrollTop = prevScrollTop;
    }
  } else {
    feed.scrollTop = prevScrollTop;
  }
  state.lastFeedScrollTop = feed.scrollTop;
  updateScrollBottomButton();
  updateSendButtonState();
  refreshTtsButtons();
  renderActiveLorePanel();
  if (!state.isGenerating && isVnModeActive()) {
    syncVnFromApp();
  }
}
function makeMsgBtn(label, handler) {
  const btn = document.createElement("button");
  btn.className = "msg-btn";
  btn.textContent = label;
  btn.addEventListener("click", handler);
  return btn;
}

// --- BOT & CHAT ACTIONS ---
async function selectBot(botId) {
  stopActiveAudio();
  stopActiveSfx();
  state.activeBotId = botId;
  state.editingMsgId = null;
  state.chats = await getChatsByBot(botId);

  if (state.chats.length === 0) {
    await createNewChatForBot(botId);
  } else {
    state.activeChatId = state.chats[0].id;
    const healed = reconcileMemoryAfterTruncate(state.chats[0], { onlyImpossible: true });
    if (healed.changed) {
      await saveChat(state.chats[0]);
      showToast(`Repaired ${healed.droppedBlocks} outdated memory block(s)`);
    }
  }

  renderAll();
}

async function createNewChatForBot(botId, customTitle = null) {
  const bot = state.bots.find((b) => b.id === botId);
  if (!bot) return;

  const messages = [];
  if (bot.greeting?.trim()) {
    messages.push({
      id: uid("msg"),
      role: "assistant",
      swipes: [bot.greeting.trim()],
      activeSwipe: 0,
      timestamp: Date.now(),
    });
  }

  const count = (await getChatsByBot(botId)).length + 1;
  const newChat = await saveChat({
    id: uid("chat"),
    botId,
    title: customTitle || `Chat #${count}`,
    parentChatId: null,
    messages,
  });

  state.chats = await getChatsByBot(botId);
  state.activeChatId = newChat.id;
  renderChatList();
  renderHeaderAndRightBar();
  renderChatFeed({ scrollToBottom: true });
}

async function branchFromMessage(msgIndex) {
  const chat = getActiveChat();
  if (!chat) return;

  const sliced = JSON.parse(JSON.stringify(chat.messages.slice(0, msgIndex + 1)));
  const branchDraft = {
    id: uid("chat"),
    botId: chat.botId,
    title: `${chat.title} (Branch)`,
    parentChatId: chat.id,
    messages: sliced,
    settings: JSON.parse(JSON.stringify(chat.settings)),
    summaryBlocks: JSON.parse(JSON.stringify(chat.summaryBlocks || [])),
    archivedCount: Number(chat.archivedCount) || 0,
    wildCards: JSON.parse(JSON.stringify(chat.wildCards || [])),
    wildCardTurnCounter: Number(chat.wildCardTurnCounter) || 0,
  };

  const { droppedBlocks } = reconcileMemoryAfterTruncate(branchDraft);
  const branch = await saveChat(branchDraft);

  state.chats = await getChatsByBot(chat.botId);
  state.activeChatId = branch.id;
  renderChatList();
  renderHeaderAndRightBar();
  renderChatFeed({ scrollToBottom: true });
  showToast(
    droppedBlocks > 0
      ? `Branched into new chat (cleared ${droppedBlocks} future memory block${droppedBlocks === 1 ? "" : "s"})`
      : "Branched into new chat"
  );
}

async function rewindToMessage(msgIndex) {
  const chat = getActiveChat();
  if (!chat) return;
  const pastCutoff = msgIndex + 1 <= getSafeArchivedCount(chat);
  const warning = pastCutoff
    ? "Rewind past the Memory Cutoff? Later messages and outdated future Memory Blocks will be removed so earlier messages become active again."
    : "Rewind chat to this message? Later messages will be deleted.";
  if (!confirm(warning)) return;

  chat.messages = chat.messages.slice(0, msgIndex + 1);
  const { droppedBlocks } = reconcileMemoryAfterTruncate(chat);
  await saveChat(chat);
  renderChatList();
  renderHeaderAndRightBar();
  renderChatFeed();
  if (droppedBlocks > 0) {
    showToast(`Rewound & unarchived ${droppedBlocks} future memory block${droppedBlocks === 1 ? "" : "s"}`);
  }
}

async function deleteSingleMessage(msgIndex) {
  const chat = getActiveChat();
  if (!chat) return;

  const prevArchived = Number(chat.archivedCount) || 0;
  chat.messages.splice(msgIndex, 1);

  if (msgIndex < prevArchived) {
    const blocks = Array.isArray(chat.summaryBlocks) ? chat.summaryBlocks : [];
    blocks.forEach((b, i) => {
      const end = getBlockEndCount(b, i, blocks.length, prevArchived);
      b.endCount = msgIndex < end ? Math.max(0, end - 1) : end;
    });
    chat.archivedCount = Math.max(0, prevArchived - 1);
  }

  reconcileMemoryAfterTruncate(chat, { onlyImpossible: true });
  await saveChat(chat);
  renderChatList();
  renderHeaderAndRightBar();
  renderChatFeed();
}

// --- GENERATION ENGINE ---
function resolveActiveModel(bot, chat) {
  return (
    chat?.settings?.modelSlug?.trim() ||
    bot?.modelSlug?.trim() ||
    state.settings.chatModel?.trim()
  );
}

function resolveAllowFallbacks(chat) {
  const mode = chat?.settings?.fallbackMode || "inherit";
  if (mode === "on") return true;
  if (mode === "off") return false;
  return state.settings?.allowFallbacks !== false;
}

async function generateAssistantReply() {
  const bot = getActiveBot();
  const chat = getActiveChat();
  if (!bot || !chat || state.isGenerating) return;

  stopActiveAudio();

  const assistantMsg = {
    id: uid("msg"),
    role: "assistant",
    swipes: [""],
    activeSwipe: 0,
    timestamp: Date.now(),
  };
  chat.messages.push(assistantMsg);
  await saveChat(chat);

  await runStreamForMessage(bot, chat, assistantMsg, getActiveHistorySlice(chat).slice(0, -1), {
    isNewTurn: true,
  });
}

async function sendUserMessage(overrideText = null) {
  const input = $("chat-input");
  const isOverride = typeof overrideText === "string";
  const text = (isOverride ? overrideText : input.value).trim();
  const bot = getActiveBot();
  const chat = getActiveChat();
  if (!bot || !chat || state.isGenerating) return;

  // Empty Send after rewinding/deleting to a user message generates a new bot reply
  if (!text) {
    const lastMsg = chat.messages[chat.messages.length - 1];
    if (lastMsg && lastMsg.role === "user") {
      await generateAssistantReply();
    }
    return;
  }

  if (!isOverride) {
    input.value = "";
    input.style.height = "auto";
    updateSendButtonState();
  }

  chat.messages.push({
    id: uid("msg"),
    role: "user",
    swipes: [text],
    activeSwipe: 0,
    timestamp: Date.now(),
  });

  await generateAssistantReply();
}

async function regenerateLastMessage() {
  const bot = getActiveBot();
  const chat = getActiveChat();
  if (!bot || !chat || state.isGenerating) return;

  const lastMsg = chat.messages[chat.messages.length - 1];
  if (!lastMsg || lastMsg.role !== "assistant") return;

  lastMsg.swipes.push("");
  lastMsg.activeSwipe = lastMsg.swipes.length - 1;
  await saveChat(chat);

  await runStreamForMessage(bot, chat, lastMsg, getActiveHistorySlice(chat).slice(0, -1));
}

async function runStreamForMessage(bot, chat, targetMsg, historySlice, { isNewTurn = false } = {}) {
  const persona = getActivePersona();
  const model = resolveActiveModel(bot, chat);

  state.isGenerating = true;
  state.abortController = new AbortController();
  $("btn-send").classList.add("hidden");
  $("btn-stop").classList.remove("hidden");
  $("chat-input").disabled = true;
  notifyVnStreamStart();
  renderChatFeed({ scrollToBottom: true });

  const payloadMessages = buildMessagesPayload({
    bot,
    chat,
    persona,
    historySlice,
  });

  const feed = $("chat-feed");
  const targetBubble = feed.querySelector(`[data-msg-id="${targetMsg.id}"] .message-bubble`);
  const userName = persona?.name || "User";

  let streamSucceeded = false;

  try {
    const finalContent = await streamCompletion({
      apiKey: state.settings.apiKey,
      model,
      messages: payloadMessages,
      allowFallbacks: resolveAllowFallbacks(chat),
      signal: state.abortController.signal,
      onToken: (_delta, fullText) => {
        targetMsg.swipes[targetMsg.activeSwipe] = fullText;
        if (targetBubble) {
          targetBubble.innerHTML = renderMarkdown(fullText, bot.name, userName);
          if (state.autoScrollLocked) {
            feed.scrollTop = feed.scrollHeight;
            state.lastFeedScrollTop = feed.scrollTop;
          }
          updateScrollBottomButton();
        }
      },
    });
    targetMsg.swipes[targetMsg.activeSwipe] = finalContent;
    streamSucceeded = Boolean(finalContent?.trim());
  } catch (err) {
    if (err.name === "AbortError") {
      showToast("Generation stopped");
    } else {
      showToast(err.message);
      if (!targetMsg.swipes[targetMsg.activeSwipe]) {
        targetMsg.swipes[targetMsg.activeSwipe] = `*[Error: ${err.message}]*`;
      }
    }
  } finally {
    state.abortController = null;
    await saveChat(chat);
    $("btn-stop").classList.add("hidden");
    $("btn-send").classList.remove("hidden");

    if (streamSucceeded) {
      $("btn-send").disabled = true;
      await checkAndRunMemoryCompression(bot, chat);
    }

    state.isGenerating = false;
    state.chats = await getChatsByBot(bot.id);
    renderChatList();
    renderHeaderAndRightBar();
    renderChatFeed();
    if (streamSucceeded && isNewTurn) {
      await handleWildCardTurnComplete(chat);
    }

    if (isVnModeActive()) {
      await notifyVnStreamEnd(targetMsg, streamSucceeded);
    } else if (!isMobile()) {
      $("chat-input").focus({ preventScroll: true });
    }
  }
}

// --- MODALS ---
function openBotModal(bot = null) {
  $("modal-bot-title").textContent = bot ? `Edit ${bot.name}` : "Create Bot";
  $("bot-id").value = bot?.id || "";
  $("bot-name").value = bot?.name || "";
  $("bot-model-override").value = bot?.modelSlug || "";
  $("bot-description").value = bot?.description || "";
  $("bot-personality").value = bot?.personality || "";
  $("bot-scenario").value = bot?.scenario || "";
  $("bot-greeting").value = bot?.greeting || "";
  $("bot-mes-example").value = bot?.mesExample || "";
  $("bot-custom-inst").value = bot?.customInstruction || "";
  state.pendingBotAvatar = bot?.avatar || "";
  renderAvatarEl($("bot-avatar-preview"), state.pendingBotAvatar, bot?.name || "?");

  $("btn-delete-bot").classList.toggle("hidden", !bot);
  $("modal-bot").classList.remove("hidden");
}

function openPersonaModal(persona = null) {
  $("modal-persona-title").textContent = persona ? "Edit Persona" : "New Persona";
  $("persona-id").value = persona?.id || "";
  $("persona-name").value = persona?.name || "";
  $("persona-content").value = persona?.content || "";
  $("btn-delete-persona").classList.toggle("hidden", !persona);
  $("modal-persona").classList.remove("hidden");
}

function formatLastSyncText(settings) {
  const action = settings?.lastSyncAction;
  const ts = Number(settings?.lastSyncAt) || 0;
  if (!action || !ts) {
    return "Last action on this device: None yet";
  }
  const verb = action === "push" ? "Pushed to Cloud" : "Pulled from Cloud";
  const when = new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return `Last action on this device: ${verb} · ${when}`;
}

function renderSyncStatus() {
  const el = $("gist-last-sync");
  if (!el) return;
  el.textContent = formatLastSyncText(state.settings);
  el.classList.toggle("is-push", state.settings?.lastSyncAction === "push");
  el.classList.toggle("is-pull", state.settings?.lastSyncAction === "pull");
}

function syncChatModelPreset(slug) {
  const presetEl = $("setting-chat-model-preset");
  if (!presetEl) return;
  const trimmed = String(slug || "").trim();
  const hasOption = Array.from(presetEl.options).some(
    (opt) => opt.value !== "custom" && opt.value === trimmed
  );
  presetEl.value = hasOption ? trimmed : "custom";
}

function openSettingsModal() {
  $("setting-api-key").value = state.settings.apiKey || "";
  $("setting-chat-model").value = state.settings.chatModel || "";
  syncChatModelPreset(state.settings.chatModel);
  $("setting-summary-model").value = state.settings.summaryModel || "";
  $("setting-wildcard-model").value = state.settings.wildCardModel || "";
  $("setting-allow-fallbacks").checked = state.settings.allowFallbacks !== false;
  $("setting-gist-token").value = state.settings.gistToken || "";
  $("setting-gist-id").value = state.settings.gistId || "";
  const ttsProv = state.settings.ttsProvider || "openrouter";
  $("setting-tts-provider").value = ttsProv;
  $("fish-direct-fields").classList.toggle("hidden", ttsProv === "openrouter");
  $("setting-fish-api-key").value = state.settings.fishApiKey || "";
  $("setting-fish-model").value = state.settings.fishModel || "drama-3";
  $("setting-fish-proxy-url").value = state.settings.fishProxyUrl || "";
  $("setting-tts-director-model").value = state.settings.ttsDirectorModel || "";
  $("setting-tts-use-director").checked = state.settings.ttsUseDirector !== false;
  $("setting-freesound-api-key").value = state.settings.freesoundApiKey || "";
  const sfxPct = Math.round((state.settings.vnSfxVolume ?? 0.6) * 100);
  $("setting-sfx-volume").value = String(sfxPct);
  $("setting-sfx-volume-val").textContent = `${sfxPct}%`;
  renderSyncStatus();
  $("modal-settings").classList.remove("hidden");
}

// --- EVENT BINDING ---
function bindEvents() {
  // Left Sidebar Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  // Drawers
  $("btn-toggle-left").onclick = () => {
    const left = $("left-sidebar");
    const opening = left.classList.contains("collapsed");
    if (isMobile() && opening) $("right-sidebar").classList.add("collapsed");
    left.classList.toggle("collapsed");
    if (isMobile()) $("drawer-backdrop").classList.toggle("hidden", !opening);
  };

  $("btn-toggle-right").onclick = () => {
    const right = $("right-sidebar");
    const opening = right.classList.contains("collapsed");
    if (isMobile() && opening) $("left-sidebar").classList.add("collapsed");
    right.classList.toggle("collapsed");
    if (isMobile()) $("drawer-backdrop").classList.toggle("hidden", !opening);
  };

  $("btn-close-left").onclick = closeMobileDrawers;
  $("btn-close-right").onclick = () => {
    $("right-sidebar").classList.add("collapsed");
    $("drawer-backdrop").classList.add("hidden");
  };
  $("drawer-backdrop").onclick = closeMobileDrawers;

  // Modals close buttons
  document.querySelectorAll(".modal-close").forEach((btn) => {
    btn.onclick = () => $(btn.dataset.close).classList.add("hidden");
  });

  // Bot CRUD
  $("input-import-bot").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsedBot = parseBotJson(await file.text());
      const saved = await saveBot(parsedBot);
      state.bots = await getAllBots();
      await selectBot(saved.id);
      closeMobileDrawers();
      showToast(`Imported "${saved.name}" (${saved.lore.length} lore entries)`);
    } catch (err) {
      showToast(err.message || "Failed to import bot JSON");
    }
    e.target.value = "";
  };

  $("btn-new-bot").onclick = () => openBotModal(null);
  $("btn-edit-active-bot").onclick = () => {
    const bot = getActiveBot();
    if (bot) openBotModal(bot);
  };

  $("bot-avatar-input").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      state.pendingBotAvatar = await compressAvatar(file);
      renderAvatarEl($("bot-avatar-preview"), state.pendingBotAvatar, $("bot-name").value);
    } catch {
      showToast("Failed to process image");
    }
    e.target.value = "";
  };

  $("btn-clear-avatar").onclick = () => {
    state.pendingBotAvatar = "";
    renderAvatarEl($("bot-avatar-preview"), "", $("bot-name").value);
  };

  $("btn-save-bot").onclick = async () => {
    const name = $("bot-name").value.trim();
    const description = $("bot-description").value.trim();
    if (!name || !description) {
      showToast("Bot Name and Description are required");
      return;
    }

    const existingId = $("bot-id").value;
    const existing = state.bots.find((b) => b.id === existingId);

    const saved = await saveBot({
      ...(existing || {}),
      id: existingId || uid("bot"),
      name,
      avatar: state.pendingBotAvatar,
      modelSlug: $("bot-model-override").value.trim(),
      description,
      personality: $("bot-personality").value.trim(),
      scenario: $("bot-scenario").value.trim(),
      greeting: $("bot-greeting").value.trim(),
      mesExample: $("bot-mes-example").value.trim(),
      customInstruction: $("bot-custom-inst").value.trim(),
    });

    state.bots = await getAllBots();
    $("modal-bot").classList.add("hidden");
    await selectBot(saved.id);
    showToast(existingId ? "Bot updated" : "Bot created");
  };

  $("btn-delete-bot").onclick = async () => {
    const id = $("bot-id").value;
    if (!id || !confirm("Delete this bot and all its chats?")) return;
    await deleteBotAndChats(id);
    state.bots = await getAllBots();
    $("modal-bot").classList.add("hidden");

    if (state.bots.length > 0) {
      await selectBot(state.bots[0].id);
    } else {
      state.activeBotId = null;
      state.activeChatId = null;
      state.chats = [];
      renderAll();
    }
    showToast("Bot deleted");
  };

  // New Chat
  $("btn-new-chat").onclick = async () => {
    if (!state.activeBotId) {
      showToast("Create or select a bot first");
      return;
    }
    await createNewChatForBot(state.activeBotId);
    closeMobileDrawers();
  };

  // Persona CRUD
  $("btn-new-persona").onclick = () => openPersonaModal(null);
  $("btn-save-persona").onclick = async () => {
    const name = $("persona-name").value.trim();
    if (!name) {
      showToast("Persona Name is required");
      return;
    }
    const id = $("persona-id").value || uid("persona");
    await savePersona({
      id,
      name,
      content: $("persona-content").value.trim(),
    });
    state.personas = await getAllPersonas();
    state.settings = await saveSettings({ ...state.settings, activePersonaId: id });
    $("modal-persona").classList.add("hidden");
    renderPersonaList();
    renderHeaderAndRightBar();
    renderChatFeed();
    showToast("Persona saved & activated");
  };

  $("btn-delete-persona").onclick = async () => {
    const id = $("persona-id").value;
    if (!id || !confirm("Delete this persona?")) return;
    await deletePersona(id);
    if (state.settings.activePersonaId === id) {
      state.settings = await saveSettings({ ...state.settings, activePersonaId: null });
    }
    state.personas = await getAllPersonas();
    $("modal-persona").classList.add("hidden");
    renderPersonaList();
    renderHeaderAndRightBar();
    renderChatFeed();
  };

  // Global Settings & JSON Transfer
  $("btn-open-settings").onclick = openSettingsModal;

  $("setting-chat-model-preset").addEventListener("change", (e) => {
    const val = e.target.value;
    if (val !== "custom") {
      $("setting-chat-model").value = val;
    } else {
      $("setting-chat-model").focus();
      $("setting-chat-model").select();
    }
  });

  $("setting-chat-model").addEventListener("input", (e) => {
    syncChatModelPreset(e.target.value);
  });
  $("btn-save-settings").onclick = async () => {
    state.settings = await saveSettings({
      ...state.settings,
      apiKey: $("setting-api-key").value.trim(),
      chatModel: $("setting-chat-model").value.trim(),
      summaryModel: $("setting-summary-model").value.trim(),
      wildCardModel: $("setting-wildcard-model").value.trim(),
      allowFallbacks: $("setting-allow-fallbacks").checked,
      gistToken: $("setting-gist-token").value.trim(),
      gistId: $("setting-gist-id").value.trim(),
      ttsProvider: $("setting-tts-provider").value,
      fishApiKey: $("setting-fish-api-key").value.trim(),
      fishModel: $("setting-fish-model").value,
      fishProxyUrl: $("setting-fish-proxy-url").value.trim(),
      ttsDirectorModel: $("setting-tts-director-model").value.trim(),
      ttsUseDirector: $("setting-tts-use-director").checked,
      freesoundApiKey: $("setting-freesound-api-key").value.trim(),
      vnSfxVolume: Math.max(0, Math.min(1, Number($("setting-sfx-volume").value) / 100)),
    });
    $("modal-settings").classList.add("hidden");
    renderRightSidebarControls();
    showToast("Settings saved");
  };

  $("setting-tts-provider").addEventListener("change", (e) => {
    $("fish-direct-fields").classList.toggle("hidden", e.target.value === "openrouter");
  });

  $("setting-sfx-volume").addEventListener("input", (e) => {
    $("setting-sfx-volume-val").textContent = `${e.target.value}%`;
  });

  $("btn-test-sfx").onclick = async () => {
    const key = $("setting-freesound-api-key").value.trim();
    const vol = Number($("setting-sfx-volume").value) / 100;
    const btn = $("btn-test-sfx");
    btn.disabled = true;
    btn.textContent = "⏳";
    try {
      const hit = await testFreesoundKey(key, vol);
      showToast(`SFX ready: ${hit.name}`);
    } catch (err) {
      showToast(err.message || "Freesound test failed");
    } finally {
      btn.disabled = false;
      btn.textContent = "▶ Test";
    }
  };

  $("btn-export-json").onclick = async () => {
    const includeKey = $("export-include-key").checked;
    const data = await exportDatabase(includeKey);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `monolith-rp-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Backup exported");
  };

  $("input-import-json").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      await importDatabase(parsed);
      state.settings = await getSettings();
      state.bots = await getAllBots();
      state.personas = await getAllPersonas();
      if (state.bots.length > 0) {
        await selectBot(state.bots[0].id);
      } else {
        renderAll();
      }
      $("modal-settings").classList.add("hidden");
      showToast("Backup imported successfully");
    } catch (err) {
      showToast(err.message || "Import failed");
    }
    e.target.value = "";
  };

  // Right Sidebar: Per-Chat Model Slug Override
  $("chat-model-slug").onchange = async (e) => {
    const chat = getActiveChat();
    if (!chat) return;
    chat.settings.modelSlug = e.target.value.trim();
    await saveChat(chat);
    showToast("Chat model updated");
  };

  // Chat Composer
  const chatInput = $("chat-input");
  chatInput.addEventListener("input", () => {
    chatInput.style.height = "auto";
    chatInput.style.height = `${Math.min(chatInput.scrollHeight, 160)}px`;
    updateSendButtonState();
  });

  chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !isMobile()) {
      e.preventDefault();
      sendUserMessage();
    }
  });

  $("btn-send").onclick = () => sendUserMessage();
  $("btn-stop").onclick = () => state.abortController?.abort();

  const chatFeed = $("chat-feed");
  chatFeed.addEventListener("scroll", () => {
    const currentTop = chatFeed.scrollTop;
    const dist = getFeedDistanceFromBottom(chatFeed);

    if (dist > AUTO_SCROLL_THRESHOLD) {
      state.autoScrollLocked = false;
    } else if (currentTop < state.lastFeedScrollTop && dist > 16) {
      state.autoScrollLocked = false;
    } else if (dist <= 24) {
      state.autoScrollLocked = true;
    }

    state.lastFeedScrollTop = currentTop;
    updateScrollBottomButton();
  }, { passive: true });

  $("btn-scroll-bottom").onclick = () => scrollFeedToBottom(true);
  bindPhase2Events();
  bindPhase4Events();
  initGallery({
    getActiveBot,
    getActiveChat,
    getActivePersona,
    showToast,
  });

  $("btn-open-gallery").onclick = () => openGalleryModal();

  initTts({
    getActiveBot,
    getActiveChat,
    getActivePersona,
    getSettings: () => state.settings,
    showToast,
    onBotUpdated: async () => {
      state.bots = await getAllBots();
    },
  });

  $("btn-open-voices").onclick = () => openVoicesModal();

  initVn({
    getActiveBot,
    getActiveChat,
    getActivePersona,
    getSettings: () => state.settings,
    updateSettings: async (patch) => {
      state.settings = await saveSettings({ ...state.settings, ...patch });
      return state.settings;
    },
    isGenerating: () => state.isGenerating,
    sendUserMessage: (text) => sendUserMessage(text),
    regenerateLastMessage: () => regenerateLastMessage(),
    stopGeneration: () => state.abortController?.abort(),
    renderMarkdown,
    showToast,
    scrollClassicToBottom: () => scrollFeedToBottom(false),
  });

  $("btn-toggle-vn").onclick = () => toggleVnMode();

  initWildCard({
    getActiveBot,
    getActiveChat,
    getActivePersona,
    getSettings: () => state.settings,
    showToast,
    refreshSidebarControls: () => renderRightSidebarControls(),
  });

  $("btn-export-gallery").onclick = async () => {
    const pack = await exportGalleryPack();
    const blob = new Blob([JSON.stringify(pack)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `monolith-rp-images-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Image pack exported");
  };

  $("input-import-gallery").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const count = await importGalleryPack(JSON.parse(await file.text()));
      await refreshGalleryBadge();
      showToast(`Imported ${count} reference image${count === 1 ? "" : "s"}`);
    } catch (err) {
      showToast(err.message || "Image pack import failed");
    }
    e.target.value = "";
  };
}

// ===== PHASE 2: RIGHT SIDEBAR CONTROLS & LOREBOOK =====

const DIFFICULTY_HINTS = {
  0: "Devoted (Extreme): deep prompt override — drops resistance and yields effortlessly to your lead.",
  1: "Pliant: warmly receptive and easily swooned by your lead.",
  2: "Balanced: natural reactions, neither overly submissive nor stubborn.",
  3: "Strict Autonomy: independent motives, firm boundaries, pushes back.",
  4: "Deadlock (Extreme): deep prompt override — unfair odds, zero plot armor, ruthless individuality.",
};

function ensureChatSettings(chat) {
  if (!chat.settings) chat.settings = {};
  chat.settings.length ??= "medium";
  chat.settings.difficulty ??= 2;
  chat.settings.userInstruction ??= "";
  chat.settings.modelSlug ??= "";
  chat.settings.pinnedLoreIds ??= [];
  chat.settings.disabledLoreIds ??= [];
  chat.settings.fallbackMode ??= "inherit";
  ensureWildCardState(chat);
  return chat.settings;
}

function renderRightSidebarControls() {
  const chat = getActiveChat();
  const hasChat = Boolean(chat);
  const settings = chat ? ensureChatSettings(chat) : null;

  // Provider Fallback buttons & live status hint
  const fbMode = hasChat ? settings.fallbackMode : "inherit";
  document.querySelectorAll("#fallback-selector .seg-btn").forEach((btn) => {
    btn.disabled = !hasChat;
    btn.classList.toggle("active", hasChat && btn.dataset.fallback === fbMode);
  });
  const effectiveFallback = resolveAllowFallbacks(chat);
  $("provider-status-hint").textContent = effectiveFallback
    ? "Provider: DeepInfra (Fallbacks ON)"
    : "Provider: DeepInfra Only (Strict · Fallbacks OFF)";

  // Length buttons
  document.querySelectorAll("#length-selector .seg-btn").forEach((btn) => {
    btn.disabled = !hasChat;
    btn.classList.toggle("active", hasChat && btn.dataset.length === settings.length);
  });

  // Difficulty buttons
  const diffVal = hasChat && settings.difficulty != null ? Number(settings.difficulty) : 2;
  document.querySelectorAll("#difficulty-selector .seg-btn").forEach((btn) => {
    btn.disabled = !hasChat;
    btn.classList.toggle("active", hasChat && Number(btn.dataset.difficulty) === diffVal);
  });
  $("difficulty-hint").textContent = DIFFICULTY_HINTS[diffVal] ?? DIFFICULTY_HINTS[2];

  // Priority User Custom Instruction
  const instEl = $("user-custom-instruction");
  instEl.disabled = !hasChat;
  if (document.activeElement !== instEl) {
    instEl.value = hasChat ? settings.userInstruction : "";
  }

  // Wild Card (Igor) Controls
  const wcToggle = $("wildcard-enabled-toggle");
  const wcSlider = $("wildcard-interval-slider");
  const wcIntervalVal = $("wildcard-interval-val");
  const wcStatus = $("wildcard-turn-status");
  const wcDealBtn = $("btn-wildcard-deal-now");

  if (wcToggle && wcSlider && wcIntervalVal && wcStatus && wcDealBtn) {
    wcToggle.disabled = !hasChat;
    wcSlider.disabled = !hasChat || !settings.wildCardEnabled;
    wcDealBtn.disabled = !hasChat || state.isGenerating;
    wcToggle.checked = hasChat ? Boolean(settings.wildCardEnabled) : true;
    const interval = hasChat ? settings.wildCardInterval : 3;
    wcSlider.value = String(interval);
    wcIntervalVal.textContent = `Every ${interval} turns`;

    if (!hasChat) {
      wcStatus.textContent = "Select a chat to configure Igor's Wild Card.";
    } else if (!settings.wildCardEnabled) {
      wcStatus.textContent = `Paused · ${chat.wildCards?.length || 0} active card(s)`;
    } else {
      const left = Math.max(1, interval - (Number(chat.wildCardTurnCounter) || 0));
      wcStatus.textContent = `Next Special Event in ${left} turn${left === 1 ? "" : "s"} · ${chat.wildCards?.length || 0} active`;
    }
  }

  $("btn-manage-lore").disabled = !getActiveBot();
  renderActiveLorePanel();
  renderMemoryStatus();
}

function renderActiveLorePanel() {
  const listEl = $("active-lore-list");
  const countEl = $("active-lore-count");
  const bot = getActiveBot();
  const chat = getActiveChat();

  if (!bot) {
    countEl.textContent = "0 active / 0 total";
    listEl.innerHTML = `<div class="hint">Select a bot to inspect lore.</div>`;
    return;
  }

  const evaluated = evaluateActiveLore(bot, chat, getActiveHistorySlice(chat));
  const activeCount = evaluated.filter((e) => e.active).length;
  countEl.textContent = `${activeCount} active / ${evaluated.length} total`;

  if (evaluated.length === 0) {
    listEl.innerHTML = `<div class="hint">No lore pieces yet. Click "Manage" to add entries or import a V2 JSON card.</div>`;
    return;
  }

  // Sort active items first so you immediately see who/what is in the scene
  const sorted = [...evaluated].sort((a, b) => Number(b.active) - Number(a.active));
  listEl.innerHTML = "";

  for (const item of sorted) {
    const { piece, active, status, matchedTerm } = item;
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = `lore-pill ${active ? "is-active" : ""} ${status === "muted" ? "is-muted" : ""}`;
    pill.title = active
      ? "Click to mute/unpin this lore piece in this chat"
      : "Click to pin/enable this lore piece in this chat";

    let badgeLabel = "Idle";
    if (status === "pinned") badgeLabel = "Pinned";
    else if (status === "always") badgeLabel = "Always";
    else if (status === "matched") badgeLabel = `Match`;
    else if (status === "muted") badgeLabel = "Muted";

    const subText =
      status === "matched" && matchedTerm
        ? `${getLoreTypeLabel(piece.type)} · "${escapeHtml(matchedTerm)}"`
        : getLoreTypeLabel(piece.type);

    pill.innerHTML = `
      <div class="lore-pill-main">
        <div class="lore-pill-name">${escapeHtml(piece.name)}</div>
        <div class="lore-pill-type">${subText}</div>
      </div>
      <span class="lore-status-tag st-${status}">${badgeLabel}</span>
    `;

    pill.addEventListener("click", () => toggleLoreOverride(piece.id, status));
    listEl.appendChild(pill);
  }
  refreshGalleryBadge();
}

async function toggleLoreOverride(loreId, currentStatus) {
  const chat = getActiveChat();
  if (!chat) return;
  const s = ensureChatSettings(chat);

  const pinned = new Set(s.pinnedLoreIds);
  const disabled = new Set(s.disabledLoreIds);

  // 1-tap state flip: ON -> OFF, OFF -> ON
  if (currentStatus === "pinned") {
    pinned.delete(loreId);
  } else if (currentStatus === "muted") {
    disabled.delete(loreId);
  } else if (currentStatus === "always" || currentStatus === "matched") {
    pinned.delete(loreId);
    disabled.add(loreId);
  } else {
    // idle -> force ON
    disabled.delete(loreId);
    pinned.add(loreId);
  }

  s.pinnedLoreIds = [...pinned];
  s.disabledLoreIds = [...disabled];
  await saveChat(chat);
  renderActiveLorePanel();
}

// --- LOREBOOK MANAGER MODAL ---
function openLoreModal() {
  const bot = getActiveBot();
  if (!bot) return;
  if (!Array.isArray(bot.lore)) bot.lore = [];

  state.loreFilter = "all";
  state.editingLoreId = null;
  $("modal-lore-title").textContent = `${bot.name} — Lorebook`;
  $("lore-editor-form").classList.add("hidden");

  document.querySelectorAll("#lore-filter-tabs .filter-chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.type === "all");
  });

  renderLoreModalList();
  $("modal-lore").classList.remove("hidden");
}

function renderLoreModalList() {
  const bot = getActiveBot();
  if (!bot) return;
  const lore = bot.lore || [];

  $("modal-lore-quota").textContent = `${lore.length} piece${lore.length === 1 ? "" : "s"}`;
  $("btn-add-lore").disabled = false;

  const filtered =
    state.loreFilter === "all"
      ? lore
      : lore.filter((p) => p.type === state.loreFilter);

  const container = $("lore-manager-list");
  container.innerHTML = "";

  if (filtered.length === 0) {
    container.innerHTML = `<div class="hint" style="padding:10px 2px;">No lore entries in this category.</div>`;
    return;
  }

  for (const piece of filtered) {
    const card = document.createElement("div");
    card.className = "lore-card";
    const keysStr = (piece.keywords || []).join(", ");
    card.innerHTML = `
      <div class="lore-card-top">
        <span class="lore-card-title">${escapeHtml(piece.name)}</span>
        <span class="lore-status-tag ${piece.alwaysActive ? "st-always" : ""}">
          ${escapeHtml(getLoreTypeLabel(piece.type))}${piece.alwaysActive ? " · Always" : ""}
        </span>
      </div>
      <div class="lore-card-preview">${escapeHtml(piece.content)}</div>
      ${keysStr ? `<div class="lore-card-keys">Keywords: ${escapeHtml(keysStr)}</div>` : ""}
    `;
    card.addEventListener("click", () => openLoreEditorForm(piece));
    container.appendChild(card);
  }
}

function openLoreEditorForm(piece = null) {
  state.editingLoreId = piece?.id || null;
  $("lore-edit-id").value = piece?.id || "";

  const defaultType = state.loreFilter !== "all" ? state.loreFilter : "character";
  const typeVal = piece?.type || defaultType;
  const typeDef = LORE_TYPES.find((t) => t.key === typeVal);

  $("lore-type").value = typeVal;
  $("lore-name").value = piece?.name || "";
  $("lore-keywords").value = (piece?.keywords || []).join(", ");
  $("lore-always-active").checked = piece ? Boolean(piece.alwaysActive) : Boolean(typeDef?.defaultAlways);
  $("lore-content").value = piece?.content || "";

  $("btn-delete-lore").classList.toggle("hidden", !piece);
  $("lore-editor-form").classList.remove("hidden");
  $("lore-name").focus();
}

function bindPhase2Events() {

  // Provider Fallback segmented control
  document.querySelectorAll("#fallback-selector .seg-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const chat = getActiveChat();
      if (!chat) return;
      ensureChatSettings(chat).fallbackMode = btn.dataset.fallback;
      await saveChat(chat);
      renderRightSidebarControls();
    });
  });

  // Length segmented control
  document.querySelectorAll("#length-selector .seg-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const chat = getActiveChat();
      if (!chat) return;
      ensureChatSettings(chat).length = btn.dataset.length;
      await saveChat(chat);
      renderRightSidebarControls();
    });
  });

  // Difficulty segmented control
  document.querySelectorAll("#difficulty-selector .seg-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const chat = getActiveChat();
      if (!chat) return;
      ensureChatSettings(chat).difficulty = Number(btn.dataset.difficulty);
      await saveChat(chat);
      renderRightSidebarControls();
    });
  });

  // Wild Card (Igor) Right Sidebar Controls
  $("wildcard-enabled-toggle").addEventListener("change", async (e) => {
    const chat = getActiveChat();
    if (!chat) return;
    ensureChatSettings(chat).wildCardEnabled = e.target.checked;
    await saveChat(chat);
    renderRightSidebarControls();
  });

  $("wildcard-interval-slider").addEventListener("input", (e) => {
    $("wildcard-interval-val").textContent = `Every ${e.target.value} turns`;
  });

  $("wildcard-interval-slider").addEventListener("change", async (e) => {
    const chat = getActiveChat();
    if (!chat) return;
    const val = Math.max(2, Math.min(5, Number(e.target.value) || 3));
    ensureChatSettings(chat).wildCardInterval = val;
    await saveChat(chat);
    renderRightSidebarControls();
  });

  $("btn-wildcard-deal-now").addEventListener("click", () => {
    if (state.isGenerating) return;
    closeMobileDrawers();
    triggerWildCardEvent({ manual: true });
  });

  // Priority User Custom Instruction (debounced auto-save)
  let instTimer = null;
  $("user-custom-instruction").addEventListener("input", (e) => {
    const chat = getActiveChat();
    if (!chat) return;
    ensureChatSettings(chat).userInstruction = e.target.value;
    clearTimeout(instTimer);
    instTimer = setTimeout(() => saveChat(chat), 350);
  });

  // Lorebook Modal Controls
  $("btn-manage-lore").onclick = openLoreModal;

  document.querySelectorAll("#lore-filter-tabs .filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.loreFilter = chip.dataset.type;
      document.querySelectorAll("#lore-filter-tabs .filter-chip").forEach((c) => {
        c.classList.toggle("active", c === chip);
      });
      renderLoreModalList();
    });
  });

  $("btn-add-lore").onclick = () => {
  if (!getActiveBot()) return;
  openLoreEditorForm(null);
  };

  // Auto-set defaultAlways when changing type for a NEW lore piece
  $("lore-type").addEventListener("change", (e) => {
    if (state.editingLoreId) return;
    const typeDef = LORE_TYPES.find((t) => t.key === e.target.value);
    $("lore-always-active").checked = Boolean(typeDef?.defaultAlways);
  });

  $("btn-cancel-lore").onclick = () => {
    $("lore-editor-form").classList.add("hidden");
    state.editingLoreId = null;
  };

  $("btn-save-lore").onclick = async () => {
    const bot = getActiveBot();
    if (!bot) return;
    if (!Array.isArray(bot.lore)) bot.lore = [];

    const name = $("lore-name").value.trim();
    const content = $("lore-content").value.trim();
    if (!name || !content) {
      showToast("Entry Name and Lore Content are required");
      return;
    }

    const keywords = $("lore-keywords")
      .value.split(",")
      .map((k) => k.trim())
      .filter(Boolean);

    const existingEntry = state.editingLoreId
      ? bot.lore.find((p) => p.id === state.editingLoreId)
      : null;

    const entry = {
      secondaryKeywords: [],
      selective: false,
      insertionOrder: 200,
      position: "after_char",
      ...(existingEntry || {}),
      id: state.editingLoreId || uid("lore"),
      type: $("lore-type").value,
      name,
      keywords,
      alwaysActive: $("lore-always-active").checked,
      content,
    };

    const idx = bot.lore.findIndex((p) => p.id === entry.id);
    if (idx >= 0) {
      bot.lore[idx] = entry;
    } else {
      bot.lore.push(entry);
    }

    await saveBot(bot);
    state.bots = await getAllBots();
    $("lore-editor-form").classList.add("hidden");
    state.editingLoreId = null;
    renderLoreModalList();
    renderActiveLorePanel();
    showToast("Lore piece saved");
  };

  $("btn-delete-lore").onclick = async () => {
    const bot = getActiveBot();
    if (!bot || !state.editingLoreId) return;
    if (!confirm("Delete this lore piece?")) return;

    bot.lore = (bot.lore || []).filter((p) => p.id !== state.editingLoreId);
    await deleteGallery(`lore:${state.editingLoreId}`);
    await deleteVnAsset(`char:lore:${state.editingLoreId}`);
    await saveBot(bot);
    state.bots = await getAllBots();
    $("lore-editor-form").classList.add("hidden");
    state.editingLoreId = null;
    renderLoreModalList();
    renderActiveLorePanel();
    showToast("Lore piece deleted");
  };
}

// ===== PHASE 4: ROLLING MEMORY COMPRESSOR & CLOUD SYNC =====

function renderMemoryStatus() {
const el = $("memory-status-summary");
const btn = $("btn-open-memory");
const chat = getActiveChat();

if (!chat) {
 el.textContent = `0 / ${SUMMARY_TRIGGER_COUNT} active · 0 blocks`;
 btn.disabled = true;
 return;
}

btn.disabled = false;
const activeCount = getActiveHistorySlice(chat).length;
const blockCount = Array.isArray(chat.summaryBlocks) ? chat.summaryBlocks.length : 0;
el.textContent = `${activeCount} / ${SUMMARY_TRIGGER_COUNT} active · ${blockCount} block${blockCount === 1 ? "" : "s"}`;
}

async function checkAndRunMemoryCompression(bot, chat) {
  if (state.isSummarizing) return;
  const persona = getActivePersona();
  state.isSummarizing = true;
  try {
    const compressed = await processRollingMemory({
      chat,
      bot,
      persona,
      settings: state.settings,
      onStatus: (msg) => showToast(msg),
    });
    if (compressed) {
      await saveChat(chat);
      showToast(`Memory updated (${chat.summaryBlocks.length} block${chat.summaryBlocks.length === 1 ? "" : "s"})`);
    }
  } catch (err) {
    showToast(`Memory summary error: ${err.message}`);
  } finally {
    state.isSummarizing = false;
  }
}

function openMemoryModal() {
const chat = getActiveChat();
if (!chat) return;
if (!Array.isArray(chat.summaryBlocks)) chat.summaryBlocks = [];
chat.archivedCount = getSafeArchivedCount(chat);

renderMemoryModalList();
$("modal-memory").classList.remove("hidden");
}

function renderMemoryModalList() {
const chat = getActiveChat();
if (!chat) return;

const blocks = chat.summaryBlocks || [];
const activeCount = getActiveHistorySlice(chat).length;
$("modal-memory-meta").textContent =
 `${blocks.length} / ${MAX_SUMMARY_BLOCKS} blocks · ${chat.archivedCount} archived / ${activeCount} active messages`;

$("btn-force-summarize").disabled = activeCount < SUMMARY_CHUNK_SIZE;

const container = $("memory-blocks-list");
container.innerHTML = "";

if (blocks.length === 0) {
 container.innerHTML = `<div class="hint" style="padding:10px 2px;">No summary blocks yet. Compression triggers automatically at ${SUMMARY_TRIGGER_COUNT} active messages.</div>`;
 return;
}

blocks.forEach((block, idx) => {
 const card = document.createElement("div");
 card.className = "memory-block-card";

 const header = document.createElement("div");
 header.className = "memory-block-header";
 header.innerHTML = `<span>Block #${idx + 1}${block.rangeLabel ? ` · ${escapeHtml(block.rangeLabel)}` : ""}</span>`;

 const delBtn = document.createElement("button");
 delBtn.type = "button";
 delBtn.className = "msg-btn";
 delBtn.textContent = "Delete";
 delBtn.onclick = async () => {
   if (!confirm(`Delete Memory Block #${idx + 1}?`)) return;
   chat.summaryBlocks.splice(idx, 1);
   await saveChat(chat);
   renderMemoryModalList();
   renderMemoryStatus();
   renderChatFeed();
 };
 header.appendChild(delBtn);

 const ta = document.createElement("textarea");
 ta.rows = 4;
 ta.dataset.blockIndex = String(idx);
 ta.value = block.content;

 card.append(header, ta);
 container.appendChild(card);
});
}

function bindPhase4Events() {
$("btn-open-memory").onclick = openMemoryModal;

$("btn-save-memory-blocks").onclick = async () => {
 const chat = getActiveChat();
 if (!chat) return;
 document.querySelectorAll("#memory-blocks-list textarea").forEach((ta) => {
   const idx = Number(ta.dataset.blockIndex);
   if (chat.summaryBlocks[idx]) {
     chat.summaryBlocks[idx].content = ta.value.trim();
   }
 });
 await saveChat(chat);
 $("modal-memory").classList.add("hidden");
 renderMemoryStatus();
 showToast("Memory blocks saved");
};

$("btn-force-summarize").onclick = async () => {
    const bot = getActiveBot();
    const chat = getActiveChat();
    const persona = getActivePersona();
    if (!bot || !chat || state.isSummarizing) return;

    const btn = $("btn-force-summarize");
    btn.disabled = true;
    btn.textContent = "Summarizing...";
    state.isSummarizing = true;

    try {
      const didRun = await processRollingMemory({
        chat,
        bot,
        persona,
        settings: state.settings,
        onStatus: (msg) => showToast(msg),
        forceOneChunk: true,
      });
      if (!didRun) {
        showToast(`Need at least ${SUMMARY_CHUNK_SIZE} active messages`);
      } else {
        await saveChat(chat);
        renderMemoryStatus();
        renderChatFeed();
        showToast("Summarized oldest 30 messages");
      }
    } catch (err) {
      showToast(err.message || "Summarization failed");
    } finally {
      state.isSummarizing = false;
      btn.textContent = "Summarize Oldest 30 Now";
      renderMemoryModalList();
    }
  };

$("btn-gist-push").onclick = async () => {
 const token = $("setting-gist-token").value.trim();
 const gistId = $("setting-gist-id").value.trim();
 if (!token) {
   showToast("Enter a GitHub Token (with 'gist' scope) first");
   return;
 }

 const lastReminder = formatLastSyncText(state.settings);
 const warningMsg = gistId
   ? `PUSH TO CLOUD?\n\nThis will OVERWRITE your GitHub Gist cloud backup with THIS device's current data.\n\n${lastReminder}\n\nProceed with Push?`
   : `PUSH TO CLOUD?\n\nThis will create a new private GitHub Gist backup from THIS device's current data.\n\n${lastReminder}\n\nProceed with Push?`;
 if (!confirm(warningMsg)) return;

 const btn = $("btn-gist-push");
 btn.disabled = true;
 btn.textContent = "Pushing...";
 try {
   const savedId = await pushToGist(token, gistId);
   $("setting-gist-id").value = savedId;
   state.settings = await saveSettings({
     ...state.settings,
     gistToken: token,
     gistId: savedId,
     lastSyncAction: "push",
     lastSyncAt: Date.now(),
   });
   renderSyncStatus();
   showToast("Pushed backup to private GitHub Gist");
 } catch (err) {
   showToast(err.message);
 } finally {
   btn.disabled = false;
   btn.textContent = "↑ Push to Cloud";
 }
};

$("btn-gist-pull").onclick = async () => {
 const token = $("setting-gist-token").value.trim();
 const gistId = $("setting-gist-id").value.trim();
 if (!token || !gistId) {
   showToast("Both GitHub Token and Gist ID are required to pull");
   return;
 }

 const lastReminder = formatLastSyncText(state.settings);
 const warningMsg =
   `PULL FROM CLOUD?\n\nThis will OVERWRITE this device's local bots, chats, personas, and settings with your GitHub Gist backup. Any unsynced changes on this device may be lost.\n\n${lastReminder}\n\nProceed with Pull?`;
 if (!confirm(warningMsg)) return;

 const btn = $("btn-gist-pull");
 btn.disabled = true;
 btn.textContent = "Pulling...";
 try {
   await pullFromGist(token, gistId);
   state.settings = await saveSettings({
     ...(await getSettings()),
     gistToken: token,
     gistId,
     lastSyncAction: "pull",
     lastSyncAt: Date.now(),
   });
   renderSyncStatus();
   state.bots = await getAllBots();
   state.personas = await getAllPersonas();
   if (state.bots.length > 0) {
     await selectBot(state.bots[0].id);
   } else {
     renderAll();
   }
   $("modal-settings").classList.add("hidden");
   showToast("Pulled backup from GitHub Gist");
 } catch (err) {
   showToast(err.message);
 } finally {
   btn.disabled = false;
   btn.textContent = "↓ Pull from Cloud";
 }
};
}

init();