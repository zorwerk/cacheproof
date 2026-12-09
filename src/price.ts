/**
 * Pricing. The rate table is data, not code: `--rates <file>` replaces it whole,
 * so a user whose provider changed price does not wait for a release.
 *
 * Honesty boundary: this tool ships no tokeniser, so token counts are an estimate
 * (canonical bytes / 4) and are labelled `~` everywhere. The *arithmetic* is exact
 * and unit-tested against the published example in the demand dossier §4.2
 * ($0.00261 miss / $0.00036 hit / 7.30x), which is why the tool can be trusted to
 * be right about the multiple while being approximate about the absolute count.
 */

import * as fs from "fs";
import * as path from "path";
import { CacheTtl } from "./ingest";
import { estimateTokens } from "./canonical";
import { RateBasis } from "./basis";

export interface ModelRate {
  input_per_mtok: number;
  cache_write_per_mtok: number;
  cache_read_per_mtok: number;
  output_per_mtok?: number;
  cache_write_1h_per_mtok?: number;
  /** 1h write as a multiple of input, as the vendor states it (Anthropic: 2x). */
  cache_write_1h_multiplier?: number;
  offpeak_input_per_mtok?: number;
  offpeak_cache_read_per_mtok?: number;
  offpeak_output_per_mtok?: number;
  provenance?: string;
  inferred_fields?: string[];
  note?: string;
  /** Vendor version string this row was read from, e.g. "DeepSeek-V4.1-Flash-1017". */
  model_version?: string;
  /** Other ids this row answers to. Declared in the data, never guessed. */
  aliases?: string[];
}

export interface ProviderRate {
  default_model: string;
  cache_mode: "explicit" | "implicit";
  implicit_prefix_min_tokens?: number;
  note?: string;
  models: { [model: string]: ModelRate };
}

export interface RateTable {
  as_of: string;
  display?: string;
  provenance?: string;
  units?: string;
  sources?: { [provider: string]: string };
  providers: { [provider: string]: ProviderRate };
}

export class RateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateError";
  }
}

export function defaultRatesPath(): string {
  // dist/price.js -> ../rates/rates.json ; src/price.ts -> ../rates/rates.json
  return path.resolve(__dirname, "..", "rates", "rates.json");
}

