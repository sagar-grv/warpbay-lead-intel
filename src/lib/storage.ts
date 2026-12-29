/**
 * Zero-dependency IndexedDB storage for WarpBay batches.
 * Reuses a single DB handle across writes so large batches persist smoothly.
 */

import type { AnalyzedRow, BatchJob } from "./types";
import { getDeduplicationKey } from "./url-utils";

const DB_NAME = "warpbay_organizer_intel_db";
const DB_VERSION = 1;
const STORE_BATCHES = "batches";
const FALLBACK_KEY = "warpbay_batches_v1";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof window === "undefined" || !("indexedDB" in window)) {
      dbPromise = null;
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_BATCHES)) {
        db.createObjectStore(STORE_BATCHES, { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error("IndexedDB open failed"));
    };
  });
  return dbPromise;
}

export async function loadAllBatches(): Promise<BatchJob[]> {
  try {
    const db = await openDb();
    const rows = await new Promise<BatchJob[]>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readonly");
      const req = tx.objectStore(STORE_BATCHES).getAll();
      req.onsuccess = () => resolve((req.result as BatchJob[]) || []);
      req.onerror = () => reject(req.error);
    });
    if (rows.length > 0) {
      return rows.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    }
  } catch {
    // fallback below
  }

  // Migrate any existing localStorage batches once
  try {
    const saved = localStorage.getItem(FALLBACK_KEY);
    if (saved) {
      const parsed = JSON.parse(saved) as BatchJob[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        await saveAllBatches(parsed);
        return parsed;
      }
    }
  } catch {
    // ignore
  }
  return [];
}

export async function saveBatch(batch: BatchJob): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readwrite");
      tx.objectStore(STORE_BATCHES).put(batch);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function saveAllBatches(batches: BatchJob[]): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readwrite");
      const store = tx.objectStore(STORE_BATCHES);
      for (const b of batches) store.put(b);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    try {
      localStorage.setItem(FALLBACK_KEY, JSON.stringify(batches.slice(0, 10)));
      return true;
    } catch {
      return false;
    }
  }
}

export async function deleteBatchById(id: string): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readwrite");
      tx.objectStore(STORE_BATCHES).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function clearAllBatches(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readwrite");
      tx.objectStore(STORE_BATCHES).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
  try {
    localStorage.removeItem(FALLBACK_KEY);
  } catch {
    // ignore
  }
}

/**
 * Builds a cross-batch lookup map from normalized URL key -> most recent valid AnalyzedRow.
 * Only caches healthy/classified results (never caches transient errors/timeouts/403s).
 */
export function buildDomainCache(batches: BatchJob[]): Map<string, AnalyzedRow> {
  const cache = new Map<string, AnalyzedRow>();
  const ordered = [...batches].sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
  for (const batch of ordered) {
    for (const row of batch.results) {
      if (row.status === "blocked" || row.status === "error" || row.siteState === "timeout") {
        continue;
      }
      const key = getDeduplicationKey(row.website);
      cache.set(key, row);
    }
  }
  return cache;
}
