/**
 * Ingest: read a captured request payload, prove it is a request, and find the
 * cache boundary.
 *
 * Two cache modes are modelled, because the providers differ:
 *   explicit  (Anthropic) — `cache_control` breakpoints. The cached prefix runs
 *             from the start of the wire order through the LAST breakpoint.
 *   implicit  (OpenAI, DeepSeek) — the cache takes the longest previously-computed
 *             prefix; there is no breakpoint to read, so the shared prefix is the
 *             only thing that can be measured.
 *
 * Wire order matters for what is cached, and canonical order does not preserve it
 * (canonical keys are alphabetical), so the cached region is tracked as a set of
 * JSON paths, never as "everything before byte N".
 */

import { Canonical, Json, stableStringify } from "./canonical";

export type Provider = "anthropic" | "openai" | "deepseek";
export const PROVIDERS: Provider[] = ["anthropic", "openai", "deepseek"];

/**
 * The cache lifetime a capture declares on a breakpoint. Anthropic bills a write
 * by duration — a 5-minute write at one rate and a 1-hour write at another — so a
 * pricer that does not read this cannot price a write at all, only at a guess.
 */
export type CacheTtl = "5m" | "1h";
export const CACHE_TTLS: CacheTtl[] = ["5m", "1h"];

/**
 * The prompt region: the only part of a captured line a provider hashes into its
 * cache key. Real logs carry response-side siblings beside the request (`usage`,
 * `id`, `created`) and generation parameters (`max_tokens`); none of them are
 * prompt bytes. One region feeds the byte counts, the divergence offset and the
 * price totals, so a verdict cannot disagree with the offset it prints.
 */
export const PROMPT_KEYS = ["model", "tools", "system", "messages"] as const;
export type PromptRegion = { [key: string]: Json };

export function promptRegion(raw: Json): PromptRegion {
  const record = raw as { [key: string]: Json };
  const region: PromptRegion = {};
  for (const key of PROMPT_KEYS) {
    const value = record[key];
    if (value !== undefined) region[key] = value;
  }
  return region;
}

export interface CacheReadUsage {
  /** Tokens the provider reported as read from its cache on this call. */
  cache_read: number;
  /** Exact JSON path the number came from, e.g. `usage.cache_read_input_tokens`. */
  path: string;
}

export interface CompletionUsage {
  /** Tokens the provider reported as generated (output) on this call. */
  tokens: number;
  /** Exact JSON path the number came from, e.g. `usage.completion_tokens`. */
  path: string;
}

function readCount(value: Json | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The provider's own cache-read count, when the captured line carries `usage`.
 * Response-side evidence only: it is read, never hashed into the prompt region.
 * The three shapes here are the ones `cacheproof usage` already understands.
 */
export function providerCacheRead(raw: Json): CacheReadUsage | null {
  if (!isRecord(raw) || !isRecord(raw.usage)) return null;
  const usage = raw.usage;
  const anthropic = readCount(usage.cache_read_input_tokens);
  if (anthropic !== null) return { cache_read: anthropic, path: "usage.cache_read_input_tokens" };
  if (isRecord(usage.opencode) && isRecord(usage.opencode.tokens)) {
    const opencode = readCount(usage.opencode.tokens.cache_read);
    if (opencode !== null) return { cache_read: opencode, path: "usage.opencode.tokens.cache_read" };
  }
  if (isRecord(usage.prompt_tokens_details)) {
    const openai = readCount(usage.prompt_tokens_details.cached_tokens);
    if (openai !== null) {
      return { cache_read: openai, path: "usage.prompt_tokens_details.cached_tokens" };
    }
  }
  return null;
}

/**
 * The provider's own completion count, when the captured line carries `usage`.
 * Response-side evidence only: read, never hashed into the prompt region. Same
 * three shapes `providerCacheRead` reads, so a capture that yields one yields the
 * other. A missing count is null — never zero, and never estimated from bytes.
 */
export function providerCompletion(raw: Json): CompletionUsage | null {
  if (!isRecord(raw) || !isRecord(raw.usage)) return null;
  const usage = raw.usage;
  const chat = readCount(usage.completion_tokens);
  if (chat !== null) return { tokens: chat, path: "usage.completion_tokens" };
  if (isRecord(usage.opencode) && isRecord(usage.opencode.tokens)) {
    const opencode = readCount(usage.opencode.tokens.output);
    if (opencode !== null) return { tokens: opencode, path: "usage.opencode.tokens.output" };
  }
  const messages = readCount(usage.output_tokens);
  if (messages !== null) return { tokens: messages, path: "usage.output_tokens" };
  return null;
}

export interface Ingested {
  raw: Json;
  /** `model` + `tools` + `system` + `messages` — the whole cached region, and nothing else. */
  prompt: PromptRegion;
  /** Provider-reported cache-read tokens, when the line carries `usage`; never hashed. */
  usage: CacheReadUsage | null;
  /** Provider-reported completion tokens, when the line carries them; never hashed. */
  completion: CompletionUsage | null;
  /**
   * Response-side epoch seconds, when the captured line carries `created`.
   *
   * A vendor that publishes time-of-day rates bills by this stamp, so it decides
   * which column of the rate row a figure comes from (`selectRateBasis`). It is
   * read, never hashed: it lives outside the prompt region. `null` means the line
   * carried none — a request body usually does not — and the caller prices peak.
   */
  created: number | null;
  canonical: Canonical;
  /** Dotted paths of the blocks that make up the cached prefix, in wire order. */
  cachedPaths: string[];
  /** Canonical bytes of the cached prefix, serialised block by block in wire order. */
  cachedBytes: number;
  /** Each cached block's canonical text, in wire order — lets two requests be compared block by block. */
  cachedBlockTexts: string[];
  /** TTL the capture declares on its breakpoints; absent when none is declared (5m default). */
  cacheTtl?: CacheTtl;
  /** Block whose `cache_control.ttl` supplied `cacheTtl`, e.g. `system[0]`. */
  cacheTtlPath?: string;
  /** Path of the block carrying the breakpoint, when the provider is explicit. */
  breakpointPath?: string;
}

export class IngestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestError";
  }
}