export function loadRates(file?: string): RateTable {
  const target = file ? path.resolve(file) : defaultRatesPath();
  let raw: string;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch {
    throw new RateError(`cannot read rate table at ${target}`);
  }
  let parsed: RateTable;
  try {
    parsed = JSON.parse(raw) as RateTable;
  } catch (error) {
    throw new RateError(`rate table at ${target} is not valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || !parsed.providers) {
    throw new RateError(`rate table at ${target} has no "providers" map`);
  }
  return parsed;
}

export function resolveRate(
  table: RateTable,
  provider: string,
  model?: string,
): { rate: ModelRate; provider: ProviderRate; model: string } {
  const entry = table.providers[provider];
  if (!entry) {
    throw new RateError(
      `provider "${provider}" is not in the rate table (known: ${Object.keys(table.providers).join(", ")})`,
    );
  }
  const chosen = model ?? entry.default_model;

  // A model is commonly known by a different string than the one the table is
  // keyed on: the fleet sends "deepseek-v4.1-flash", the row is "deepseek-flash",
  // and the vendor calls it "DeepSeek-V4.1-Flash-1017". Resolution is exact and
  // declared — the row lists the ids it answers to — so a typo still fails.
  const found = matchModel(entry, chosen);
  if (found.ambiguous.length > 1) {
    throw new RateError(
      `model "${chosen}" is ambiguous in the rate table for ${provider}: it matches ` +
        `${found.ambiguous.map((id) => `"${id}"`).join(" and ")} — name the row you mean`,
    );
  }
  if (!found.id) {
    const aliases = Object.entries(entry.models)
      .flatMap(([id, rate]) => (rate.aliases ?? []).map((alias) => `${alias} -> ${id}`))
      .concat(
        Object.entries(entry.models)
          .filter(([, rate]) => rate.model_version)
          .map(([id, rate]) => `${rate.model_version} -> ${id}`),
      );
    throw new RateError(
      `model "${chosen}" is not in the rate table for ${provider} ` +
        `(known: ${Object.keys(entry.models).join(", ")})` +
        (aliases.length > 0 ? ` (also answers to: ${aliases.join(", ")})` : ""),
    );
  }
  return { rate: entry.models[found.id] as ModelRate, provider: entry, model: found.id };
}

/**
 * Exact id first, then a declared alias, then the vendor's `model_version`.
 * Comparison is case-insensitive and trimmed, and nothing else: no prefixes, no
 * fuzzy distance, no partial match. `deepseek-flashh` must fail, and it will.
 */
function matchModel(entry: ProviderRate, wanted: string): { id: string | null; ambiguous: string[] } {
  const want = wanted.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(entry.models, wanted)) return { id: wanted, ambiguous: [] };

  const hits = Object.entries(entry.models)
    .filter(([id, rate]) => {
      if (id.toLowerCase() === want) return true;
      if ((rate.aliases ?? []).some((alias) => alias.toLowerCase() === want)) return true;
      if (rate.model_version && rate.model_version.toLowerCase() === want) return true;
      return false;
    })
    .map(([id]) => id);

  if (hits.length === 1) return { id: hits[0] as string, ambiguous: [] };
  return { id: null, ambiguous: hits };
}

export interface PriceInput {
  /** Tokens in the cacheable prefix. */
  prefixTokens: number;
  /** Tokens in the whole request. */
  totalTokens: number;
}

/** The TTL a capture declares, with the block it was read from. */
export interface DeclaredCacheTtl {
  ttl: CacheTtl;
  path: string;
}

/**
 * What the miss leg was actually billed at, and where that rate came from. A
 * price without this block is a price whose write assumption is inferred from
 * the provider name — which is how a 1h write was priced at the 5m rate.
 */
export interface WritePricing {
  rate_per_mtok: number;
  rate_field: "cache_write_per_mtok" | "cache_write_1h_per_mtok";
  ttl: CacheTtl;
  ttl_source: "declared" | "default";
  /** Block whose `cache_control.ttl` declared it; null when the default was assumed. */
  declared_at: string | null;
}

export interface Price {
  prefixTokens: number;
  totalTokens: number;
  tailTokens: number;
  missCost: number;
  hitCost: number;
  multiple: number;
  /** Null for an implicit provider: no write leg is priced, so no write rate is used. */
  write: WritePricing | null;
}

export function estimateFromBytes(prefixBytes: number, totalBytes: number): PriceInput {
  return { prefixTokens: estimateTokens(prefixBytes), totalTokens: estimateTokens(totalBytes) };
}

/** The off-peak column for each rate this pricer bills. DeepSeek publishes three. */
const OFFPEAK_FIELD: Partial<Record<"input_per_mtok" | "cache_read_per_mtok" | "output_per_mtok", keyof ModelRate>> = {
  input_per_mtok: "offpeak_input_per_mtok",
  cache_read_per_mtok: "offpeak_cache_read_per_mtok",
  output_per_mtok: "offpeak_output_per_mtok",
};

export interface PickedRate {
  per_mtok: number;
  /** The exact row field the number came from, e.g. `offpeak_output_per_mtok`. */
  field: string;
}

/**
 * One rate, on one basis. This is the ONLY place a pricer chooses which column a
 * leg is billed from: choosing per leg is how one bill ended up half peak and
 * half off-peak. A basis the row cannot honour is a REFUSAL — falling back to the
 * peak column inside an off-peak bill would quietly re-introduce the mix.
 */
export function rateOnBasis(
  rate: ModelRate,
  field: "input_per_mtok" | "cache_read_per_mtok" | "output_per_mtok",
  basis: RateBasis,
  label: string,
): PickedRate {
  const offpeakField = OFFPEAK_FIELD[field];
  if (basis === "off-peak" && offpeakField !== undefined) {
    const value = rate[offpeakField];
    if (typeof value === "number" && Number.isFinite(value)) {
      return { per_mtok: value, field: String(offpeakField) };
    }
    throw new RateError(
      `${label} is priced at its off-peak basis but carries no ${String(offpeakField)}: ` +
        `a bill that mixed this leg's peak column into an off-peak figure would be one number on two bases`,
    );
  }
  const peakValue = rate[field];
  if (typeof peakValue !== "number" || !Number.isFinite(peakValue)) {
    throw new RateError(`${label} declares no ${field}, so this leg has no rate to bill at`);
  }
  return { per_mtok: peakValue, field: String(field) };
}

/**
 * The rate one cache write is billed at.
 *
 * A captured request declares the lifetime of the cache entry it creates, and a
 * provider bills a write by that lifetime. Reading the declared TTL and then
 * pricing it at the 5-minute rate is what this function exists to stop, so a 1h
 * declaration on a row that carries no 1h column is a REFUSAL (exit 2 by the
 * caller's RateError path), never a fallback: the fallback understates the bill
 * by the multiplier the row itself records.
 *
 * `cache_write_1h_multiplier` is checked here, at the point of use, because it is
 * a claim the table makes about its own arithmetic (`1h write = multiplier × input`).
 * A row whose 1h column contradicts its own multiplier is a broken table, and
 * pricing from half of it would carry that contradiction into the bill.
 */
