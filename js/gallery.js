import { uid, getGallery, getAllGalleries, saveGallery } from "./db.js";
import { evaluateActiveLore, getLoreTypeLabel } from "./lore.js";
import { getActiveHistorySlice } from "./memory.js";

export const MAX_GALLERY_IMAGES = 5;

const $ = (id) => document.getElementById(id);

const galleryState = {
  ctx: null,
  isOpen: false,
  manageMode: false,
  showAllLore: false,
  selectedOwnerKey: null,
  entries: [],
  cache: new Map(), // ownerKey -> images[]
  lightboxImages: [],
  lightboxIndex: 0,
  lightboxOwnerName: "",
};

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function labelFromFilename(filename) {
  return String(filename || "")
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

// Preserves full aspect ratio (up to 960px) and transparency via WebP (JPEG fallback)
function compressReferenceImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const maxDim = 960;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);

      let dataUrl = canvas.toDataURL("image/webp", 0.85);
      if (!dataUrl.startsWith("data:image/webp")) {
        dataUrl = canvas.toDataURL("image/jpeg", 0.85);
      }
      resolve(dataUrl);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

async function loadGalleryCache() {
  const all = await getAllGalleries();
  galleryState.cache.clear();
  for (const rec of all) {
    if (rec?.ownerKey && Array.isArray(rec.images) && rec.images.length > 0) {
      galleryState.cache.set(rec.ownerKey, rec.images);
    }
  }
}

function getCachedImages(ownerKey) {
  return galleryState.cache.get(ownerKey) || [];
}

function buildSmartEntries() {
  const bot = galleryState.ctx?.getActiveBot();
  const chat = galleryState.ctx?.getActiveChat();
  const persona = galleryState.ctx?.getActivePersona();
  if (!bot) return [];

  const evaluated = evaluateActiveLore(bot, chat, getActiveHistorySlice(chat));
  const entries = [];

  // 1. In Scene (Active lore: characters first, plus any active lore with images or all active in manage mode)
  const inScene = evaluated
    .filter((item) => {
      if (!item.active) return false;
      const key = `lore:${item.piece.id}`;
      const hasImgs = getCachedImages(key).length > 0;
      return (
        item.piece.type === "character" ||
        hasImgs ||
        galleryState.showAllLore
      );
    })
    .sort((a, b) => {
      const aScore = (a.status === "matched" || a.status === "pinned" ? 2 : 1) + (a.piece.type === "character" ? 2 : 0);
      const bScore = (b.status === "matched" || b.status === "pinned" ? 2 : 1) + (b.piece.type === "character" ? 2 : 0);
      return bScore - aScore;
    });

  for (const item of inScene) {
    const ownerKey = `lore:${item.piece.id}`;
    entries.push({
      ownerKey,
      name: item.piece.name,
      group: "scene",
      tag: item.status === "always" ? "Always" : item.status === "pinned" ? "Pinned" : "In Scene",
      sub: `${getLoreTypeLabel(item.piece.type)} · ${item.status === "matched" && item.matchedTerm ? `Matched "${item.matchedTerm}"` : "Active in scene"}`,
      count: getCachedImages(ownerKey).length,
    });
  }

  // 2. Active Persona & Bot Card
  if (persona) {
    const ownerKey = `persona:${persona.id}`;
    entries.push({
      ownerKey,
      name: persona.name,
      group: "core",
      tag: "You",
      sub: "Active User Persona",
      count: getCachedImages(ownerKey).length,
    });
  }

  const botKey = `bot:${bot.id}`;
  entries.push({
    ownerKey: botKey,
    name: bot.name,
    group: "core",
    tag: "Card",
    sub: "Main Bot / Scenario Reference",
    count: getCachedImages(botKey).length,
  });

  // 3. Other Cast & Lore (Idle characters, anything with images, or all lore when toggled)
  const otherLore = evaluated.filter((item) => {
    if (item.active) return false;
    const key = `lore:${item.piece.id}`;
    const hasImgs = getCachedImages(key).length > 0;
    return (
      item.piece.type === "character" ||
      hasImgs ||
      galleryState.showAllLore
    );
  });

  for (const item of otherLore) {
    const ownerKey = `lore:${item.piece.id}`;
    entries.push({
      ownerKey,
      name: item.piece.name,
      group: "other",
      tag: getLoreTypeLabel(item.piece.type),
      sub: `${getLoreTypeLabel(item.piece.type)} · Idle`,
      count: getCachedImages(ownerKey).length,
    });
  }

  return entries;
}

