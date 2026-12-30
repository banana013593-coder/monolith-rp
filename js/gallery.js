import { uid, getGallery, getAllGalleries, saveGallery } from "./db.js";
import { evaluateActiveLore, getLoreTypeLabel } from "./lore.js";
import { getActiveHistorySlice } from "./memory.js";

export const MAX_GALLERY_IMAGES = 5;
export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 5;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;

const GROUP_DEFS = [
  { key: "active", label: "Active Lore" },
  { key: "inactive", label: "Inactive Lore" },
  { key: "persona", label: "Persona" },
];

const ZOOM_ICON_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="11" y1="8" x2="11" y2="14"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>`;

const $ = (id) => document.getElementById(id);

const galleryState = {
  ctx: null,
  manageMode: false,
  showAllLore: false,
  activeGroup: "active", // "active" | "inactive" | "persona"
  expandedGroups: { active: false, inactive: false, persona: false },
  selectedOwnerKey: null,
  pendingUploadOwnerKey: null,
  groups: { active: [], inactive: [], persona: [] },
  slides: [], // Entries in activeGroup ONLY (1 slide = 1 lore piece/entry)
  activeSlideIndex: 0,
  variantIndexMap: new Map(), // ownerKey -> currently displayed variant index
  cache: new Map(), // ownerKey -> images[]
  lightboxItems: [],
  lightboxIndex: 0,
  lightboxZoom: { scale: 1, tx: 0, ty: 0 },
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

function getGroupLabel(groupKey) {
  return GROUP_DEFS.find((g) => g.key === groupKey)?.label || groupKey;
}

function getVariantIndex(ownerKey, total) {
  if (total <= 0) return 0;
  const raw = galleryState.variantIndexMap.get(ownerKey) || 0;
  const clamped = Math.max(0, Math.min(raw, total - 1));
  galleryState.variantIndexMap.set(ownerKey, clamped);
  return clamped;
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

function buildGroupedEntries() {
  const bot = galleryState.ctx?.getActiveBot();
  const chat = galleryState.ctx?.getActiveChat();
  const persona = galleryState.ctx?.getActivePersona();
  const groups = { active: [], inactive: [], persona: [] };
  if (!bot) return groups;

  const evaluated = evaluateActiveLore(bot, chat, getActiveHistorySlice(chat));

  // 1. Active Lore (In Scene)
  const activeItems = evaluated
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

  for (const item of activeItems) {
    const ownerKey = `lore:${item.piece.id}`;
    groups.active.push({
      ownerKey,
      name: item.piece.name,
      group: "active",
      tag: item.status === "always" ? "Always" : item.status === "pinned" ? "Pinned" : "In Scene",
      sub: `${getLoreTypeLabel(item.piece.type)} · ${
        item.status === "matched" && item.matchedTerm
          ? `Matched "${item.matchedTerm}"`
          : "Active in scene"
      }`,
      count: getCachedImages(ownerKey).length,
    });
  }

  // 2. Inactive Lore (+ Main Bot Card at bottom so card cover art remains accessible)
  const inactiveItems = evaluated.filter((item) => {
    if (item.active) return false;
    const key = `lore:${item.piece.id}`;
    const hasImgs = getCachedImages(key).length > 0;
    return item.piece.type === "character" || hasImgs || galleryState.showAllLore;
  });

  for (const item of inactiveItems) {
    const ownerKey = `lore:${item.piece.id}`;
    groups.inactive.push({
      ownerKey,
      name: item.piece.name,
      group: "inactive",
      tag: getLoreTypeLabel(item.piece.type),
      sub: `${getLoreTypeLabel(item.piece.type)} · Idle`,
      count: getCachedImages(ownerKey).length,
    });
  }

  const botKey = `bot:${bot.id}`;
  groups.inactive.push({
    ownerKey: botKey,
    name: bot.name,
    group: "inactive",
    tag: "Main Card",
    sub: "Main Bot / Scenario Reference",
    count: getCachedImages(botKey).length,
  });

  // 3. Persona (Dedicated Group)
  if (persona) {
    const ownerKey = `persona:${persona.id}`;
    groups.persona.push({
      ownerKey,
      name: persona.name,
      group: "persona",
      tag: "Persona",
      sub: "Active User Persona",
      count: getCachedImages(ownerKey).length,
    });
  }

  return groups;
}

function findEntryAcrossGroups(groups, ownerKey) {
  if (!ownerKey) return null;
  for (const def of GROUP_DEFS) {
    const found = groups[def.key].find((e) => e.ownerKey === ownerKey);
    if (found) return found;
  }
  return null;
}

function pickBestDefaultSelection(groups, preferredOwnerKey = null) {
  const preferred = findEntryAcrossGroups(groups, preferredOwnerKey);
  if (preferred) {
    return { group: preferred.group, ownerKey: preferred.ownerKey };
  }

  // Prefer Active Lore first (entry with images first, otherwise first active entry)
  if (groups.active.length > 0) {
    const withImgs = groups.active.find((e) => e.count > 0);
    return { group: "active", ownerKey: (withImgs || groups.active[0]).ownerKey };
  }

  if (groups.inactive.length > 0) {
    const withImgs = groups.inactive.find((e) => e.count > 0);
    return { group: "inactive", ownerKey: (withImgs || groups.inactive[0]).ownerKey };
  }

  if (groups.persona.length > 0) {
    return { group: "persona", ownerKey: groups.persona[0].ownerKey };
  }

  return { group: "active", ownerKey: null };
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
  galleryState.expandedGroups = { active: false, inactive: false, persona: false };
  galleryState.groups = buildGroupedEntries();

  const pick = pickBestDefaultSelection(galleryState.groups, preferredOwnerKey);
  galleryState.activeGroup = pick.group;
  galleryState.selectedOwnerKey = pick.ownerKey;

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
  galleryState.groups = buildGroupedEntries();

  // Keep current selection if it still exists; otherwise pick best default
  const existing = findEntryAcrossGroups(galleryState.groups, galleryState.selectedOwnerKey);
  if (existing) {
    galleryState.activeGroup = existing.group;
  } else {
    const pick = pickBestDefaultSelection(galleryState.groups);
    galleryState.activeGroup = pick.group;
    galleryState.selectedOwnerKey = pick.ownerKey;
  }

  // Strictly scope carousel slides to the active group only (1 slide per lore piece)
  galleryState.slides = galleryState.groups[galleryState.activeGroup] || [];

  const manageBtn = $("btn-gallery-manage");
  manageBtn.textContent = galleryState.manageMode ? "Done" : "Edit";
  manageBtn.classList.toggle("btn-primary", galleryState.manageMode);
  manageBtn.classList.toggle("btn-secondary", !galleryState.manageMode);

  $("gallery-modal-sub").textContent = galleryState.manageMode
    ? "Expand a group above to upload, rename labels, or delete"
    : "Tap image for next variant · Swipe left/right for next entry";

  $("gallery-show-all-lore").checked = galleryState.showAllLore;
  $("gallery-carousel-view").classList.toggle("hidden", galleryState.manageMode);
  $("gallery-manage-view").classList.toggle("hidden", !galleryState.manageMode);

  renderGroupAccordions();

  if (galleryState.manageMode) {
    renderEditGrid();
  } else {
    renderCarousel(scrollInstant);
  }
}

function renderGroupAccordions() {
  const container = $("gallery-groups");
  if (!container) return;
  container.innerHTML = "";

  GROUP_DEFS.forEach((def, idx) => {
    if (idx > 0) {
      const divider = document.createElement("div");
      divider.className = "gallery-group-divider";
      container.appendChild(divider);
    }

    const items = galleryState.groups[def.key] || [];
    const isExpanded = Boolean(galleryState.expandedGroups[def.key]);
    const isCurrentScope = galleryState.activeGroup === def.key;

    const section = document.createElement("div");
    section.className = `gallery-group-section ${isCurrentScope ? "is-current-scope" : ""}`;

    const headerBtn = document.createElement("button");
    headerBtn.type = "button";
    headerBtn.className = "gallery-group-header";
    headerBtn.setAttribute("aria-expanded", String(isExpanded));

    const dotHtml =
      def.key === "active" && items.length > 0
        ? `<span class="gallery-scene-dot"></span>`
        : "";

    headerBtn.innerHTML = `
      <span class="gallery-group-left">
        <span class="gallery-chevron">${isExpanded ? "v" : "&gt;"}</span>
        ${dotHtml}
        <span class="gallery-group-title">${escapeHtml(def.label)}</span>
      </span>
      <span class="gallery-group-count">${items.length}</span>
    `;

    headerBtn.onclick = () => {
      galleryState.expandedGroups[def.key] = !galleryState.expandedGroups[def.key];
      renderGroupAccordions();
    };

    section.appendChild(headerBtn);

    if (isExpanded) {
      const body = document.createElement("div");
      body.className = "gallery-group-body";

      if (items.length === 0) {
        const emptyMsg =
          def.key === "active"
            ? "No active lore entries in this scene."
            : def.key === "persona"
            ? "No active persona selected."
            : "No inactive lore entries.";
        body.innerHTML = `<div class="gallery-group-empty">${emptyMsg}</div>`;
      } else {
        for (const entry of items) {
          const row = document.createElement("button");
          row.type = "button";
          row.dataset.ownerKey = entry.ownerKey;
          row.className = `gallery-entry-row ${
            entry.ownerKey === galleryState.selectedOwnerKey ? "active" : ""
          }`;

          row.innerHTML = `
            <span class="gallery-entry-name">${escapeHtml(entry.name)}</span>
            <span class="gallery-entry-meta">
              ${
                def.key === "inactive" && entry.tag === "Main Card"
                  ? `<span class="gallery-entry-mini-tag">Card</span>`
                  : ""
              }
              <span class="gallery-pill-count">${entry.count}</span>
            </span>
          `;

          row.onclick = () => {
            const switchingGroup = galleryState.activeGroup !== def.key;
            galleryState.activeGroup = def.key;
            galleryState.selectedOwnerKey = entry.ownerKey;

            // Keep accordion expanded (manual collapse only)
            updateAccordionActiveState();

            if (galleryState.manageMode) {
              renderEditGrid();
            } else if (switchingGroup) {
              galleryState.slides = galleryState.groups[def.key] || [];
              renderCarousel(true);
            } else {
              scrollToOwnerSlide(entry.ownerKey, true);
            }
          };

          body.appendChild(row);
        }
      }

      section.appendChild(body);
    }

    container.appendChild(section);
  });
}

function updateAccordionActiveState() {
  const container = $("gallery-groups");
  if (!container) return;

  const sections = container.querySelectorAll(".gallery-group-section");
  sections.forEach((sec, idx) => {
    const def = GROUP_DEFS[idx];
    if (def) {
      sec.classList.toggle("is-current-scope", def.key === galleryState.activeGroup);
    }
  });

  container.querySelectorAll(".gallery-entry-row").forEach((row) => {
    row.classList.toggle("active", row.dataset.ownerKey === galleryState.selectedOwnerKey);
  });
}

// --- CAROUSEL VIEW (1 SLIDE PER ENTRY, SCOPED TO ACTIVE GROUP) ---
function renderCarousel(scrollInstant = false) {
  const track = $("gallery-carousel");
  track.innerHTML = "";

  if (galleryState.slides.length === 0) {
    track.innerHTML = `
      <div class="gallery-slide">
        <div class="gallery-slide-placeholder">
          <div class="gallery-placeholder-name">No Entries in ${escapeHtml(getGroupLabel(galleryState.activeGroup))}</div>
          <div class="gallery-placeholder-sub">Expand another group above to view its reference images.</div>
        </div>
      </div>
    `;
    galleryState.activeSlideIndex = 0;
    updateCarouselChrome();
    return;
  }

  galleryState.slides.forEach((entry, slideIdx) => {
    const el = document.createElement("div");
    el.className = "gallery-slide";
    el.dataset.slideIndex = String(slideIdx);
    el.dataset.ownerKey = entry.ownerKey;

    const images = getCachedImages(entry.ownerKey);

    if (images.length > 0) {
      const currentIdx = getVariantIndex(entry.ownerKey, images.length);
      const currentImg = images[currentIdx];

      const stage = document.createElement("div");
      stage.className = `gallery-slide-stage ${images.length > 1 ? "is-cycleable" : ""}`;
      stage.title = images.length > 1 ? "Tap to view next image variant" : "";

      const img = document.createElement("img");
      img.src = currentImg.dataUrl;
      img.alt = currentImg.label ? `${entry.name} — ${currentImg.label}` : entry.name;
      img.loading = "lazy";
      stage.appendChild(img);

      // Top badges (Status tag on left, Variant count on right)
      const badges = document.createElement("div");
      badges.className = "gallery-slide-badges";

      const leftBadge =
        entry.group === "active"
          ? `<span class="gallery-slide-badge is-scene">${escapeHtml(entry.tag)}</span>`
          : `<span class="gallery-slide-badge">${escapeHtml(entry.tag)}</span>`;

      const rightBadgeEl = document.createElement("span");
      rightBadgeEl.className = "gallery-slide-badge";
      rightBadgeEl.textContent = `${currentIdx + 1} / ${images.length}`;

      badges.innerHTML = leftBadge;
      badges.appendChild(rightBadgeEl);
      stage.appendChild(badges);

      // Dedicated Zoom Button (replaces tap-to-zoom)
      const zoomBtn = document.createElement("button");
      zoomBtn.type = "button";
      zoomBtn.className = "icon-btn gallery-zoom-btn";
      zoomBtn.title = "Zoom image";
      zoomBtn.setAttribute("aria-label", "Zoom image");
      zoomBtn.innerHTML = ZOOM_ICON_SVG;
      zoomBtn.onclick = (e) => {
        e.stopPropagation();
        const vIdx = getVariantIndex(entry.ownerKey, images.length);
        openLightbox(
          images.map((item) => ({
            dataUrl: item.dataUrl,
            label: item.label,
            ownerName: entry.name,
          })),
          vIdx
        );
      };
      stage.appendChild(zoomBtn);

      // Caption bar
      const caption = document.createElement("div");
      caption.className = "gallery-slide-caption";

      const titleWrap = document.createElement("div");
      titleWrap.className = "gallery-slide-title";

      const ownerSpan = document.createElement("span");
      ownerSpan.className = "gallery-slide-owner";
      ownerSpan.textContent = entry.name;

      const variantSpan = document.createElement("span");
      variantSpan.className = "gallery-slide-variant";
      variantSpan.textContent = currentImg.label ? ` · ${currentImg.label}` : "";

      titleWrap.append(ownerSpan, variantSpan);

      const tagSpan = document.createElement("span");
      tagSpan.className = `gallery-slide-tag ${entry.group === "active" ? "is-scene" : ""}`;
      tagSpan.textContent = entry.tag;

      caption.append(titleWrap, tagSpan);

      // Tap image once -> cycle to next variant of this lore piece
      stage.onclick = () => {
        if (images.length <= 1) return;
        const nextIdx = (getVariantIndex(entry.ownerKey, images.length) + 1) % images.length;
        galleryState.variantIndexMap.set(entry.ownerKey, nextIdx);
        const nextImg = images[nextIdx];

        img.src = nextImg.dataUrl;
        img.alt = nextImg.label ? `${entry.name} — ${nextImg.label}` : entry.name;
        rightBadgeEl.textContent = `${nextIdx + 1} / ${images.length}`;
        variantSpan.textContent = nextImg.label ? ` · ${nextImg.label}` : "";
      };

      el.append(stage, caption);
    } else {
      // Placeholder card for entries with 0 images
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
        <div class="gallery-placeholder-name">${escapeHtml(entry.name)}</div>
        <div class="gallery-placeholder-sub">${escapeHtml(entry.sub)} · No reference images uploaded yet.</div>
      `;

      const uploadBtn = document.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "btn btn-primary btn-sm";
      uploadBtn.textContent = "+ Upload Images";
      uploadBtn.onclick = () => triggerUploadForOwner(entry.ownerKey);
      ph.appendChild(uploadBtn);

      const caption = document.createElement("div");
      caption.className = "gallery-slide-caption";
      caption.innerHTML = `
        <div class="gallery-slide-title">
          <span class="gallery-slide-owner">${escapeHtml(entry.name)}</span>
          <span class="gallery-slide-variant"> · Empty</span>
        </div>
        <span class="gallery-slide-tag ${entry.group === "active" ? "is-scene" : ""}">${escapeHtml(entry.tag)}</span>
      `;

      el.append(ph, caption);
    }

    track.appendChild(el);
  });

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
    updateAccordionActiveState();
  }

  const targetLeft = slideEl.offsetLeft - (track.clientWidth - slideEl.clientWidth) / 2;
  track.scrollTo({
    left: Math.max(0, targetLeft),
    behavior: smooth ? "smooth" : "instant",
  });
  updateCarouselChrome();
}