function resolveWrite(
  rate: ModelRate,
  declared: DeclaredCacheTtl | undefined,
  label: string,
  basis: RateBasis,
): WritePricing {
  // The write leg has no published off-peak column in this table: DeepSeek is the
  // only vendor here with off-peak rates and its cache is implicit, so it prices
  // no write at all. A row that switched to off-peak while billing a write would
  // be half a bill on one basis — refuse rather than pick the peak column under an
  // off-peak total.
  if (basis === "off-peak") {
    throw new RateError(
      `${label} was priced at its off-peak basis, but a cache WRITE has no off-peak column in this ` +
        `rate table (cache_write_per_mtok / cache_write_1h_per_mtok are peak prices): a miss leg ` +
        `billed at peak under an off-peak figure is one number on two bases`,
    );
  }
  const ttl = declared?.ttl ?? "5m";
  if (ttl === "1h") {
    const oneHour = rate.cache_write_1h_per_mtok;
    if (typeof oneHour !== "number" || !Number.isFinite(oneHour)) {
      throw new RateError(
        `${label} declares no cache_write_1h_per_mtok, and the capture declares ` +
          `cache_control.ttl "1h" at ${declared ? declared.path : "a cached block"}: a 1h write priced at the ` +
          `5m rate is the understatement this field exists to prevent. Add the field to the rate row, or ` +
          `capture the request with the 5m TTL.`,
      );
    }
    const multiplier = rate.cache_write_1h_multiplier;
    if (typeof multiplier === "number" && Number.isFinite(multiplier)) {
      const implied = rate.input_per_mtok * multiplier;
      if (Math.abs(oneHour - implied) > 1e-9) {
        throw new RateError(
          `${label} is internally inconsistent: cache_write_1h_per_mtok ${oneHour} is not ` +
            `input_per_mtok ${rate.input_per_mtok} x cache_write_1h_multiplier ${multiplier} (${implied})`,
        );
      }
    }
    return {
      rate_per_mtok: oneHour,
      rate_field: "cache_write_1h_per_mtok",
      ttl,
      ttl_source: "declared",
      declared_at: declared ? declared.path : null,
    };
  }
  const fiveMinute = rate.cache_write_per_mtok;
  if (typeof fiveMinute !== "number" || !Number.isFinite(fiveMinute)) {
    throw new RateError(`${label} declares no cache_write_per_mtok, so a cache write has no rate to bill at`);
  }
  return {
    rate_per_mtok: fiveMinute,
    rate_field: "cache_write_per_mtok",
    ttl,
    ttl_source: declared ? "declared" : "default",
    declared_at: declared ? declared.path : null,
  };
}

/**
 * One request, priced twice: as written (prefix rewritten every call) and as it
 * would cost with a live prefix cache.
 *
 * explicit (Anthropic): a miss bills the WHOLE request at the cache-write rate —
 * that is the 1.25x trap — while a hit bills the prefix at the read rate and the
 * tail at input rate. Which write rate is used is decided by the TTL the capture
 * declares (`declared`), and the answer is carried on the price as `write` so the
 * report can name it instead of leaving it inferred.
 *
 * implicit (OpenAI, DeepSeek): no write leg is priced here. OpenAI does publish 30m and
 * 12h write columns, but its cache is implicit and this pricer reads a write rate only
 * on the explicit branch; DeepSeek printed no cache-write column on 2026-12-03, and the
 * write rate recorded for it is this project's internal default. Either way a miss is
 * plain input and a hit bills the prefix at the cached-input rate — so `write` is null.
 */
export function computePrice(
  input: PriceInput,
  rate: ModelRate,
  cacheMode: "explicit" | "implicit",
  declared?: DeclaredCacheTtl,
  label = "the rate row",
  basis: RateBasis = "peak",
): Price {
  const prefixTokens = Math.max(0, Math.round(input.prefixTokens));
  const totalTokens = Math.max(prefixTokens, Math.round(input.totalTokens));
  const tailTokens = totalTokens - prefixTokens;

  const perToken = (value: number, perMtok: number): number => (value / 1_000_000) * perMtok;

  // The basis is decided ONCE per run by the caller (from the capture's `created`)
  // and applied to every leg here, so a price cannot be half peak and half off-peak.
  const inputRate = rateOnBasis(rate, "input_per_mtok", basis, label);
  const readRate = rateOnBasis(rate, "cache_read_per_mtok", basis, label);

  const write = cacheMode === "explicit" ? resolveWrite(rate, declared, label, basis) : null;

  const missCost =
    cacheMode === "explicit"
      ? perToken(totalTokens, (write as WritePricing).rate_per_mtok)
      : perToken(totalTokens, inputRate.per_mtok);

  const hitCost = perToken(prefixTokens, readRate.per_mtok) + perToken(tailTokens, inputRate.per_mtok);

  const multiple = hitCost > 0 ? missCost / hitCost : Number.POSITIVE_INFINITY;

  return { prefixTokens, totalTokens, tailTokens, missCost, hitCost, multiple, write };
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(5)}`;
  if (value < 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function formatMultiple(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  return `${value.toFixed(2)}x`;
}