function pickBestDefaultOwner(entries) {
  if (entries.length === 0) return null;
  if (
    galleryState.selectedOwnerKey &&
    entries.some((e) => e.ownerKey === galleryState.selectedOwnerKey)
  ) {
    return galleryState.selectedOwnerKey;
  }

  // Priority: In-Scene with images -> Any with images -> First In-Scene -> Core
  const sceneWithImgs = entries.find((e) => e.group === "scene" && e.count > 0);
  if (sceneWithImgs) return sceneWithImgs.ownerKey;

  const anyWithImgs = entries.find((e) => e.count > 0);
  if (anyWithImgs) return anyWithImgs.ownerKey;

  const firstScene = entries.find((e) => e.group === "scene");
  if (firstScene) return firstScene.ownerKey;

  return entries[0].ownerKey;
}

export async function refreshGalleryBadge() {
  const badge = $("gallery-badge");
  const btn = $("btn-open-gallery");
  if (!badge || !btn || !galleryState.ctx) return;

  const bot = galleryState.ctx.getActiveBot();
  if (!bot) {
    badge.classList.add("hidden");
    return;
  }

  await loadGalleryCache();
  const chat = galleryState.ctx.getActiveChat();
  const evaluated = evaluateActiveLore(bot, chat, getActiveHistorySlice(chat));

  // Count how many currently active in-scene lore entries have images
  let activeWithImages = 0;
  for (const item of evaluated) {
    if (item.active && getCachedImages(`lore:${item.piece.id}`).length > 0) {
      activeWithImages++;
    }
  }

  if (activeWithImages > 0) {
    badge.textContent = String(activeWithImages);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

export async function openGalleryModal(preferredOwnerKey = null) {
  if (!galleryState.ctx?.getActiveBot()) return;
  await loadGalleryCache();

  galleryState.isOpen = true;
  galleryState.selectedOwnerKey = preferredOwnerKey;
  galleryState.entries = buildSmartEntries();
  galleryState.selectedOwnerKey = pickBestDefaultOwner(galleryState.entries);

  renderGalleryModal();
  $("modal-gallery").classList.remove("hidden");
}

function closeGalleryModal() {
  galleryState.isOpen = false;
  $("modal-gallery").classList.add("hidden");
  closeLightbox();
}

function renderGalleryModal() {
  galleryState.entries = buildSmartEntries();
  if (!galleryState.entries.some((e) => e.ownerKey === galleryState.selectedOwnerKey)) {
    galleryState.selectedOwnerKey = pickBestDefaultOwner(galleryState.entries);
  }

  const manageBtn = $("btn-gallery-manage");
  manageBtn.textContent = galleryState.manageMode ? "Done Editing" : "Edit Labels / Delete";
  manageBtn.classList.toggle("btn-primary", galleryState.manageMode);
  manageBtn.classList.toggle("btn-secondary", !galleryState.manageMode);

  $("gallery-show-all-lore").checked = galleryState.showAllLore;

  const tabsEl = $("gallery-tabs");
  tabsEl.innerHTML = "";

  const groups = [
    { key: "scene", label: "In Scene" },
    { key: "core", label: "Persona & Card" },
    { key: "other", label: "Other Cast & Lore" },
  ];

  for (const grp of groups) {
    const items = galleryState.entries.filter((e) => e.group === grp.key);
    if (items.length === 0) continue;

    const section = document.createElement("div");
    section.className = "gallery-tab-group";

    const heading = document.createElement("div");
    heading.className = "gallery-group-label";
    heading.textContent = grp.label;
    section.appendChild(heading);

    const row = document.createElement("div");
    row.className = "gallery-pill-row";

    for (const entry of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isSelected = entry.ownerKey === galleryState.selectedOwnerKey;
      btn.className = `gallery-pill ${isSelected ? "active" : ""} ${entry.group === "scene" ? "is-scene" : ""}`;
      btn.innerHTML = `
        <span class="gallery-pill-name">${escapeHtml(entry.name)}</span>
        <span class="gallery-pill-count">${entry.count > 0 ? entry.count : "+"}</span>
      `;
      btn.onclick = () => {
        galleryState.selectedOwnerKey = entry.ownerKey;
        renderGalleryModal();
      };
      row.appendChild(btn);
    }

    section.appendChild(row);
    tabsEl.appendChild(section);
  }

  renderSelectedGalleryGrid();
}

function renderSelectedGalleryGrid() {
  const selected = galleryState.entries.find(
    (e) => e.ownerKey === galleryState.selectedOwnerKey
  );
  const grid = $("gallery-grid");
  const nameEl = $("gallery-selected-name");
  const metaEl = $("gallery-selected-meta");
  const uploadLabel = $("gallery-upload-label");

  if (!selected) {
    nameEl.textContent = "No Selection";
    metaEl.textContent = "";
    uploadLabel.classList.add("hidden");
    grid.innerHTML = `<div class="hint">Select a character or persona above.</div>`;
    return;
  }

  const images = getCachedImages(selected.ownerKey);
  nameEl.textContent = selected.name;
  metaEl.textContent = `${selected.sub} · ${images.length} / ${MAX_GALLERY_IMAGES} images`;

  const canUpload = images.length < MAX_GALLERY_IMAGES;
  uploadLabel.classList.toggle("hidden", !canUpload);

  grid.innerHTML = "";
  if (images.length === 0) {
    grid.innerHTML = `
      <div class="gallery-empty">
        <p>No reference images uploaded for <strong>${escapeHtml(selected.name)}</strong> yet.</p>
        <small class="hint">Upload 1–${MAX_GALLERY_IMAGES} PNG/JPG/WebP images (Standard, Fused, Sanctuary, etc.). Stored locally so your cloud Gist stays fast.</small>
      </div>
    `;
    return;
  }

  images.forEach((imgItem, idx) => {
    const card = document.createElement("div");
    card.className = "gallery-card";

    const frame = document.createElement("div");
    frame.className = "gallery-img-frame";
    frame.innerHTML = `<img src="${imgItem.dataUrl}" alt="${escapeHtml(imgItem.label || selected.name)}" loading="lazy" />`;
    frame.onclick = () => openLightbox(images, idx, selected.name);

    card.appendChild(frame);

    if (galleryState.manageMode) {
      const editBar = document.createElement("div");
      editBar.className = "gallery-card-edit";

      const labelInput = document.createElement("input");
      labelInput.type = "text";
      labelInput.value = imgItem.label || "";
      labelInput.placeholder = "Variant label (e.g. Standard)";
      labelInput.onchange = async (e) => {
        imgItem.label = e.target.value.trim();
        await saveGallery(selected.ownerKey, images);
        galleryState.cache.set(selected.ownerKey, images);
        galleryState.ctx.showToast("Label saved");
      };

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn gallery-del-btn";
      delBtn.textContent = "✕";
      delBtn.title = "Delete image";
      delBtn.onclick = async () => {
        if (!confirm(`Remove "${imgItem.label || "this image"}"?`)) return;
        const next = images.filter((i) => i.id !== imgItem.id);
        await saveGallery(selected.ownerKey, next);
        if (next.length > 0) {
          galleryState.cache.set(selected.ownerKey, next);
        } else {
          galleryState.cache.delete(selected.ownerKey);
        }
        renderGalleryModal();
        refreshGalleryBadge();
      };

      editBar.append(labelInput, delBtn);
      card.appendChild(editBar);
    } else if (imgItem.label) {
      const cap = document.createElement("div");
      cap.className = "gallery-card-caption";
      cap.textContent = imgItem.label;
      card.appendChild(cap);
    }

    grid.appendChild(card);
  });
}

// --- FULLSCREEN LIGHTBOX ---
function openLightbox(images, index, ownerName) {
  galleryState.lightboxImages = images;
  galleryState.lightboxIndex = index;
  galleryState.lightboxOwnerName = ownerName;
  renderLightbox();
  $("gallery-lightbox").classList.remove("hidden");
}

function closeLightbox() {
  $("gallery-lightbox").classList.add("hidden");
}

function renderLightbox() {
  const imgs = galleryState.lightboxImages;
  if (!imgs.length) return;
  const idx = galleryState.lightboxIndex;
  const current = imgs[idx];

  $("lightbox-img").src = current.dataUrl;
  const variant = current.label ? ` — ${current.label}` : "";
  $("lightbox-caption").textContent = `${galleryState.lightboxOwnerName}${variant} (${idx + 1}/${imgs.length})`;

  const multi = imgs.length > 1;
  $("lightbox-prev").classList.toggle("hidden", !multi);
  $("lightbox-next").classList.toggle("hidden", !multi);
}

function stepLightbox(delta) {
  const len = galleryState.lightboxImages.length;
  if (len <= 1) return;
  galleryState.lightboxIndex = (galleryState.lightboxIndex + delta + len) % len;
  renderLightbox();
}

// --- INIT & EVENT BINDINGS ---
export function initGallery(ctx) {
  galleryState.ctx = ctx;

  $("btn-gallery-manage").onclick = () => {
    galleryState.manageMode = !galleryState.manageMode;
    renderGalleryModal();
  };

  $("gallery-show-all-lore").onchange = (e) => {
    galleryState.showAllLore = e.target.checked;
    renderGalleryModal();
  };

  $("gallery-file-input").onchange = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    const ownerKey = galleryState.selectedOwnerKey;
    if (!ownerKey || files.length === 0) return;

    const existing = [...(await getGallery(ownerKey)).images];
    const remaining = MAX_GALLERY_IMAGES - existing.length;
    if (remaining <= 0) {
      ctx.showToast(`Maximum ${MAX_GALLERY_IMAGES} images reached for this entry`);
      return;
    }

    const toProcess = files.slice(0, remaining);
    let added = 0;

    for (const file of toProcess) {
      try {
        const dataUrl = await compressReferenceImage(file);
        existing.push({
          id: uid("img"),
          label: labelFromFilename(file.name),
          dataUrl,
          createdAt: Date.now(),
        });
        added++;
      } catch {
        ctx.showToast(`Could not process ${file.name}`);
      }
    }

    if (added > 0) {
      await saveGallery(ownerKey, existing);
      galleryState.cache.set(ownerKey, existing);
      renderGalleryModal();
      refreshGalleryBadge();
      const extraMsg = files.length > remaining ? ` (max ${MAX_GALLERY_IMAGES})` : "";
      ctx.showToast(`Added ${added} image${added === 1 ? "" : "s"}${extraMsg}`);
    }
  };

  // Close modal when clicking backdrop
  $("modal-gallery").addEventListener("click", (e) => {
    if (e.target === $("modal-gallery")) closeGalleryModal();
  });

  // Lightbox controls
  $("lightbox-close").onclick = closeLightbox;
  $("lightbox-prev").onclick = (e) => {
    e.stopPropagation();
    stepLightbox(-1);
  };
  $("lightbox-next").onclick = (e) => {
    e.stopPropagation();
    stepLightbox(1);
  };
  $("gallery-lightbox").addEventListener("click", (e) => {
    if (e.target === $("gallery-lightbox")) closeLightbox();
  });

  document.addEventListener("keydown", (e) => {
    const lbOpen = !$("gallery-lightbox").classList.contains("hidden");
    if (lbOpen) {
      if (e.key === "Escape") closeLightbox();
      else if (e.key === "ArrowLeft") stepLightbox(-1);
      else if (e.key === "ArrowRight") stepLightbox(1);
      return;
    }
    if (galleryState.isOpen && e.key === "Escape") {
      closeGalleryModal();
    }
  });
}