function isRecord(value: Json | undefined): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A payload is a request when it has a message list and at least one of
 * model / system / tools. Anything else is reported as incomparable (exit 2)
 * rather than guessed at. Returns the PROMPT REGION: response-side siblings are
 * stripped here, before anything is hashed, so they cannot invent a divergence.
 */
export function assertRequestShape(raw: Json, label: string): PromptRegion {
  if (!isRecord(raw)) {
    throw new IngestError(`${label}: not a JSON object (a request body is expected)`);
  }
  if (!Array.isArray(raw.messages)) {
    throw new IngestError(`${label}: no "messages" array — cannot locate a request prefix`);
  }
  const anchors = ["model", "system", "tools"].filter((key) => raw[key] !== undefined);
  if (anchors.length === 0) {
    throw new IngestError(`${label}: no "model", "system" or "tools" — not a comparable request`);
  }
  return promptRegion(raw);
}

interface WireBlock {
  path: string;
  value: Json;
  declaresBreakpoint: boolean;
}

/** Walk the request in provider wire order: tools, then system, then message content. */
function wireBlocks(raw: { [key: string]: Json }): WireBlock[] {
  const blocks: WireBlock[] = [];
  const collect = (list: Json | undefined, pathOf: (index: number) => string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((entry, index) => {
      const path = pathOf(index);
      if (isRecord(entry)) {
        blocks.push({ path, value: entry, declaresBreakpoint: entry.cache_control !== undefined });
        // message content blocks
        if (Array.isArray(entry.content)) {
          entry.content.forEach((inner, innerIndex) => {
            if (isRecord(inner)) {
              blocks.push({
                path: `${path}.content[${innerIndex}]`,
                value: inner,
                declaresBreakpoint: inner.cache_control !== undefined,
              });
            }
          });
        }
      }
    });
  };
  collect(raw.tools, (index) => `tools[${index}]`);
  collect(raw.system, (index) => `system[${index}]`);
  collect(raw.messages, (index) => `messages[${index}]`);
  return blocks;
}

/**
 * The cache lifetime a capture declares, read off the blocks that carry a
 * `cache_control` breakpoint — the only blocks a provider writes with a duration.
 * A breakpoint that carries `cache_control` but no `ttl` IS the provider's
 * 5-minute default for the purpose of asking "do these agree?", but it never
 * spelled the lifetime out, so it is not returned as one: the caller prints an
 * assumption instead of quoting a declaration the capture did not make.
 *
 * Two answers are refused by name rather than resolved, because resolving either
 * would print a guess as a price:
 *  - a duration this pricer does not know (`"2h"`, `3600`), and
 *  - mixed durations across breakpoints — the write leg is one number at one rate,
 *    so picking a duration for it would be exactly the defect this reads for.
 */
function declaredTtl(blocks: WireBlock[], label: string): { ttl: CacheTtl; path: string } | null {
  const found = new Map<CacheTtl, string[]>();
  const note = (ttl: CacheTtl, path: string): void => {
    found.set(ttl, [...(found.get(ttl) ?? []), path]);
  };
  // A breakpoint that omits `ttl` means "the provider's default", which is 5m —
  // but it did not SAY 5m, and the report must not print a declaration the capture
  // never made. Only a block that literally carries `ttl` can be quoted back.
  let spelled: { ttl: CacheTtl; path: string } | null = null;
  for (const block of blocks) {
    if (!block.declaresBreakpoint || !isRecord(block.value)) continue;
    const control = block.value.cache_control;
    const raw = isRecord(control) ? control.ttl : undefined;
    if (raw === undefined) {
      note("5m", block.path);
      continue;
    }
    if (typeof raw !== "string" || !CACHE_TTLS.includes(raw as CacheTtl)) {
      throw new IngestError(
        `${label}: ${block.path}.cache_control.ttl is ${JSON.stringify(raw)} — this pricer knows ` +
          `${CACHE_TTLS.map((ttl) => `"${ttl}"`).join(" and ")} only, and pricing an unknown lifetime at a ` +
          `known rate would be a guess printed as a price`,
      );
    }
    if (spelled === null) spelled = { ttl: raw as CacheTtl, path: block.path };
    note(raw as CacheTtl, block.path);
  }
  if (found.size === 0) return null;
  if (found.size > 1) {
    const described = [...found.entries()]
      .map(([ttl, paths]) => `${ttl} at ${paths.join(", ")}`)
      .join(" and ");
    throw new IngestError(
      `${label}: the cached blocks declare mixed cache_control.ttl (${described}) — a cache write is ` +
        `priced as one leg at one rate, so a request with two lifetimes cannot be priced as one number`,
    );
  }
  // Every breakpoint agrees. If none of them spelled the lifetime out, the default
  // applies and no block gets quoted: null says "nothing was declared", which the
  // report prints as an assumption rather than as a reading.
  return spelled;
}