function scrollToOwnerSlide(ownerKey, smooth = true) {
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
      updateAccordionActiveState();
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
    counter.textContent = `${getGroupLabel(galleryState.activeGroup)} · ${idx + 1} / ${total}`;
    counter.classList.toggle("hidden", total === 0);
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
  const selected = findEntryAcrossGroups(galleryState.groups, galleryState.selectedOwnerKey);
  const grid = $("gallery-grid");
  const nameEl = $("gallery-selected-name");
  const metaEl = $("gallery-selected-meta");
  const uploadBtn = $("btn-gallery-upload");

  if (!selected) {
    nameEl.textContent = "No Selection";
    metaEl.textContent = "Expand a group above and choose an entry.";
    uploadBtn.classList.add("hidden");
    grid.innerHTML = `<div class="hint">Select an entry above to manage its images.</div>`;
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

// --- LIGHTBOX ZOOM MATH (Pure helpers, testable in Node) ---
export function clampLightboxTransform({
  scale,
  tx,
  ty,
  baseW,
  baseH,
  viewW,
  viewH,
  minScale = LIGHTBOX_MIN_SCALE,
  maxScale = LIGHTBOX_MAX_SCALE,
}) {
  const s = Math.min(maxScale, Math.max(minScale, Number.isFinite(scale) ? scale : 1));
  if (s <= 1) {
    return { scale: s, tx: 0, ty: 0 };
  }
  const maxTx = Math.max(0, (Math.max(0, baseW) * s - Math.max(0, viewW)) / 2);
  const maxTy = Math.max(0, (Math.max(0, baseH) * s - Math.max(0, viewH)) / 2);
  const safeTx = Number.isFinite(tx) ? tx : 0;
  const safeTy = Number.isFinite(ty) ? ty : 0;
  return {
    scale: s,
    tx: maxTx === 0 ? 0 : Math.min(maxTx, Math.max(-maxTx, safeTx)),
    ty: maxTy === 0 ? 0 : Math.min(maxTy, Math.max(-maxTy, safeTy)),
  };
}

export function computePinchTransform({
  startScale,
  startTx,
  startTy,
  startDist,
  currentDist,
  startMidX,
  startMidY,
  currentMidX,
  currentMidY,
  centerX,
  centerY,
  baseW,
  baseH,
  viewW,
  viewH,
}) {
  if (!Number.isFinite(startDist) || startDist <= 0) {
    return clampLightboxTransform({
      scale: startScale,
      tx: startTx,
      ty: startTy,
      baseW,
      baseH,
      viewW,
      viewH,
    });
  }

  const safeStartScale = Math.max(0.01, Number.isFinite(startScale) ? startScale : 1);
  const ox0 = startMidX - centerX;
  const oy0 = startMidY - centerY;
  const ix = (ox0 - startTx) / safeStartScale;
  const iy = (oy0 - startTy) / safeStartScale;
  const rawScale = Math.min(
    LIGHTBOX_MAX_SCALE,
    Math.max(LIGHTBOX_MIN_SCALE, safeStartScale * (currentDist / startDist))
  );
  const rawTx = currentMidX - centerX - ix * rawScale;
  const rawTy = currentMidY - centerY - iy * rawScale;

  return clampLightboxTransform({
    scale: rawScale,
    tx: rawTx,
    ty: rawTy,
    baseW,
    baseH,
    viewW,
    viewH,
  });
}

export function computeToggleZoomTransform({
  currentScale,
  pointX,
  pointY,
  centerX,
  centerY,
  baseW,
  baseH,
  viewW,
  viewH,
  targetScale = LIGHTBOX_DOUBLE_TAP_SCALE,
}) {
  if (currentScale > 1.05) {
    return { scale: 1, tx: 0, ty: 0 };
  }

  const ox = pointX - centerX;
  const oy = pointY - centerY;
  const rawScale = Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, targetScale));
  const rawTx = ox * (1 - rawScale);
  const rawTy = oy * (1 - rawScale);

  return clampLightboxTransform({
    scale: rawScale,
    tx: rawTx,
    ty: rawTy,
    baseW,
    baseH,
    viewW,
    viewH,
  });
}

