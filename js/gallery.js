import { uid, getGallery, getAllGalleries, saveGallery } from "./db.js";
import { evaluateActiveLore, getLoreTypeLabel } from "./lore.js";
import { getActiveHistorySlice } from "./memory.js";

export const MAX_GALLERY_IMAGES = 5;

const $ = (id) => document.getElementById(id);

const galleryState = {
  ctx: null,
  manageMode: false,
  showAllLore: false,
  selectedOwnerKey: null,
  pendingUploadOwnerKey: null,
  entries: [],
  slides: [], // Flat carousel slides in smart order
  activeSlideIndex: 0,
  cache: new Map(), // ownerKey -> images[]
  lightboxItems: [], // { dataUrl, label, ownerName }[]
  lightboxIndex: 0,
  scrollRaf: null,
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

  // 1. In Scene (Active lore: characters first, plus any active lore with images or all active when toggled)
  const inScene = evaluated
    .filter((item) => {
      if (!item.active) return false;
      const key = `lore:${item.piece.id}`;
      const hasImgs = getCachedImages(key).length > 0;
      return item.piece.type === "character" || hasImgs || galleryState.showAllLore;
    })
    .sort((a, b) => {
      const aScore =
        (a.status === "matched" || a.status === "pinned" ? 2 : 1) +
        (a.piece.type === "character" ? 2 : 0);
      const bScore =
        (b.status === "matched" || b.status === "pinned" ? 2 : 1) +
        (b.piece.type === "character" ? 2 : 0);
      return bScore - aScore;
    });

  for (const item of inScene) {
    const ownerKey = `lore:${item.piece.id}`;
    entries.push({
      ownerKey,
      name: item.piece.name,
      group: "scene",
      tag: item.status === "always" ? "Always" : item.status === "pinned" ? "Pinned" : "In Scene",
      sub: `${getLoreTypeLabel(item.piece.type)} · ${
        item.status === "matched" && item.matchedTerm
          ? `Matched "${item.matchedTerm}"`
          : "Active in scene"
      }`,
      count: getCachedImages(ownerKey).length,
    });
  }

  // 2. Active Persona & Main Bot Card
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

  // 3. Other Cast & Lore
  const otherLore = evaluated.filter((item) => {
    if (item.active) return false;
    const key = `lore:${item.piece.id}`;
    const hasImgs = getCachedImages(key).length > 0;
    return item.piece.type === "character" || hasImgs || galleryState.showAllLore;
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

function buildCarouselSlides(entries) {
  const slides = [];
  for (const entry of entries) {
    const images = getCachedImages(entry.ownerKey);
    if (images.length > 0) {
      images.forEach((imgItem, idx) => {
        slides.push({
          kind: "image",
          ownerKey: entry.ownerKey,
          ownerName: entry.name,
          group: entry.group,
          tag: entry.tag,
          sub: entry.sub,
          imgItem,
          variantIndex: idx,
          variantTotal: images.length,
        });
      });
    } else {
      slides.push({
        kind: "placeholder",
        ownerKey: entry.ownerKey,
        ownerName: entry.name,
        group: entry.group,
        tag: entry.tag,
        sub: entry.sub,
      });
    }
  }
  return slides;
}

function pickBestDefaultOwner(entries) {
  if (entries.length === 0) return null;
  if (
    galleryState.selectedOwnerKey &&
    entries.some((e) => e.ownerKey === galleryState.selectedOwnerKey)
  ) {
    return galleryState.selectedOwnerKey;
  }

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

  galleryState.manageMode = false;
  galleryState.selectedOwnerKey = preferredOwnerKey;
  galleryState.entries = buildSmartEntries();
  galleryState.selectedOwnerKey = pickBestDefaultOwner(galleryState.entries);

  $("modal-gallery").classList.remove("hidden");
  renderGalleryModal({ scrollInstant: true });
}

function closeGalleryModal() {
  $("modal-gallery").classList.add("hidden");
  closeLightbox();
}

function triggerUploadForOwner(ownerKey) {
  if (!ownerKey) return;
  galleryState.pendingUploadOwnerKey = ownerKey;
  $("gallery-file-input").click();
}

function renderGalleryModal({ scrollInstant = false } = {}) {
  galleryState.entries = buildSmartEntries();
  if (!galleryState.entries.some((e) => e.ownerKey === galleryState.selectedOwnerKey)) {
    galleryState.selectedOwnerKey = pickBestDefaultOwner(galleryState.entries);
  }
  galleryState.slides = buildCarouselSlides(galleryState.entries);

  const manageBtn = $("btn-gallery-manage");
  manageBtn.textContent = galleryState.manageMode ? "Done" : "Edit";
  manageBtn.classList.toggle("btn-primary", galleryState.manageMode);
  manageBtn.classList.toggle("btn-secondary", !galleryState.manageMode);

  $("gallery-modal-sub").textContent = galleryState.manageMode
    ? "Upload images, edit variant labels, or delete"
    : "Swipe left or right · Tap image to zoom";

  $("gallery-show-all-lore").checked = galleryState.showAllLore;
  $("gallery-carousel-view").classList.toggle("hidden", galleryState.manageMode);
  $("gallery-manage-view").classList.toggle("hidden", !galleryState.manageMode);

  renderPillStrip();

  if (galleryState.manageMode) {
    renderEditGrid();
  } else {
    renderCarousel(scrollInstant);
  }
}

function renderPillStrip() {
  const strip = $("gallery-pill-strip");
  strip.innerHTML = "";

  const groupOrder = ["scene", "core", "other"];
  let renderedGroupCount = 0;

  for (const grpKey of groupOrder) {
    const items = galleryState.entries.filter((e) => e.group === grpKey);
    if (items.length === 0) continue;

    if (renderedGroupCount > 0) {
      const sep = document.createElement("span");
      sep.className = "gallery-pill-sep";
      strip.appendChild(sep);
    }
    renderedGroupCount++;

    for (const entry of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.ownerKey = entry.ownerKey;
      const isSelected = entry.ownerKey === galleryState.selectedOwnerKey;
      btn.className = `gallery-pill ${isSelected ? "active" : ""} ${
        entry.group === "scene" ? "is-scene" : ""
      }`;

      const dotHtml =
        entry.group === "scene" ? `<span class="gallery-scene-dot"></span>` : "";
      btn.innerHTML = `
        ${dotHtml}
        <span class="gallery-pill-name">${escapeHtml(entry.name)}</span>
        <span class="gallery-pill-count">${entry.count}</span>
      `;

      btn.onclick = () => {
        galleryState.selectedOwnerKey = entry.ownerKey;
        if (galleryState.manageMode) {
          updateActivePillHighlight(entry.ownerKey);
          renderEditGrid();
        } else {
          scrollToOwnerFirstSlide(entry.ownerKey, true);
        }
      };

      strip.appendChild(btn);
    }
  }
}

function updateActivePillHighlight(ownerKey) {
  const strip = $("gallery-pill-strip");
  if (!strip) return;
  let activeBtn = null;
  strip.querySelectorAll(".gallery-pill").forEach((btn) => {
    const isMatch = btn.dataset.ownerKey === ownerKey;
    btn.classList.toggle("active", isMatch);
    if (isMatch) activeBtn = btn;
  });
  if (activeBtn) {
    activeBtn.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
  }
}

function renderCarousel(scrollInstant = false) {
  const track = $("gallery-carousel");
  track.innerHTML = "";

  if (galleryState.slides.length === 0) {
    track.innerHTML = `
      <div class="gallery-slide">
        <div class="gallery-slide-placeholder">
          <div class="gallery-placeholder-name">No Entries Available</div>
          <div class="gallery-placeholder-sub">Add character lore entries or select a bot to attach reference images.</div>
        </div>
      </div>
    `;
    updateCarouselChrome();
    return;
  }

  // Collect all uploaded images in slide order so Lightbox can step smoothly across them
  const allImageSlides = galleryState.slides.filter((s) => s.kind === "image");

  galleryState.slides.forEach((slide, slideIdx) => {
    const el = document.createElement("div");
    el.className = "gallery-slide";
    el.dataset.slideIndex = String(slideIdx);
    el.dataset.ownerKey = slide.ownerKey;

    if (slide.kind === "image") {
      const stage = document.createElement("div");
      stage.className = "gallery-slide-stage";

      const img = document.createElement("img");
      img.src = slide.imgItem.dataUrl;
      img.alt = slide.imgItem.label
        ? `${slide.ownerName} — ${slide.imgItem.label}`
        : slide.ownerName;
      img.loading = "lazy";
      stage.appendChild(img);

      // Subtle top badges (only if In Scene or multiple variants)
      if (slide.group === "scene" || slide.variantTotal > 1) {
        const badges = document.createElement("div");
        badges.className = "gallery-slide-badges";

        const leftBadge =
          slide.group === "scene"
            ? `<span class="gallery-slide-badge is-scene">${escapeHtml(slide.tag)}</span>`
            : `<span></span>`;
        const rightBadge =
          slide.variantTotal > 1
            ? `<span class="gallery-slide-badge">${slide.variantIndex + 1} / ${slide.variantTotal}</span>`
            : `<span></span>`;

        badges.innerHTML = `${leftBadge}${rightBadge}`;
        stage.appendChild(badges);
      }

      const lbIndex = allImageSlides.indexOf(slide);
      stage.onclick = () => {
        openLightbox(
          allImageSlides.map((s) => ({
            dataUrl: s.imgItem.dataUrl,
            label: s.imgItem.label,
            ownerName: s.ownerName,
          })),
          lbIndex
        );
      };

      const caption = document.createElement("div");
      caption.className = "gallery-slide-caption";
      const variantHtml = slide.imgItem.label
        ? `<span class="gallery-slide-variant"> · ${escapeHtml(slide.imgItem.label)}</span>`
        : "";
      caption.innerHTML = `
        <div class="gallery-slide-title">
          <span class="gallery-slide-owner">${escapeHtml(slide.ownerName)}</span>${variantHtml}
        </div>
        <span class="gallery-slide-tag ${slide.group === "scene" ? "is-scene" : ""}">${escapeHtml(slide.tag)}</span>
      `;

      el.append(stage, caption);
    } else {
      // Placeholder Card with Upload Button
      const ph = document.createElement("div");
      ph.className = "gallery-slide-placeholder";
      ph.innerHTML = `
        <div class="gallery-placeholder-icon">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
            <circle cx="8.5" cy="8.5" r="1.5"></circle>
            <polyline points="21 15 16 10 5 21"></polyline>
          </svg>
        </div>
        <div class="gallery-placeholder-name">${escapeHtml(slide.ownerName)}</div>
        <div class="gallery-placeholder-sub">${escapeHtml(slide.sub)} · No reference images uploaded yet.</div>
      `;

      const uploadBtn = document.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "btn btn-primary btn-sm";
      uploadBtn.textContent = "+ Upload Images";
      uploadBtn.onclick = () => triggerUploadForOwner(slide.ownerKey);
      ph.appendChild(uploadBtn);

      const caption = document.createElement("div");
      caption.className = "gallery-slide-caption";
      caption.innerHTML = `
        <div class="gallery-slide-title">
          <span class="gallery-slide-owner">${escapeHtml(slide.ownerName)}</span>
          <span class="gallery-slide-variant"> · Empty</span>
        </div>
        <span class="gallery-slide-tag ${slide.group === "scene" ? "is-scene" : ""}">${escapeHtml(slide.tag)}</span>
      `;

      el.append(ph, caption);
    }

    track.appendChild(el);
  });

  // Jump to the selected character's first slide once layout settles
  const targetIdx = Math.max(
    0,
    galleryState.slides.findIndex((s) => s.ownerKey === galleryState.selectedOwnerKey)
  );
  galleryState.activeSlideIndex = targetIdx;

  requestAnimationFrame(() => {
    scrollToSlideIndex(targetIdx, !scrollInstant);
    updateCarouselChrome();
  });
}

function scrollToSlideIndex(index, smooth = true) {
  const track = $("gallery-carousel");
  if (!track) return;
  const clamped = Math.max(0, Math.min(index, galleryState.slides.length - 1));
  const slideEl = track.children[clamped];
  if (!slideEl) return;

  galleryState.activeSlideIndex = clamped;
  const slide = galleryState.slides[clamped];
  if (slide) {
    galleryState.selectedOwnerKey = slide.ownerKey;
    updateActivePillHighlight(slide.ownerKey);
  }

  const targetLeft = slideEl.offsetLeft - (track.clientWidth - slideEl.clientWidth) / 2;
  track.scrollTo({
    left: Math.max(0, targetLeft),
    behavior: smooth ? "smooth" : "instant",
  });
  updateCarouselChrome();
}

function scrollToOwnerFirstSlide(ownerKey, smooth = true) {
  const idx = galleryState.slides.findIndex((s) => s.ownerKey === ownerKey);
  if (idx >= 0) {
    scrollToSlideIndex(idx, smooth);
  }
}

function syncCarouselActiveSlide() {
  const track = $("gallery-carousel");
  if (!track || galleryState.slides.length === 0) return;

  const centerX = track.scrollLeft + track.clientWidth / 2;
  let closestIdx = 0;
  let closestDist = Infinity;

  for (let i = 0; i < track.children.length; i++) {
    const child = track.children[i];
    const childCenter = child.offsetLeft + child.clientWidth / 2;
    const dist = Math.abs(childCenter - centerX);
    if (dist < closestDist) {
      closestDist = dist;
      closestIdx = i;
    }
  }

  if (closestIdx !== galleryState.activeSlideIndex) {
    galleryState.activeSlideIndex = closestIdx;
    const slide = galleryState.slides[closestIdx];
    if (slide && slide.ownerKey !== galleryState.selectedOwnerKey) {
      galleryState.selectedOwnerKey = slide.ownerKey;
      updateActivePillHighlight(slide.ownerKey);
    }
    updateCarouselChrome();
  }
}

function updateCarouselChrome() {
  const total = galleryState.slides.length;
  const idx = galleryState.activeSlideIndex;
  const counter = $("gallery-slide-counter");
  const prevBtn = $("gallery-prev-btn");
  const nextBtn = $("gallery-next-btn");

  if (counter) {
    counter.textContent = `${idx + 1} / ${total}`;
    counter.classList.toggle("hidden", total <= 1);
  }
  if (prevBtn) {
    prevBtn.disabled = idx <= 0;
    prevBtn.classList.toggle("hidden", total <= 1);
  }
  if (nextBtn) {
    nextBtn.disabled = idx >= total - 1;
    nextBtn.classList.toggle("hidden", total <= 1);
  }
}

// --- EDIT MODE GRID ---
function renderEditGrid() {
  const selected = galleryState.entries.find(
    (e) => e.ownerKey === galleryState.selectedOwnerKey
  );
  const grid = $("gallery-grid");
  const nameEl = $("gallery-selected-name");
  const metaEl = $("gallery-selected-meta");
  const uploadBtn = $("btn-gallery-upload");

  if (!selected) {
    nameEl.textContent = "No Selection";
    metaEl.textContent = "";
    uploadBtn.classList.add("hidden");
    grid.innerHTML = `<div class="hint">Select a character pill above.</div>`;
    return;
  }

  const images = getCachedImages(selected.ownerKey);
  nameEl.textContent = selected.name;
  metaEl.textContent = `${selected.sub} · ${images.length} / ${MAX_GALLERY_IMAGES} images`;

  uploadBtn.classList.toggle("hidden", images.length >= MAX_GALLERY_IMAGES);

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
    frame.innerHTML = `<img src="${imgItem.dataUrl}" alt="${escapeHtml(
      imgItem.label || selected.name
    )}" loading="lazy" />`;
    frame.onclick = () =>
      openLightbox(
        images.map((item) => ({
          dataUrl: item.dataUrl,
          label: item.label,
          ownerName: selected.name,
        })),
        idx
      );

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
      renderGalleryModal({ scrollInstant: true });
      refreshGalleryBadge();
    };

    editBar.append(labelInput, delBtn);
    card.append(frame, editBar);
    grid.appendChild(card);
  });
}