/**
 * The capture's own `created` stamp, when it carries one.
 *
 * Only a number is a timestamp: a string ("2026-12-04T12:00:00Z") would have to be
 * parsed with assumptions about a format the capture did not promise, and guessing
 * a basis from a guess is how a bill lands on the wrong column. So anything that is
 * not a non-negative epoch-seconds number is refused by name.
 */
export function payloadCreated(raw: Json, label: string): number | null {
  if (!isRecord(raw) || !Object.prototype.hasOwnProperty.call(raw, "created")) return null;
  const value = raw.created;
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new IngestError(
      `${label}: "created" is ${JSON.stringify(value)} — a timestamp must be a non-negative epoch ` +
        `seconds number, because the rate basis (peak vs off-peak) is decided from it`,
    );
  }
  return value;
}

export function ingest(raw: Json, provider: Provider, label: string): Ingested {
  const prompt = assertRequestShape(raw, label);
  const canonical = stableStringify(prompt);
  const usage = providerCacheRead(raw);
  const completion = providerCompletion(raw);
  const created = payloadCreated(raw, label);
  const record = prompt;

  if (provider === "anthropic") {
    const blocks = wireBlocks(record);
    let lastBreakpoint = -1;
    blocks.forEach((block, index) => {
      if (block.declaresBreakpoint) lastBreakpoint = index;
    });
    if (lastBreakpoint < 0) {
      throw new IngestError(
        `${label}: no cache_control breakpoint found. Anthropic caches only up to an explicit ` +
          `breakpoint, so a comparison would be a guess. Add cache_control to the last stable block, ` +
          `or run with --provider openai|deepseek for implicit-prefix pricing.`,
      );
    }
    const cachedBlocks = blocks.slice(0, lastBreakpoint + 1);
    const cachedPaths = cachedBlocks.map((block) => block.path);
    const cachedBlockTexts = cachedBlocks.map((block) => stableStringify(block.value).text);
    const cachedBytes = cachedBlockTexts.reduce((total, text) => total + Buffer.byteLength(text, "utf8"), 0);
    // Only the blocks up to the LAST breakpoint are written by this request, so
    // only those can declare the lifetime this request is billed for. A `ttl` on a
    // block past the final breakpoint prices nothing and is not read.
    const ttl = declaredTtl(cachedBlocks, label);
    return {
      raw,
      prompt,
      usage,
      completion,
      created,
      canonical,
      cachedPaths,
      cachedBytes,
      cachedBlockTexts,
      ...(ttl ? { cacheTtl: ttl.ttl, cacheTtlPath: ttl.path } : {}),
      breakpointPath: cachedBlocks[cachedBlocks.length - 1]?.path,
    };
  }

  // Implicit providers: nothing is declared, so the whole prompt region is what
  // the provider may have cached, and the shared prefix decides the hit.
  return {
    raw,
    prompt,
    usage,
    completion,
    created,
    canonical,
    cachedPaths: ["tools", "system", "messages"],
    cachedBytes: canonical.bytes.length,
    cachedBlockTexts: [canonical.text],
  };
}

/** True when `path` is a cached block, lives inside one, or CONTAINS one (e.g. `tools`). */
export function isInCachedRegion(path: string, cachedPaths: string[]): boolean {
  return cachedPaths.some((root) => {
    if (path === root) return true;
    if (path.startsWith(`${root}.`) || path.startsWith(`${root}[`)) return true;
    // A container path such as `tools` or `system` covers every cached block under it.
    if (root.startsWith(`${path}.`) || root.startsWith(`${path}[`)) return true;
    return false;
  });
}

/** Prefix of `tools[]`/`system[]`/`messages[]` that is covered by the cached region. */
export function cachedRoots(cachedPaths: string[]): string[] {
  const roots = new Set<string>();
  for (const path of cachedPaths) {
    const match = /^(tools|system|messages)\[\d+\]/.exec(path);
    roots.add(match ? match[0] : path);
  }
  return [...roots];
}
