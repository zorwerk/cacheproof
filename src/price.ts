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
import { estimateTokens } from "./canonical";

export interface ModelRate {
  input_per_mtok: number;
  cache_write_per_mtok: number;
  cache_read_per_mtok: number;
  output_per_mtok?: number;
  cache_write_1h_per_mtok?: number;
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

export interface Price {
  prefixTokens: number;
  totalTokens: number;
  tailTokens: number;
  missCost: number;
  hitCost: number;
  multiple: number;
}

export function estimateFromBytes(prefixBytes: number, totalBytes: number): PriceInput {
  return { prefixTokens: estimateTokens(prefixBytes), totalTokens: estimateTokens(totalBytes) };
}

/**
 * One request, priced twice: as written (prefix rewritten every call) and as it
 * would cost with a live prefix cache.
 *
 * explicit (Anthropic): a miss bills the WHOLE request at the cache-write rate —
 * that is the 1.25x trap — while a hit bills the prefix at the read rate and the
 * tail at input rate.
 * implicit (OpenAI, DeepSeek): no write leg is priced here. OpenAI does publish 30m and
 * 12h write columns, but its cache is implicit and this pricer reads a write rate only
 * on the explicit branch; DeepSeek printed no cache-write column on 2026-12-03, and the
 * write rate recorded for it is this project's internal default. Either way a miss is
 * plain input and a hit bills the prefix at the cached-input rate.
 */
export function computePrice(input: PriceInput, rate: ModelRate, cacheMode: "explicit" | "implicit"): Price {
  const prefixTokens = Math.max(0, Math.round(input.prefixTokens));
  const totalTokens = Math.max(prefixTokens, Math.round(input.totalTokens));
  const tailTokens = totalTokens - prefixTokens;

  const perToken = (value: number, perMtok: number): number => (value / 1_000_000) * perMtok;

  const missCost =
    cacheMode === "explicit"
      ? perToken(totalTokens, rate.cache_write_per_mtok)
      : perToken(totalTokens, rate.input_per_mtok);

  const hitCost =
    perToken(prefixTokens, rate.cache_read_per_mtok) + perToken(tailTokens, rate.input_per_mtok);

  const multiple = hitCost > 0 ? missCost / hitCost : Number.POSITIVE_INFINITY;

  return { prefixTokens, totalTokens, tailTokens, missCost, hitCost, multiple };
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