// --- FULLSCREEN LIGHTBOX ---
function openLightbox(items, index) {
  galleryState.lightboxItems = items;
  galleryState.lightboxIndex = index;
  renderLightbox();
  $("gallery-lightbox").classList.remove("hidden");
}

function closeLightbox() {
  $("gallery-lightbox").classList.add("hidden");
}

function renderLightbox() {
  const items = galleryState.lightboxItems;
  if (!items.length) return;
  const idx = galleryState.lightboxIndex;
  const current = items[idx];

  $("lightbox-img").src = current.dataUrl;
  const variant = current.label ? ` · ${current.label}` : "";
  $("lightbox-caption").textContent = `${current.ownerName}${variant} (${idx + 1}/${items.length})`;

  const multi = items.length > 1;
  $("lightbox-prev").classList.toggle("hidden", !multi);
  $("lightbox-next").classList.toggle("hidden", !multi);
}

function stepLightbox(delta) {
  const len = galleryState.lightboxItems.length;
  if (len <= 1) return;
  galleryState.lightboxIndex = (galleryState.lightboxIndex + delta + len) % len;
  renderLightbox();
}

// --- INIT & EVENT BINDINGS ---
export function initGallery(ctx) {
  galleryState.ctx = ctx;

  $("btn-gallery-manage").onclick = () => {
    galleryState.manageMode = !galleryState.manageMode;
    renderGalleryModal({ scrollInstant: true });
  };

  $("gallery-show-all-lore").onchange = (e) => {
    galleryState.showAllLore = e.target.checked;
    renderGalleryModal({ scrollInstant: true });
  };

  $("btn-gallery-upload").onclick = () => {
    triggerUploadForOwner(galleryState.selectedOwnerKey);
  };

  $("gallery-prev-btn").onclick = () => {
    scrollToSlideIndex(galleryState.activeSlideIndex - 1, true);
  };

  $("gallery-next-btn").onclick = () => {
    scrollToSlideIndex(galleryState.activeSlideIndex + 1, true);
  };

  $("gallery-carousel").addEventListener(
    "scroll",
    () => {
      if (galleryState.scrollRaf) cancelAnimationFrame(galleryState.scrollRaf);
      galleryState.scrollRaf = requestAnimationFrame(syncCarouselActiveSlide);
    },
    { passive: true }
  );

  $("gallery-file-input").onchange = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    const ownerKey = galleryState.pendingUploadOwnerKey || galleryState.selectedOwnerKey;
    galleryState.pendingUploadOwnerKey = null;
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
      galleryState.selectedOwnerKey = ownerKey;
      renderGalleryModal({ scrollInstant: true });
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

    const modalOpen = !$("modal-gallery").classList.contains("hidden");
    if (!modalOpen) return;

    if (e.key === "Escape") {
      closeGalleryModal();
    } else if (
      !galleryState.manageMode &&
      document.activeElement?.tagName !== "INPUT"
    ) {
      if (e.key === "ArrowLeft") scrollToSlideIndex(galleryState.activeSlideIndex - 1, true);
      else if (e.key === "ArrowRight") scrollToSlideIndex(galleryState.activeSlideIndex + 1, true);
    }
  });
}