// --- FULLSCREEN LIGHTBOX ---
let lightboxAnimTimer = null;
let suppressBackdropClickUntil = 0;
let lastTouchEndAt = 0;

function getLightboxMetrics() {
  const lightbox = $("gallery-lightbox");
  const img = $("lightbox-img");
  if (!lightbox || !img) {
    return { baseW: 0, baseH: 0, viewW: 0, viewH: 0, centerX: 0, centerY: 0 };
  }
  const { tx, ty } = galleryState.lightboxZoom;
  const rect = img.getBoundingClientRect();
  return {
    baseW: img.offsetWidth || rect.width / Math.max(1, galleryState.lightboxZoom.scale),
    baseH: img.offsetHeight || rect.height / Math.max(1, galleryState.lightboxZoom.scale),
    viewW: lightbox.clientWidth,
    viewH: lightbox.clientHeight,
    centerX: rect.left + rect.width / 2 - tx,
    centerY: rect.top + rect.height / 2 - ty,
  };
}

function applyLightboxTransform({ animate = false } = {}) {
  const img = $("lightbox-img");
  if (!img) return;
  const { scale, tx, ty } = galleryState.lightboxZoom;

  clearTimeout(lightboxAnimTimer);
  if (animate) {
    img.classList.add("is-animating");
    lightboxAnimTimer = setTimeout(() => {
      img.classList.remove("is-animating");
    }, 220);
  } else {
    img.classList.remove("is-animating");
  }

  img.style.transform =
    scale > 1.001 ? `translate3d(${tx}px, ${ty}px, 0) scale(${scale})` : "";
  img.classList.toggle("is-zoomed", scale > 1.01);
}

