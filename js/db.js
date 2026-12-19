const DB_NAME = "MonolithRP_DB";
const DB_VERSION = 3;

const DEFAULT_SETTINGS = {
  id: "global",
  apiKey: "",
  chatModel: "deepseek/deepseek-chat-v3-0324",
  summaryModel: "deepseek/deepseek-chat-v3-0324",
  activePersonaId: null,
  allowFallbacks: true,
  ttsProvider: "openrouter",
  fishApiKey: "",
  fishModel: "drama-3",
  fishProxyUrl: "",
  ttsDirectorModel: "",
  ttsUseDirector: true,
  lastSyncAction: "",
  lastSyncAt: 0,
  vnAutoVoice: true,
  vnTextSpeed: "normal",
  freesoundApiKey: "",
  vnSfxEnabled: true,
  vnSfxVolume: 0.6,
  wildCardModel: "",
};

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("bots")) {
        db.createObjectStore("bots", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("chats")) {
        const store = db.createObjectStore("chats", { keyPath: "id" });
        store.createIndex("botId", "botId", { unique: false });
      }
      if (!db.objectStoreNames.contains("personas")) {
        db.createObjectStore("personas", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("gallery")) {
        db.createObjectStore("gallery", { keyPath: "ownerKey" });
      }
      if (!db.objectStoreNames.contains("vnAssets")) {
        db.createObjectStore("vnAssets", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(storeName, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    const request = fn(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function uid(prefix = "id") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// --- SETTINGS ---
export async function getSettings() {
  const saved = await tx("settings", "readonly", (s) => s.get("global"));
  return { ...DEFAULT_SETTINGS, ...(saved || {}) };
}

export async function saveSettings(settings) {
  const payload = { ...DEFAULT_SETTINGS, ...settings, id: "global" };
  await tx("settings", "readwrite", (s) => s.put(payload));
  return payload;
}

// --- BOTS ---
export async function getAllBots() {
  const bots = await tx("bots", "readonly", (s) => s.getAll());
  return bots.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function saveBot(bot) {
  const now = Date.now();
  const record = {
    lore: [],
    loreScanDepth: 6,
    modelSlug: "",
    personality: "",
    scenario: "",
    mesExample: "",
    customInstruction: "",
    avatar: "",
    voiceId: "",
    createdAt: now,
    ...bot,
    updatedAt: now,
  };
  await tx("bots", "readwrite", (s) => s.put(record));
  return record;
}

export async function deleteBotAndChats(botId) {
  const bot = await tx("bots", "readonly", (s) => s.get(botId));
  await tx("bots", "readwrite", (s) => s.delete(botId));
  await deleteGallery(`bot:${botId}`);
  await deleteVnAsset(`char:bot:${botId}`);
  await deleteVnAsset(`bgs:${botId}`);
  if (Array.isArray(bot?.lore)) {
    for (const piece of bot.lore) {
      if (piece?.id) {
        await deleteGallery(`lore:${piece.id}`);
        await deleteVnAsset(`char:lore:${piece.id}`);
      }
    }
  }
  const chats = await getChatsByBot(botId);
  for (const chat of chats) {
    await deleteChat(chat.id);
  }
}
// --- CHATS ---
export async function getChatsByBot(botId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("chats", "readonly");
    const index = transaction.objectStore("chats").index("botId");
    const req = index.getAll(botId);
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getAllChats() {
  return tx("chats", "readonly", (s) => s.getAll());
}

export async function saveChat(chat) {
  const now = Date.now();
  const record = {
    parentChatId: null,
    summaryBlocks: [], // Reserved for Phase 4
    archivedCount: 0,  // Reserved for Phase 4
    wildCards: [],
    wildCardTurnCounter: 0,
    settings: {
      length: "medium",
      difficulty: 2,
      userInstruction: "",
      modelSlug: "",
      pinnedLoreIds: [],
      disabledLoreIds: [],
      fallbackMode: "inherit",
      vnBackgroundId: "",
      wildCardEnabled: true,
      wildCardInterval: 3,
    },
    createdAt: now,
    ...chat,
    updatedAt: now,
  };
  await tx("chats", "readwrite", (s) => s.put(record));
  return record;
}

export async function deleteChat(chatId) {
  await tx("chats", "readwrite", (s) => s.delete(chatId));
}

// --- PERSONAS ---
export async function getAllPersonas() {
  const list = await tx("personas", "readonly", (s) => s.getAll());
  return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function savePersona(persona) {
  const record = {
    createdAt: Date.now(),
    ...persona,
  };
  await tx("personas", "readwrite", (s) => s.put(record));
  return record;
}

export async function deletePersona(personaId) {
  await tx("personas", "readwrite", (s) => s.delete(personaId));
  await deleteGallery(`persona:${personaId}`);
}

// --- JSON EXPORT / IMPORT ---
export async function exportDatabase(includeApiKey = false) {
  const settings = await getSettings();
  const exportedSettings = { ...settings };
  if (!includeApiKey) {
    exportedSettings.apiKey = "";
    exportedSettings.fishApiKey = "";
    exportedSettings.freesoundApiKey = "";
  }
  exportedSettings.gistToken = ""; // Never export or push GitHub PAT
  exportedSettings.lastSyncAction = ""; // Keep last sync reminder local per device
  exportedSettings.lastSyncAt = 0;

  return {
    app: "MonolithRP",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: exportedSettings,
    bots: await getAllBots(),
    chats: await getAllChats(),
    personas: await getAllPersonas(),
  };
}

export async function importDatabase(jsonData) {
  if (!jsonData || jsonData.app !== "MonolithRP") {
    throw new Error("Invalid MonolithRP backup file.");
  }

  const currentSettings = await getSettings();
  const mergedSettings = {
    ...currentSettings,
    ...(jsonData.settings || {}),
    apiKey: jsonData.settings?.apiKey || currentSettings.apiKey,
    fishApiKey: jsonData.settings?.fishApiKey || currentSettings.fishApiKey || "",
    fishProxyUrl: jsonData.settings?.fishProxyUrl || currentSettings.fishProxyUrl || "",
    freesoundApiKey: jsonData.settings?.freesoundApiKey || currentSettings.freesoundApiKey || "",
    freesoundApiKey: jsonData.settings?.freesoundApiKey || currentSettings.freesoundApiKey || "",
    gistToken: currentSettings.gistToken || "",
    gistId: jsonData.settings?.gistId || currentSettings.gistId || "",
    lastSyncAction: currentSettings.lastSyncAction || "",
    lastSyncAt: currentSettings.lastSyncAt || 0,
  };
  await saveSettings(mergedSettings);

  for (const bot of jsonData.bots || []) {
    await tx("bots", "readwrite", (s) => s.put(bot));
  }
  for (const chat of jsonData.chats || []) {
    await tx("chats", "readwrite", (s) => s.put(chat));
  }
  for (const persona of jsonData.personas || []) {
    await tx("personas", "readwrite", (s) => s.put(persona));
  }
}

// --- OPTIONAL GITHUB GIST CLOUD SYNC ---
export async function pushToGist(githubToken, existingGistId = "") {
  if (!githubToken?.trim()) {
    throw new Error("Enter a GitHub Personal Access Token (with 'gist' scope).");
  }

  const payload = await exportDatabase(false);
  const body = {
    description: "Monolith RP Cloud Backup",
    public: false,
    files: {
      "monolith-rp-backup.json": {
        content: JSON.stringify(payload),
      },
    },
  };

  const isUpdate = Boolean(existingGistId?.trim());
  const url = isUpdate
    ? `https://api.github.com/gists/${existingGistId.trim()}`
    : "https://api.github.com/gists";

  const res = await fetch(url, {
    method: isUpdate ? "PATCH" : "POST",
    headers: {
      "Authorization": `Bearer ${githubToken.trim()}`,
      "Accept": "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`GitHub Gist Push Failed (HTTP ${res.status})`);
  }

  const data = await res.json();
  return data.id;
}

export async function pullFromGist(githubToken, gistId) {
  if (!githubToken?.trim() || !gistId?.trim()) {
    throw new Error("Both GitHub Token and Gist ID are required to pull.");
  }

  const res = await fetch(`https://api.github.com/gists/${gistId.trim()}`, {
    headers: {
      "Authorization": `Bearer ${githubToken.trim()}`,
      "Accept": "application/vnd.github+json",
    },
  });

  if (!res.ok) {
    throw new Error(`GitHub Gist Pull Failed (HTTP ${res.status})`);
  }

  const data = await res.json();
  const fileObj = data.files?.["monolith-rp-backup.json"];
  if (!fileObj) {
    throw new Error("monolith-rp-backup.json not found inside that Gist.");
  }

  let fileContent = fileObj.content || "";
  if (fileObj.truncated || !fileContent) {
    if (!fileObj.raw_url) {
      throw new Error("Backup file was truncated by GitHub and has no raw_url.");
    }
    // Plain GET without Authorization header so gist.githubusercontent.com CORS succeeds
    const rawRes = await fetch(fileObj.raw_url);
    if (!rawRes.ok) {
      throw new Error(`GitHub Gist Raw Download Failed (HTTP ${rawRes.status})`);
    }
    fileContent = await rawRes.text();
  }

  await importDatabase(JSON.parse(fileContent));
}

// --- REFERENCE IMAGE GALLERY (LOCAL ONLY — EXCLUDED FROM GIST) ---
export async function getGallery(ownerKey) {
  const rec = await tx("gallery", "readonly", (s) => s.get(ownerKey));
  return rec || { ownerKey, images: [] };
}

export async function getAllGalleries() {
  return tx("gallery", "readonly", (s) => s.getAll());
}

export async function saveGallery(ownerKey, images) {
  if (!Array.isArray(images) || images.length === 0) {
    await deleteGallery(ownerKey);
    return { ownerKey, images: [] };
  }
  const record = {
    ownerKey,
    images,
    updatedAt: Date.now(),
  };
  await tx("gallery", "readwrite", (s) => s.put(record));
  return record;
}

export async function deleteGallery(ownerKey) {
  await tx("gallery", "readwrite", (s) => s.delete(ownerKey));
}

// --- P5R VN ASSETS (LOCAL ONLY — EXCLUDED FROM GIST) ---
export async function getVnAsset(key) {
  const rec = await tx("vnAssets", "readonly", (s) => s.get(key));
  return rec || null;
}

export async function getAllVnAssets() {
  return tx("vnAssets", "readonly", (s) => s.getAll());
}

export async function saveVnAsset(record) {
  const payload = { ...record, updatedAt: Date.now() };
  await tx("vnAssets", "readwrite", (s) => s.put(payload));
  return payload;
}

export async function deleteVnAsset(key) {
  await tx("vnAssets", "readwrite", (s) => s.delete(key));
}

export async function exportGalleryPack() {
  return {
    app: "MonolithRP_Gallery",
    version: 2,
    exportedAt: new Date().toISOString(),
    entries: await getAllGalleries(),
    vnAssets: await getAllVnAssets(),
  };
}

export async function importGalleryPack(jsonData) {
  if (!jsonData || jsonData.app !== "MonolithRP_Gallery" || !Array.isArray(jsonData.entries)) {
    throw new Error("Invalid MonolithRP Image Pack file.");
  }
  let count = 0;
  for (const entry of jsonData.entries) {
    if (entry?.ownerKey && Array.isArray(entry.images)) {
      await tx("gallery", "readwrite", (s) => s.put(entry));
      count += entry.images.length;
    }
  }
  if (Array.isArray(jsonData.vnAssets)) {
    for (const asset of jsonData.vnAssets) {
      if (asset?.key) {
        await tx("vnAssets", "readwrite", (s) => s.put(asset));
        if (Array.isArray(asset.items)) count += asset.items.length;
        else {
          if (asset.face1) count++;
          if (asset.face2) count++;
          if (asset.fullBody) count++;
        }
      }
    }
  }
  return count;
}