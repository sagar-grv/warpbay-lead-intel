/**
 * Lightweight zero-dependency IndexedDB storage for Warpbay batches.
 * Replaces localStorage (~5 MB cap) so users can persist 10,000+ analyzed rows
 * and reuse a cross-batch domain cache for $0 locally in the browser.
 */

import { AnalyzedRow, BatchJob } from "./types";
import { getDeduplicationKey } from "./url-utils";

const DB_NAME = "warpbay_organizer_intel_db";
const DB_VERSION = 1;
const STORE_BATCHES = "batches";
const FALLBACK_KEY = "warpbay_batches_v1";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined" || !("indexedDB" in window)) {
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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

export async function loadAllBatches(): Promise<BatchJob[]> {
  try {
    const db = await openDb();
    const rows = await new Promise<BatchJob[]>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readonly");
      const store = tx.objectStore(STORE_BATCHES);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as BatchJob[]) || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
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

export async function saveBatch(batch: BatchJob): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readwrite");
      tx.objectStore(STORE_BATCHES).put(batch);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore quota/sandbox errors
  }
}

export async function saveAllBatches(batches: BatchJob[]): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readwrite");
      const store = tx.objectStore(STORE_BATCHES);
      for (const b of batches) store.put(b);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    try {
      localStorage.setItem(FALLBACK_KEY, JSON.stringify(batches.slice(0, 10)));
    } catch {
      // ignore
    }
  }
}

export async function deleteBatchById(id: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCHES, "readwrite");
      tx.objectStore(STORE_BATCHES).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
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
    db.close();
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
  // Walk oldest -> newest so newer runs overwrite older entries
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