function resetLightboxZoom({ animate = false } = {}) {
  galleryState.lightboxZoom = { scale: 1, tx: 0, ty: 0 };
  const img = $("lightbox-img");
  if (img) img.classList.remove("is-dragging");
  applyLightboxTransform({ animate });
}

function getTouchDistance(t1, t2) {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
}

function getTouchMidpoint(t1, t2) {
  return {
    x: (t1.clientX + t2.clientX) / 2,
    y: (t1.clientY + t2.clientY) / 2,
  };
}

function bindLightboxGestures() {
  const lightbox = $("gallery-lightbox");
  const img = $("lightbox-img");
  const stage = lightbox?.querySelector(".lightbox-stage");
  if (!lightbox || !img || !stage) return;

  let mode = null; // "pinch" | "pan" | null
  let pinchState = null;
  let panState = null;
  let tapState = null;
  let lastTap = null;
  let gestureDidPinch = false;
  let gestureDidDrag = false;
  let mouseDrag = null;

  img.addEventListener("transitionend", (e) => {
    if (e.propertyName === "transform") {
      clearTimeout(lightboxAnimTimer);
      img.classList.remove("is-animating");
    }
  });

  const beginPinch = (touches) => {
    const t1 = touches[0];
    const t2 = touches[1];
    const mid = getTouchMidpoint(t1, t2);
    const metrics = getLightboxMetrics();
    mode = "pinch";
    gestureDidPinch = true;
    tapState = null;
    img.classList.remove("is-animating");
    pinchState = {
      startScale: galleryState.lightboxZoom.scale,
      startTx: galleryState.lightboxZoom.tx,
      startTy: galleryState.lightboxZoom.ty,
      startDist: getTouchDistance(t1, t2),
      startMidX: mid.x,
      startMidY: mid.y,
      metrics,
    };
  };

  const beginPan = (touch) => {
    mode = "pan";
    img.classList.remove("is-animating");
    panState = {
      startX: touch.clientX,
      startY: touch.clientY,
      startTx: galleryState.lightboxZoom.tx,
      startTy: galleryState.lightboxZoom.ty,
      metrics: getLightboxMetrics(),
    };
  };

  lightbox.addEventListener(
    "touchstart",
    (e) => {
      if (lightbox.classList.contains("hidden")) return;
      if (e.target instanceof Element && e.target.closest("button")) return;

      if (e.touches.length === 2) {
        e.preventDefault();
        beginPinch(e.touches);
      } else if (e.touches.length === 1) {
        const touch = e.touches[0];
        gestureDidPinch = false;
        gestureDidDrag = false;
        tapState = {
          startX: touch.clientX,
          startY: touch.clientY,
          targetIsImg: e.target === img,
          moved: false,
        };
        if (galleryState.lightboxZoom.scale > 1.01) {
          beginPan(touch);
        } else {
          mode = null;
          panState = null;
        }
      }
    },
    { passive: false }
  );

  lightbox.addEventListener(
    "touchmove",
    (e) => {
      if (lightbox.classList.contains("hidden")) return;

      if (e.touches.length === 2) {
        e.preventDefault();
        if (mode !== "pinch" || !pinchState) {
          beginPinch(e.touches);
        }
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const mid = getTouchMidpoint(t1, t2);
        const dist = getTouchDistance(t1, t2);
        galleryState.lightboxZoom = computePinchTransform({
          startScale: pinchState.startScale,
          startTx: pinchState.startTx,
          startTy: pinchState.startTy,
          startDist: pinchState.startDist,
          currentDist: dist,
          startMidX: pinchState.startMidX,
          startMidY: pinchState.startMidY,
          currentMidX: mid.x,
          currentMidY: mid.y,
          ...pinchState.metrics,
        });
        applyLightboxTransform();
        return;
      }

      if (e.touches.length === 1) {
        const touch = e.touches[0];
        if (tapState && Math.hypot(touch.clientX - tapState.startX, touch.clientY - tapState.startY) >= 10) {
          tapState.moved = true;
        }

        if (mode === "pan" && panState) {
          e.preventDefault();
          const dx = touch.clientX - panState.startX;
          const dy = touch.clientY - panState.startY;
          if (Math.hypot(dx, dy) > 6) {
            gestureDidDrag = true;
          }
          galleryState.lightboxZoom = clampLightboxTransform({
            scale: galleryState.lightboxZoom.scale,
            tx: panState.startTx + dx,
            ty: panState.startTy + dy,
            ...panState.metrics,
          });
          applyLightboxTransform();
        }
      }
    },
    { passive: false }
  );

  const handleTouchEnd = (e) => {
    if (lightbox.classList.contains("hidden")) return;
    lastTouchEndAt = Date.now();

    // Smooth 2-to-1 finger handoff while zoomed
    if (e.touches.length === 1) {
      pinchState = null;
      if (galleryState.lightboxZoom.scale > 1.01) {
        beginPan(e.touches[0]);
      } else {
        mode = null;
        panState = null;
      }
      return;
    }

    if (e.touches.length === 0) {
      const wasPinch = gestureDidPinch;
      const wasDrag = gestureDidDrag;
      const finishedTap = tapState;
      mode = null;
      pinchState = null;
      panState = null;
      tapState = null;
      gestureDidPinch = false;
      gestureDidDrag = false;

      if (wasPinch || wasDrag) {
        suppressBackdropClickUntil = Date.now() + 300;
      }

      if (galleryState.lightboxZoom.scale <= 1.02) {
        resetLightboxZoom({ animate: true });
      }

      // Double-tap to zoom / reset on image
      if (!wasPinch && !wasDrag && finishedTap?.targetIsImg && !finishedTap.moved && e.changedTouches.length === 1) {
        const touch = e.changedTouches[0];
        const now = Date.now();
        if (
          lastTap &&
          now - lastTap.time <= 300 &&
          Math.hypot(touch.clientX - lastTap.x, touch.clientY - lastTap.y) <= 32
        ) {
          e.preventDefault();
          lastTap = null;
          suppressBackdropClickUntil = now + 300;
          const metrics = getLightboxMetrics();
          galleryState.lightboxZoom = computeToggleZoomTransform({
            currentScale: galleryState.lightboxZoom.scale,
            pointX: touch.clientX,
            pointY: touch.clientY,
            ...metrics,
          });
          applyLightboxTransform({ animate: true });
        } else {
          lastTap = { time: now, x: touch.clientX, y: touch.clientY };
        }
      }
    }
  };

  lightbox.addEventListener("touchend", handleTouchEnd, { passive: false });
  lightbox.addEventListener("touchcancel", handleTouchEnd, { passive: false });

  // Backdrop click close (only when unzoomed and not immediately after a drag/pinch)
  lightbox.addEventListener("click", (e) => {
    if (Date.now() < suppressBackdropClickUntil) return;
    if (galleryState.lightboxZoom.scale > 1.01) return;
    if (e.target === lightbox || e.target === stage) {
      closeLightbox();
    }
  });

  // Desktop double-click zoom toggle
  img.addEventListener("dblclick", (e) => {
    if (lightbox.classList.contains("hidden")) return;
    if (Date.now() - lastTouchEndAt < 500) return;
    e.preventDefault();
    const metrics = getLightboxMetrics();
    galleryState.lightboxZoom = computeToggleZoomTransform({
      currentScale: galleryState.lightboxZoom.scale,
      pointX: e.clientX,
      pointY: e.clientY,
      ...metrics,
    });
    applyLightboxTransform({ animate: true });
  });

  // Desktop wheel zoom anchored at cursor
  lightbox.addEventListener(
    "wheel",
    (e) => {
      if (lightbox.classList.contains("hidden")) return;
      if (e.target instanceof Element && e.target.closest("button")) return;
      e.preventDefault();
      const metrics = getLightboxMetrics();
      const factor = Math.exp(-e.deltaY * 0.002);
      const next = computePinchTransform({
        startScale: galleryState.lightboxZoom.scale,
        startTx: galleryState.lightboxZoom.tx,
        startTy: galleryState.lightboxZoom.ty,
        startDist: 1,
        currentDist: factor,
        startMidX: e.clientX,
        startMidY: e.clientY,
        currentMidX: e.clientX,
        currentMidY: e.clientY,
        ...metrics,
      });
      if (next.scale <= 1.01) {
        resetLightboxZoom();
      } else {
        galleryState.lightboxZoom = next;
        applyLightboxTransform();
      }
    },
    { passive: false }
  );

  // Desktop mouse drag-to-pan when zoomed
  img.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || lightbox.classList.contains("hidden")) return;
    if (galleryState.lightboxZoom.scale <= 1.01) return;
    e.preventDefault();
    img.classList.remove("is-animating");
    img.classList.add("is-dragging");
    mouseDrag = {
      startX: e.clientX,
      startY: e.clientY,
      startTx: galleryState.lightboxZoom.tx,
      startTy: galleryState.lightboxZoom.ty,
      moved: false,
      metrics: getLightboxMetrics(),
    };
  });

  window.addEventListener("mousemove", (e) => {
    if (!mouseDrag) return;
    const dx = e.clientX - mouseDrag.startX;
    const dy = e.clientY - mouseDrag.startY;
    if (Math.hypot(dx, dy) > 4) mouseDrag.moved = true;
    galleryState.lightboxZoom = clampLightboxTransform({
      scale: galleryState.lightboxZoom.scale,
      tx: mouseDrag.startTx + dx,
      ty: mouseDrag.startTy + dy,
      ...mouseDrag.metrics,
    });
    applyLightboxTransform();
  });

  window.addEventListener("mouseup", () => {
    if (!mouseDrag) return;
    if (mouseDrag.moved) {
      suppressBackdropClickUntil = Date.now() + 200;
    }
    mouseDrag = null;
    img.classList.remove("is-dragging");
  });

  // Re-clamp pan bounds on orientation change / resize
  window.addEventListener("resize", () => {
    if (lightbox.classList.contains("hidden")) return;
    if (galleryState.lightboxZoom.scale <= 1.01) return;
    galleryState.lightboxZoom = clampLightboxTransform({
      ...galleryState.lightboxZoom,
      ...getLightboxMetrics(),
    });
    applyLightboxTransform();
  });
}

function openLightbox(items, index) {
  galleryState.lightboxItems = items;
  galleryState.lightboxIndex = index;
  resetLightboxZoom();
  renderLightbox();
  $("gallery-lightbox").classList.remove("hidden");
}

function closeLightbox() {
  resetLightboxZoom();
  $("gallery-lightbox").classList.add("hidden");
}

function renderLightbox() {
  const items = galleryState.lightboxItems;
  if (!items.length) return;
  resetLightboxZoom();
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
  bindLightboxGestures();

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