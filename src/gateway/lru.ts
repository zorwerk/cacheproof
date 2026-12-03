/**
 * Cacheproof Gateway — In-Memory LRU Cache
 *
 * Implements high-throughput, sub-millisecond in-memory cache with TTL expiration.
 * Backed by Javascript Map which maintains insertion order for O(1) eviction.
 */

import { ProviderUsage } from "./usage";

export interface CacheEntry {
  contentType: string;
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer[]; // Chunked SSE or raw body buffers
  tokens?: { prompt: number; completion: number };
  usage?: ProviderUsage;
  upstreamMs?: number;
  createdAt: number;
  ttlMs: number;
}

export class MemoryLruCache {
  private capacity: number;
  private cache = new Map<string, CacheEntry>();

  constructor(capacity = 5000) {
    this.capacity = capacity;
  }

  get(key: string): CacheEntry | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;

    // Check TTL expiration
    if (Date.now() - entry.createdAt > entry.ttlMs) {
      this.cache.delete(key);
      return undefined;
    }

    // Refresh LRU position by deleting and re-inserting at the end
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  set(key: string, entry: CacheEntry): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.capacity) {
      // Evict oldest item (first key in insertion order)
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, entry);
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: string): boolean {
    return this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}
