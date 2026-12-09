/**
 * Provider `usage` inspector (checkpoint 1 — tokens only, no pricing).
 *
 * Reads real provider response payloads, detects OpenCode / OpenAI / Anthropic
 * shapes from the keys present, prints all five token classes with their exact
 * JSON source paths, echoes the raw `usage` object verbatim, and checks the
 * provider's own reconciliation arithmetic.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRate, ProviderRate, RateTable, resolveRate } from "./price";

export class UsageError extends Error {}

export const USAGE_CLASSES = [
  "input",
  "cache-read",
  "cache-write",
  "output",
  "reasoning",
] as const;

export type UsageClassName = (typeof USAGE_CLASSES)[number];
export type UsageShape = "opencode" | "openai" | "anthropic";

export interface UsageClassEntry {
  value: number | null;
  source_path: string | null;
  reported: boolean;
  split?: Record<string, { value: number | null; source_path: string; reported: boolean }>;
}

export interface UsageReconciliation {
  status: "ok" | "mismatch" | "unavailable";
  detail: string;
}

export interface ParsedUsageReport {
  file: string;
  model: string | null;
  shape: UsageShape;
  classes: Record<UsageClassName, UsageClassEntry>;
  not_reported: UsageClassName[];
  reconciliation: UsageReconciliation;
  usage: Record<string, unknown>;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function readNonNegInt(
  obj: Record<string, unknown>,
  key: string,
  jsonPath: string,
  file: string,
): number | null {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return null;
  }
  const val = obj[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
    throw new UsageError(
      `${file}: ${jsonPath} must be a non-negative integer, got ${JSON.stringify(val)}`,
    );
  }
  return val;
}

function unreportedClass(): UsageClassEntry {
  return { value: null, source_path: null, reported: false };
}

function reportedClass(value: number, sourcePath: string): UsageClassEntry {
  return { value, source_path: sourcePath, reported: true };
}

function parseOpenCodeUsage(
  file: string,
  usage: Record<string, unknown>,
): { classes: Record<UsageClassName, UsageClassEntry>; reconciliation: UsageReconciliation } {
  const opencode = usage.opencode as Record<string, unknown>;
  if (!isPlainObject(opencode.tokens)) {
    throw new UsageError(`${file}: usage.opencode has no tokens object`);
  }
  const t = opencode.tokens;
  const knownKeys = [
    "input",
    "output",
    "reasoning",
    "cache_read",
    "cache_write_5m",
    "cache_write_1h",
  ];
  if (!knownKeys.some((k) => Object.prototype.hasOwnProperty.call(t, k))) {
    throw new UsageError(`${file}: usage.opencode.tokens has no recognized token keys`);
  }

  const input = readNonNegInt(t, "input", "usage.opencode.tokens.input", file);
  const cacheRead = readNonNegInt(t, "cache_read", "usage.opencode.tokens.cache_read", file);
  const write5m = readNonNegInt(t, "cache_write_5m", "usage.opencode.tokens.cache_write_5m", file);
  const write1h = readNonNegInt(t, "cache_write_1h", "usage.opencode.tokens.cache_write_1h", file);
  const output = readNonNegInt(t, "output", "usage.opencode.tokens.output", file);
  const reasoning = readNonNegInt(t, "reasoning", "usage.opencode.tokens.reasoning", file);

  let cacheWriteEntry: UsageClassEntry;
  if (write5m === null && write1h === null) {
    cacheWriteEntry = unreportedClass();
  } else {
    const sum = (write5m ?? 0) + (write1h ?? 0);
    const paths: string[] = [];
    if (write5m !== null) paths.push("usage.opencode.tokens.cache_write_5m");
    if (write1h !== null) paths.push("usage.opencode.tokens.cache_write_1h");
    cacheWriteEntry = {
      value: sum,
      source_path: paths.join(" + "),
      reported: true,
      split: {
        cache_write_5m: {
          value: write5m,
          source_path: "usage.opencode.tokens.cache_write_5m",
          reported: write5m !== null,
        },
        cache_write_1h: {
          value: write1h,
          source_path: "usage.opencode.tokens.cache_write_1h",
          reported: write1h !== null,
        },
      },
    };
  }

  const classes: Record<UsageClassName, UsageClassEntry> = {
    input: input !== null ? reportedClass(input, "usage.opencode.tokens.input") : unreportedClass(),
    "cache-read":
      cacheRead !== null
        ? reportedClass(cacheRead, "usage.opencode.tokens.cache_read")
        : unreportedClass(),
    "cache-write": cacheWriteEntry,
    output:
      output !== null ? reportedClass(output, "usage.opencode.tokens.output") : unreportedClass(),
    reasoning:
      reasoning !== null
        ? reportedClass(reasoning, "usage.opencode.tokens.reasoning")
        : unreportedClass(),
  };

  // Reconcile OpenCode breakdown against top-level totals when present.
  const promptTokens = readNonNegInt(usage, "prompt_tokens", "usage.prompt_tokens", file);
  const completionTokens = readNonNegInt(
    usage,
    "completion_tokens",
    "usage.completion_tokens",
    file,
  );
  const totalTokens = readNonNegInt(usage, "total_tokens", "usage.total_tokens", file);
  let cachedMirror: number | null = null;
  if (isPlainObject(usage.prompt_tokens_details)) {
    cachedMirror = readNonNegInt(
      usage.prompt_tokens_details,
      "cached_tokens",
      "usage.prompt_tokens_details.cached_tokens",
      file,
    );
  }
  let reasoningMirror: number | null = null;
  if (isPlainObject(usage.completion_tokens_details)) {
    reasoningMirror = readNonNegInt(
      usage.completion_tokens_details,
      "reasoning_tokens",
      "usage.completion_tokens_details.reasoning_tokens",
      file,
    );
  }

  const checks: string[] = [];
  const mismatches: string[] = [];

  if (input !== null && cacheRead !== null && promptTokens !== null) {
    const writeVal = cacheWriteEntry.value ?? 0;
    const promptSum = input + cacheRead + writeVal;
    const expr =
      writeVal === 0
        ? `${input} + ${cacheRead} = ${promptSum} (input + cache_read)`
        : `${input} + ${cacheRead} + ${writeVal} = ${promptSum} (input + cache_read + cache_write)`;
    if (promptSum !== promptTokens) {
      mismatches.push(`${expr} != usage.prompt_tokens (${promptTokens})`);
    } else {
      checks.push(`${expr} == usage.prompt_tokens (${promptTokens})`);
    }
  }
  if (input !== null && cacheRead !== null && output !== null && totalTokens !== null) {
    const writeVal = cacheWriteEntry.value ?? 0;
    const grandSum = input + cacheRead + writeVal + output;
    if (grandSum !== totalTokens) {
      mismatches.push(`prompt + output = ${grandSum} != usage.total_tokens (${totalTokens})`);
    } else {
      checks.push(`total ${grandSum - output} + output ${output} = ${grandSum} == usage.total_tokens (${totalTokens})`);
    }
  }
  if (cacheRead !== null && cachedMirror !== null && cacheRead !== cachedMirror) {
    mismatches.push(
      `opencode cache_read (${cacheRead}) != usage.prompt_tokens_details.cached_tokens (${cachedMirror})`,
    );
  }
  if (output !== null && completionTokens !== null && output !== completionTokens) {
    mismatches.push(`opencode output (${output}) != usage.completion_tokens (${completionTokens})`);
  }
  if (reasoning !== null && reasoningMirror !== null && reasoning !== reasoningMirror) {
    mismatches.push(
      `opencode reasoning (${reasoning}) != usage.completion_tokens_details.reasoning_tokens (${reasoningMirror})`,
    );
  }
  if (reasoning !== null && output !== null && reasoning > output) {
    mismatches.push(`reasoning (${reasoning}) > output (${output})`);
  }

  if (mismatches.length > 0) {
    return { classes, reconciliation: { status: "mismatch", detail: mismatches.join("; ") } };
  }
  if (checks.length > 0) {
    return { classes, reconciliation: { status: "ok", detail: checks.join("; ") } };
  }
  return {
    classes,
    reconciliation: {
      status: "unavailable",
      detail: "no top-level prompt_tokens/total_tokens to reconcile against",
    },
  };
}

function parseOpenAIUsage(
  file: string,
  usage: Record<string, unknown>,
): { classes: Record<UsageClassName, UsageClassEntry>; reconciliation: UsageReconciliation } {
  const promptTokens = readNonNegInt(usage, "prompt_tokens", "usage.prompt_tokens", file);
  const completionTokens = readNonNegInt(
    usage,
    "completion_tokens",
    "usage.completion_tokens",
    file,
  );
  const totalTokens = readNonNegInt(usage, "total_tokens", "usage.total_tokens", file);

  let cachedTokens: number | null = null;
  if (
    Object.prototype.hasOwnProperty.call(usage, "prompt_tokens_details") &&
    usage.prompt_tokens_details !== undefined
  ) {
    if (!isPlainObject(usage.prompt_tokens_details)) {
      throw new UsageError(`${file}: usage.prompt_tokens_details must be an object`);
    }
    cachedTokens = readNonNegInt(
      usage.prompt_tokens_details,
      "cached_tokens",
      "usage.prompt_tokens_details.cached_tokens",
      file,
    );
  }

  let reasoningTokens: number | null = null;
  if (
    Object.prototype.hasOwnProperty.call(usage, "completion_tokens_details") &&
    usage.completion_tokens_details !== undefined
  ) {
    if (!isPlainObject(usage.completion_tokens_details)) {
      throw new UsageError(`${file}: usage.completion_tokens_details must be an object`);
    }
    reasoningTokens = readNonNegInt(
      usage.completion_tokens_details,
      "reasoning_tokens",
      "usage.completion_tokens_details.reasoning_tokens",
      file,
    );
  }

  let inputEntry: UsageClassEntry;
  if (promptTokens === null) {
    inputEntry = unreportedClass();
  } else if (cachedTokens !== null) {
    inputEntry = reportedClass(
      promptTokens - cachedTokens,
      "usage.prompt_tokens - usage.prompt_tokens_details.cached_tokens",
    );
  } else {
    inputEntry = reportedClass(promptTokens, "usage.prompt_tokens");
  }

  const classes: Record<UsageClassName, UsageClassEntry> = {
    input: inputEntry,
    "cache-read":
      cachedTokens !== null
        ? reportedClass(cachedTokens, "usage.prompt_tokens_details.cached_tokens")
        : unreportedClass(),
    "cache-write": unreportedClass(),
    output:
      completionTokens !== null
        ? reportedClass(completionTokens, "usage.completion_tokens")
        : unreportedClass(),
    reasoning:
      reasoningTokens !== null
        ? reportedClass(reasoningTokens, "usage.completion_tokens_details.reasoning_tokens")
        : unreportedClass(),
  };

  const checks: string[] = [];
  const mismatches: string[] = [];

  if (promptTokens !== null && cachedTokens !== null) {
    const fresh = promptTokens - cachedTokens;
    if (fresh < 0) {
      mismatches.push(
        `cached_tokens (${cachedTokens}) > usage.prompt_tokens (${promptTokens})`,
      );
    } else {
      checks.push(`${fresh} + ${cachedTokens} = ${promptTokens} (input + cache_read == usage.prompt_tokens ${promptTokens})`);
    }
  }
  if (promptTokens !== null && completionTokens !== null && totalTokens !== null) {
    const sum = promptTokens + completionTokens;
    if (sum !== totalTokens) {
      mismatches.push(
        `prompt_tokens (${promptTokens}) + completion_tokens (${completionTokens}) = ${sum} != usage.total_tokens (${totalTokens})`,
      );
    } else {
      checks.push(
        `prompt_tokens ${promptTokens} + completion_tokens ${completionTokens} = ${sum} == usage.total_tokens (${totalTokens})`,
      );
    }
  }
  if (reasoningTokens !== null && completionTokens !== null && reasoningTokens > completionTokens) {
    mismatches.push(
      `reasoning_tokens (${reasoningTokens}) > usage.completion_tokens (${completionTokens})`,
    );
  }

  if (mismatches.length > 0) {
    return { classes, reconciliation: { status: "mismatch", detail: mismatches.join("; ") } };
  }
  if (checks.length > 0) {
    return { classes, reconciliation: { status: "ok", detail: checks.join("; ") } };
  }
  return {
    classes,
    reconciliation: {
      status: "unavailable",
      detail: "usage reports no total_tokens or cached_tokens breakdown to reconcile",
    },
  };
}

function parseAnthropicUsage(
  file: string,
  usage: Record<string, unknown>,
): { classes: Record<UsageClassName, UsageClassEntry>; reconciliation: UsageReconciliation } {
  const inputTokens = readNonNegInt(usage, "input_tokens", "usage.input_tokens", file);
  const cacheRead = readNonNegInt(
    usage,
    "cache_read_input_tokens",
    "usage.cache_read_input_tokens",
    file,
  );
  const cacheWrite = readNonNegInt(
    usage,
    "cache_creation_input_tokens",
    "usage.cache_creation_input_tokens",
    file,
  );
  const outputTokens = readNonNegInt(usage, "output_tokens", "usage.output_tokens", file);

  const classes: Record<UsageClassName, UsageClassEntry> = {
    input:
      inputTokens !== null ? reportedClass(inputTokens, "usage.input_tokens") : unreportedClass(),
    "cache-read":
      cacheRead !== null
        ? reportedClass(cacheRead, "usage.cache_read_input_tokens")
        : unreportedClass(),
    "cache-write":
      cacheWrite !== null
        ? reportedClass(cacheWrite, "usage.cache_creation_input_tokens")
        : unreportedClass(),
    output:
      outputTokens !== null
        ? reportedClass(outputTokens, "usage.output_tokens")
        : unreportedClass(),
    reasoning: unreportedClass(),
  };

  return {
    classes,
    reconciliation: {
      status: "unavailable",
      detail: "anthropic usage reports no total_tokens field",
    },
  };
}

export function inspectUsageFile(file: string): ParsedUsageReport {
  const target = path.resolve(file);
  let raw: string;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch {
    throw new UsageError(`cannot read ${file}`);
  }

  let doc: unknown;
  try {
    doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new UsageError(`${file}: invalid JSON`);
  }

  if (!isPlainObject(doc)) {
    throw new UsageError(`${file}: top-level JSON must be an object`);
  }
  if (!isPlainObject(doc.usage)) {
    throw new UsageError(`${file}: missing or non-object "usage" field`);
  }

  const usage = doc.usage;
  const model = typeof doc.model === "string" && doc.model.trim() ? doc.model : null;

  const hasOpenCode = isPlainObject(usage.opencode);
  const hasOpenAI =
    Object.prototype.hasOwnProperty.call(usage, "prompt_tokens") ||
    Object.prototype.hasOwnProperty.call(usage, "completion_tokens");
  const hasAnthropic =
    Object.prototype.hasOwnProperty.call(usage, "input_tokens") ||
    Object.prototype.hasOwnProperty.call(usage, "output_tokens") ||
    Object.prototype.hasOwnProperty.call(usage, "cache_read_input_tokens") ||
    Object.prototype.hasOwnProperty.call(usage, "cache_creation_input_tokens");

  let shape: UsageShape;
  let parsed: {
    classes: Record<UsageClassName, UsageClassEntry>;
    reconciliation: UsageReconciliation;
  };

  // Detect strictly from keys present in `usage`. OpenCode carries OpenAI-compatible
  // top-level fields alongside `usage.opencode.tokens`, so check OpenCode first.
  if (hasOpenCode) {
    shape = "opencode";
    parsed = parseOpenCodeUsage(file, usage);
  } else if (hasOpenAI && hasAnthropic) {
    throw new UsageError(
      `${file}: ambiguous usage shape (contains both OpenAI and Anthropic keys)`,
    );
  } else if (hasOpenAI) {
    shape = "openai";
    parsed = parseOpenAIUsage(file, usage);
  } else if (hasAnthropic) {
    shape = "anthropic";
    parsed = parseAnthropicUsage(file, usage);
  } else {
    throw new UsageError(
      `${file}: unknown usage shape (expected OpenCode, OpenAI, or Anthropic keys)`,
    );
  }

  const notReported = USAGE_CLASSES.filter((name) => !parsed.classes[name].reported);

  return {
    file,
    model,
    shape,
    classes: parsed.classes,
    not_reported: notReported,
    reconciliation: parsed.reconciliation,
    usage,
  };
}

export function renderUsageHuman(report: ParsedUsageReport): string {
  const lines: string[] = [
    `file   ${report.file}`,
    `model  ${report.model ?? "(not reported)"}`,
    `shape  ${report.shape}`,
    "",
  ];

  for (const name of USAGE_CLASSES) {
    const entry = report.classes[name];
    const label = name.padEnd(12);
    const valStr = (entry.reported && entry.value !== null ? String(entry.value) : "-").padEnd(7);
    if (!entry.reported) {
      lines.push(`  ${label} ${valStr} <- not reported`);
    } else if (name === "cache-write" && entry.split) {
      const s5m = entry.split.cache_write_5m;
      const s1h = entry.split.cache_write_1h;
      const v5m = s5m && s5m.reported && s5m.value !== null ? String(s5m.value) : "-";
      const v1h = s1h && s1h.reported && s1h.value !== null ? String(s1h.value) : "-";
      lines.push(
        `  ${label} ${valStr} <- usage.opencode.tokens.cache_write_5m (${v5m}) + usage.opencode.tokens.cache_write_1h (${v1h})`,
      );
    } else {
      lines.push(`  ${label} ${valStr} <- ${entry.source_path}`);
    }
  }

  lines.push("");
  if (report.not_reported.length > 0) {
    lines.push(`not reported: ${report.not_reported.join(", ")}`);
  }
  const recTag =
    report.reconciliation.status === "ok"
      ? "OK"
      : report.reconciliation.status === "mismatch"
        ? "MISMATCH"
        : "n/a";
  lines.push(`reconciliation: ${recTag} — ${report.reconciliation.detail}`);
  lines.push("");
  lines.push("raw usage:");
  lines.push(JSON.stringify(report.usage, null, 2));

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Checkpoint 2 + 3: Priced provider usage & prefix-granular miss attribution
// ---------------------------------------------------------------------------

export type RateBasis = "off-peak" | "peak";

export interface PricedRateInfo {
  per_mtok: number | null;
  field: string | null;
  provenance: string | null;
  inferred: boolean;
}

export interface PricedClassInfo {
  tokens: number | null;
  cost: number | null;
  note?: string;
}

export interface AttributionEntry {
  status: "no-prior" | "fully-reused" | "miss" | "unavailable";
  detail?: string;
  prior_file?: string;
  prior_prompt?: number | null;
  reused_from_cache?: number | null;
  broken_segment?: { start: number; end: number; tokens: number };
  miss_rate_per_mtok?: number | null;
  hit_rate_per_mtok?: number | null;
  cost_at_miss_rate_usd?: number;
  cost_if_cached_usd?: number;
  excess_usd?: number;
  segment_identity?: string;
}

export interface UsagePricingBlock {
  provider: string;
  model: string;
  rate_row: string;
  basis: RateBasis;
  basis_reason: string;
  row_provenance: string | null;
  as_of: string;
  source_url: string | null;
  rates_used: Record<UsageClassName, PricedRateInfo>;
  classes: Record<UsageClassName, PricedClassInfo>;
  /** The input / cache-read rate actually in force for this call, kept for attribution even
   *  when the class itself reported zero tokens (a zero class prints no rate, but a miss is
   *  still measured against the two rates the payload would have paid). */
  input_rate_per_mtok: number;
  cache_read_rate_per_mtok: number;
  total_usd: number;
  arithmetic: string;
  peak_total_usd?: number;
  peak_arithmetic?: string;
  provider_list_cost?: number;
  /** The provider's second cost field from the same payload (`usage.opencode.allowance`).
   *  Nothing in this repository, and nothing the provider publishes that we hold, defines it:
   *  it could be the amount actually deducted or a quota. It is therefore displayed beside
   *  `provider_list_cost` and never substituted for it, averaged with it, or chosen as "the cost". */
  provider_allowance?: number;
  /** `provider_allowance / provider_list_cost`, rounded to six decimal places, when both are
   *  present and list_cost is non-zero. The two provider figures are ~40% apart on every capture. */
  allowance_to_list_ratio?: number;
  /** `usage.opencode.billing_source` verbatim, when the payload reports it (e.g. "go"). */
  billing_source?: string;
  delta?: number;
  /** The stated cause of a non-zero delta, printed beside it so a tolerance never becomes an
   *  unexplained number. Currently: the provider rounds its own figure at 8 decimal places. */
  delta_note?: string;
  /** The `--calls` count the bill was extrapolated to. Present only when the flag was
   *  given and > 1, so its absence means "no bill printed", never "zero calls". */
  calls?: number;
  /** `total_usd × calls` — every token class priced, unlike `check`'s prefill-only figure. */
  extrapolated_usd?: number;
  /** `peak_total_usd × calls`, present beside it only when the row carries headline rates. */
  extrapolated_peak_usd?: number;
  reproduce: string;
  attribution: AttributionEntry[];
}

export interface PricedUsageReport {
  report: ParsedUsageReport;
  created: number | null;
  prompt_tokens: number | null;
  total_tokens: number | null;
  pricing: UsagePricingBlock;
}

export interface PriceUsageOptions {
  provider: string;
  model?: string;
  ratesFile?: string;
  table: RateTable;
  /** `--calls`: extrapolate the priced total of ONE captured call. Values <= 1 mean "no bill". */
  calls?: number;
}

const UTC_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const SEGMENT_IDENTITY_NOTE =
  "not available: a usage payload reports counts, not request structure; pass the request bodies to 'cacheproof check <prev-request> <cur-request>' to name the block that broke";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcTimestamp(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const day = UTC_DAYS[d.getUTCDay()] ?? "UTC";
  return `${day} ${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} UTC`;
}

function isPeakWindowUtc(epochSeconds: number): boolean {
  const d = new Date(epochSeconds * 1000);
  const dow = d.getUTCDay(); // 0=Sun .. 6=Sat
  if (dow === 0 || dow === 6) return false;
  const hour = d.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

function selectRateBasis(
  created: number | null,
  row: ModelRate,
): { basis: RateBasis; reason: string } {
  const hasOffpeak =
    row.offpeak_input_per_mtok !== undefined &&
    row.offpeak_cache_read_per_mtok !== undefined &&
    row.offpeak_output_per_mtok !== undefined;

  if (created === null) {
    return { basis: "peak", reason: "no created timestamp in the payload" };
  }
  const stamp = formatUtcTimestamp(created);
  if (!hasOffpeak) {
    return { basis: "peak", reason: `created ${created} = ${stamp}, row has no off-peak rates` };
  }
  if (isPeakWindowUtc(created)) {
    return {
      basis: "peak",
      reason: `created ${created} = ${stamp}, inside 01:00-04:00 / 06:00-10:00 UTC Mon-Fri (Chinese public holidays are not modelled; the vendor bills them as off-peak)`,
    };
  }
  return {
    basis: "off-peak",
    reason: `created ${created} = ${stamp}, outside 01:00-04:00 / 06:00-10:00 UTC Mon-Fri`,
  };
}

function readPayloadMeta(file: string): {
  created: number | null;
  prompt_tokens: number | null;
  total_tokens: number | null;
  list_cost: number | null;
  allowance: number | null;
  billing_source: string | null;
} {
  const raw = fs.readFileSync(path.resolve(file), "utf8");
  const doc = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  let created: number | null = null;
  if (Object.prototype.hasOwnProperty.call(doc, "created") && doc.created !== undefined) {
    if (typeof doc.created !== "number" || !Number.isFinite(doc.created) || doc.created < 0) {
      throw new UsageError(`${file}: "created" must be a non-negative epoch seconds number`);
    }
    created = doc.created;
  }
  const usage = doc.usage as Record<string, unknown>;
  const promptTokens = readNonNegInt(usage, "prompt_tokens", "usage.prompt_tokens", file);
  const totalTokens = readNonNegInt(usage, "total_tokens", "usage.total_tokens", file);
  let listCost: number | null = null;
  let allowance: number | null = null;
  let billingSource: string | null = null;
  if (isPlainObject(usage.opencode)) {
    if (usage.opencode.list_cost !== undefined) {
      const lc = usage.opencode.list_cost;
      if (typeof lc === "number" && Number.isFinite(lc) && lc >= 0) {
        listCost = lc;
      }
    }
    if (usage.opencode.allowance !== undefined) {
      const al = usage.opencode.allowance;
      if (typeof al === "number" && Number.isFinite(al) && al >= 0) {
        allowance = al;
      }
    }
    const bs = usage.opencode.billing_source;
    if (typeof bs === "string" && bs.length > 0) {
      billingSource = bs;
    }
  }
  return {
    created,
    prompt_tokens: promptTokens,
    total_tokens: totalTokens,
    list_cost: listCost,
    allowance,
    billing_source: billingSource,
  };
}

function formatMoney9(value: number): string {
  return value.toFixed(9);
}

function formatDelta(delta: number): string {
  if (delta === 0) return "0";
  if (delta < 1e-4) return Number(delta.toPrecision(6)).toExponential(1);
  return delta.toFixed(9);
}

function priceSingleUsage(
  file: string,
  options: PriceUsageOptions,
): PricedUsageReport {
  const report = inspectUsageFile(file);
  const meta = readPayloadMeta(file);

  const requestedModel = options.model ?? report.model;
  if (!requestedModel) {
    throw new UsageError(
      `${file}: the payload reports no model and --model was not given — refusing to price the provider default`,
    );
  }

  const resolved: { rate: ModelRate; provider: ProviderRate; model: string } = resolveRate(
    options.table,
    options.provider,
    requestedModel,
  );
  const row = resolved.rate;
  const rowId = `${options.provider}/${resolved.model}`;
  const provenance = row.provenance ?? null;
  const inferredSet = new Set(row.inferred_fields ?? []);
  const { basis, reason: basisReason } = selectRateBasis(meta.created, row);

  const pickField = (
    peakField: keyof ModelRate,
    offpeakField?: keyof ModelRate,
  ): { field: string; perMtok: number } => {
    if (basis === "off-peak" && offpeakField) {
      const offVal = row[offpeakField];
      if (typeof offVal === "number") {
        return { field: String(offpeakField), perMtok: offVal };
      }
    }
    const peakVal = row[peakField];
    if (typeof peakVal !== "number") {
      throw new UsageError(`${file}: rate row ${rowId} declares no ${String(peakField)}`);
    }
    return { field: String(peakField), perMtok: peakVal };
  };

  const ratesUsed = {} as Record<UsageClassName, PricedRateInfo>;
  const classes = {} as Record<UsageClassName, PricedClassInfo>;

  const priceStandardClass = (
    name: "input" | "cache-read" | "output",
    peakField: keyof ModelRate,
    offpeakField?: keyof ModelRate,
  ): void => {
    const entry = report.classes[name];
    if (!entry.reported || entry.value === null) {
      ratesUsed[name] = { per_mtok: null, field: null, provenance, inferred: false };
      classes[name] = { tokens: null, cost: null, note: "not reported" };
      return;
    }
    if (entry.value === 0) {
      // Zero tokens cost zero at any rate: do not resolve a rate a row may not carry,
      // and do not print a rate that played no part in the number.
      ratesUsed[name] = { per_mtok: null, field: null, provenance, inferred: false };
      classes[name] = { tokens: 0, cost: 0, note: "0 tokens, rate not required" };
      return;
    }
    const picked = pickField(peakField, offpeakField);
    ratesUsed[name] = {
      per_mtok: picked.perMtok,
      field: picked.field,
      provenance,
      inferred: inferredSet.has(picked.field),
    };
    classes[name] = {
      tokens: entry.value,
      cost: (entry.value * picked.perMtok) / 1_000_000,
    };
  };

  priceStandardClass("input", "input_per_mtok", "offpeak_input_per_mtok");
  priceStandardClass("cache-read", "cache_read_per_mtok", "offpeak_cache_read_per_mtok");
  priceStandardClass("output", "output_per_mtok", "offpeak_output_per_mtok");

  // Attribution prices a broken segment even when this call's cache-read class is zero, so the
  // two rates are resolved from the row unconditionally rather than read off the class lines.
  const inputRate = pickField("input_per_mtok", "offpeak_input_per_mtok").perMtok;
  const cacheReadRate = pickField("cache_read_per_mtok", "offpeak_cache_read_per_mtok").perMtok;

  // cache-write: split OpenCode buckets have no per-duration rates in rates.json.
  const writeEntry = report.classes["cache-write"];
  if (!writeEntry.reported || writeEntry.value === null) {
    ratesUsed["cache-write"] = { per_mtok: null, field: null, provenance, inferred: false };
    classes["cache-write"] = { tokens: null, cost: null, note: "not reported" };
  } else if (writeEntry.split) {
    const s5m = writeEntry.split.cache_write_5m?.value ?? 0;
    const s1h = writeEntry.split.cache_write_1h?.value ?? 0;
    if (s5m > 0) {
      throw new UsageError(
        `${file}: cache_write_5m is ${s5m} tokens but the rate table declares no 5m write rate for ${rowId} — refusing rather than picking a duration`,
      );
    }
    if (s1h > 0) {
      throw new UsageError(
        `${file}: cache_write_1h is ${s1h} tokens but the rate table declares no 1h write rate for ${rowId} — refusing rather than picking a duration`,
      );
    }
    ratesUsed["cache-write"] = { per_mtok: null, field: null, provenance, inferred: false };
    classes["cache-write"] = {
      tokens: 0,
      cost: 0,
      note: "0 tokens, rate not required",
    };
  } else if (writeEntry.value === 0) {
    ratesUsed["cache-write"] = { per_mtok: null, field: null, provenance, inferred: false };
    classes["cache-write"] = {
      tokens: 0,
      cost: 0,
      note: "0 tokens, rate not required",
    };
  } else {
    // Anthropic reports one cache-creation bucket and the payload carries no TTL:
    // a 5-minute write bills at one rate and a 1-hour write at another, so a single
    // duration-less bucket cannot be priced without picking one. Refuse instead.
    throw new UsageError(
      `${file}: cache-write is ${writeEntry.value} tokens but the payload reports no TTL (usage.cache_creation_input_tokens carries no duration) — refusing rather than picking a duration for ${rowId}`,
    );
  }

  // reasoning: derive additivity from total_tokens instead of assuming.
  const reasonEntry = report.classes.reasoning;
  if (!reasonEntry.reported || reasonEntry.value === null) {
    ratesUsed.reasoning = { per_mtok: null, field: null, provenance, inferred: false };
    classes.reasoning = { tokens: null, cost: null, note: "not reported" };
  } else if (reasonEntry.value === 0) {
    ratesUsed.reasoning = { per_mtok: 0, field: null, provenance, inferred: false };
    classes.reasoning = { tokens: 0, cost: 0, note: "0 tokens" };
  } else {
    if (meta.total_tokens === null) {
      throw new UsageError(
        `${file}: cannot determine whether reasoning is inside output (usage.total_tokens is missing)`,
      );
    }
    const vIn = report.classes.input.value ?? 0;
    const vRead = report.classes["cache-read"].value ?? 0;
    const vWrite = report.classes["cache-write"].value ?? 0;
    const vOut = report.classes.output.value ?? 0;
    const nonReasonSum = vIn + vRead + vWrite + vOut;
    if (meta.total_tokens === nonReasonSum) {
      ratesUsed.reasoning = { per_mtok: 0, field: null, provenance, inferred: false };
      classes.reasoning = {
        tokens: reasonEntry.value,
        cost: 0,
        note: `reasoning is inside output (total_tokens ${meta.total_tokens} == ${vIn} + ${vRead} + ${vWrite} + ${vOut}); priced at zero, not double-billed`,
      };
    } else if (meta.total_tokens === nonReasonSum + reasonEntry.value) {
      throw new UsageError(
        `${file}: reasoning  ${reasonEntry.value}  -  unpriced (total_tokens ${meta.total_tokens} == ${vIn} + ${vRead} + ${vWrite} + ${vOut} + ${reasonEntry.value} is additive and rate row ${rowId} declares no reasoning rate)`,
      );
    } else {
      throw new UsageError(
        `${file}: cannot determine whether reasoning is inside output (total_tokens ${meta.total_tokens} matches neither ${nonReasonSum} nor ${nonReasonSum + reasonEntry.value})`,
      );
    }
  }

  let totalUsd = 0;
  const arithmeticTerms: string[] = [];
  for (const name of USAGE_CLASSES) {
    const c = classes[name];
    const r = ratesUsed[name];
    if (c.cost !== null) totalUsd += c.cost;
    if (c.tokens !== null && c.tokens > 0 && r.per_mtok !== null && r.per_mtok > 0) {
      arithmeticTerms.push(`${c.tokens}×${r.per_mtok}/1e6`);
    }
  }
  const arithmetic = arithmeticTerms.length > 0 ? arithmeticTerms.join(" + ") : "0";

  let peakTotalUsd: number | undefined;
  let peakArithmetic: string | undefined;
  if (basis === "off-peak") {
    const peakTerms: string[] = [];
    let peakSum = 0;
    const addPeak = (tokens: number | null, peakField: keyof ModelRate): void => {
      const rateVal = row[peakField];
      if (tokens !== null && typeof rateVal === "number") {
        peakSum += (tokens * rateVal) / 1_000_000;
        if (tokens > 0 && rateVal > 0) {
          peakTerms.push(`${tokens}×${rateVal}/1e6`);
        }
      }
    };
    addPeak(classes.input.tokens, "input_per_mtok");
    addPeak(classes["cache-read"].tokens, "cache_read_per_mtok");
    if (classes["cache-write"].tokens !== null && classes["cache-write"].tokens > 0) {
      addPeak(classes["cache-write"].tokens, "cache_write_per_mtok");
    }
    addPeak(classes.output.tokens, "output_per_mtok");
    peakTotalUsd = peakSum;
    peakArithmetic = peakTerms.length > 0 ? peakTerms.join(" + ") : "0";
  }

  const reproduceParts = [
    "cacheproof",
    "usage",
    file,
    "--price",
    "--provider",
    options.provider,
    "--model",
    requestedModel,
  ];
  if (options.ratesFile) reproduceParts.push("--rates", options.ratesFile);
  // A reproduce line that drops a flag does not reproduce the output it sits in: the
  // bill is part of the transcript, so the command that prints it names --calls too.
  const callCount = options.calls !== undefined && options.calls > 1 ? options.calls : undefined;
  if (callCount !== undefined) reproduceParts.push("--calls", String(callCount));

  const sourceUrl = options.table.sources?.[options.provider] ?? null;

  const providerFigures: Partial<UsagePricingBlock> = {};
  if (meta.list_cost !== null) {
    providerFigures.provider_list_cost = meta.list_cost;
    providerFigures.delta =
      Math.abs(totalUsd - meta.list_cost) < 1e-12
        ? 0
        : Number(Math.abs(totalUsd - meta.list_cost).toPrecision(6));
    providerFigures.delta_note = "provider rounds at 8 dp";
  }
  if (meta.allowance !== null) {
    providerFigures.provider_allowance = meta.allowance;
    if (meta.list_cost !== null && meta.list_cost > 0) {
      providerFigures.allowance_to_list_ratio = Number(
        (meta.allowance / meta.list_cost).toFixed(6),
      );
    }
  }
  if (meta.billing_source !== null) {
    providerFigures.billing_source = meta.billing_source;
  }

  const pricing: UsagePricingBlock = {
    provider: options.provider,
    model: requestedModel,
    rate_row: rowId,
    basis,
    basis_reason: basisReason,
    row_provenance: provenance,
    as_of: options.table.as_of,
    source_url: sourceUrl,
    rates_used: ratesUsed,
    classes,
    input_rate_per_mtok: inputRate,
    cache_read_rate_per_mtok: cacheReadRate,
    total_usd: totalUsd,
    arithmetic,
    ...(peakTotalUsd !== undefined ? { peak_total_usd: peakTotalUsd, peak_arithmetic: peakArithmetic } : {}),
    ...(callCount !== undefined
      ? {
          calls: callCount,
          extrapolated_usd: totalUsd * callCount,
          ...(peakTotalUsd !== undefined
            ? { extrapolated_peak_usd: peakTotalUsd * callCount }
            : {}),
        }
      : {}),
    ...providerFigures,
    reproduce: reproduceParts.join(" "),
    attribution: [],
  };

  return {
    report,
    created: meta.created,
    prompt_tokens: meta.prompt_tokens,
    total_tokens: meta.total_tokens,
    pricing,
  };
}

export function priceUsageFiles(files: string[], options: PriceUsageOptions): PricedUsageReport[] {
  const priced = files.map((file) => priceSingleUsage(file, options));

  if (priced.length >= 2) {
    for (const item of priced) {
      if (item.created === null) {
        throw new UsageError(`${item.report.file}: cannot order payloads without created`);
      }
    }
    priced.sort((a, b) => (a.created as number) - (b.created as number));
  }

  for (let i = 0; i < priced.length; i += 1) {
    const cur = priced[i]!;
    if (i === 0) {
      cur.pricing.attribution = [
        {
          status: "no-prior",
          detail: "no prior payload in this invocation — nothing to attribute",
        },
      ];
      continue;
    }

    const prev = priced[i - 1]!;
    const priorPrompt = prev.prompt_tokens;
    const reused = cur.report.classes["cache-read"].value;
    const curInput = cur.report.classes.input.value;

    if (priorPrompt === null) {
      cur.pricing.attribution = [
        {
          status: "unavailable",
          prior_file: prev.report.file,
          prior_prompt: null,
          reused_from_cache: reused,
          detail: "prior payload did not report usage.prompt_tokens",
        },
      ];
      continue;
    }

    if (reused === null || curInput === null) {
      cur.pricing.attribution = [
        {
          status: "unavailable",
          prior_file: prev.report.file,
          prior_prompt: priorPrompt,
          reused_from_cache: reused,
          detail: "current payload did not report both input and cache-read",
        },
      ];
      continue;
    }

    if (reused >= priorPrompt) {
      cur.pricing.attribution = [
        {
          status: "fully-reused",
          prior_file: prev.report.file,
          prior_prompt: priorPrompt,
          reused_from_cache: reused,
          detail: "prior prefix fully reused — no segment broke",
        },
      ];
      continue;
    }

    const end = Math.min(priorPrompt, reused + curInput);
    const brokenTokens = Math.max(0, end - reused);
    const missRate = cur.pricing.input_rate_per_mtok;
    const hitRate = cur.pricing.cache_read_rate_per_mtok;

    const costAtMiss = (brokenTokens * missRate) / 1_000_000;
    const costIfCached = (brokenTokens * hitRate) / 1_000_000;
    const excess = (brokenTokens * (missRate - hitRate)) / 1_000_000;
    cur.pricing.attribution = [
      {
        status: "miss",
        prior_file: prev.report.file,
        prior_prompt: priorPrompt,
        reused_from_cache: reused,
        broken_segment: { start: reused, end, tokens: brokenTokens },
        miss_rate_per_mtok: missRate,
        hit_rate_per_mtok: hitRate,
        cost_at_miss_rate_usd: costAtMiss,
        cost_if_cached_usd: costIfCached,
        excess_usd: excess,
        segment_identity: SEGMENT_IDENTITY_NOTE,
      },
    ];
  }

  return priced;
}

export function renderPricedUsageHuman(item: PricedUsageReport, showAttribution: boolean): string {
  const { report, pricing } = item;
  const lines: string[] = [
    `file     ${report.file}`,
    `model    ${pricing.model} -> ${pricing.rate_row}`,
    `provider ${pricing.provider} (--provider)`,
    `shape    ${report.shape}`,
    "",
    "  class        tokens   rate        cost         source",
  ];

  for (const name of USAGE_CLASSES) {
    const rawEntry = report.classes[name];
    const c = pricing.classes[name];
    const r = pricing.rates_used[name];
    const label = name.padEnd(12);
    const tokStr = (c.tokens !== null ? String(c.tokens) : "-").padEnd(8);
    const rateStr = (
      r.per_mtok !== null
        ? r.per_mtok === 0
          ? "0"
          : `${r.per_mtok}/Mtok`
        : "-"
    ).padEnd(11);
    const costStr = (c.cost !== null ? formatMoney9(c.cost) : "-").padEnd(12);

    let sourceCol: string;
    if (!rawEntry.reported) {
      sourceCol = "not reported";
    } else if (name === "cache-write" && rawEntry.split) {
      const s5m = rawEntry.split.cache_write_5m;
      const s1h = rawEntry.split.cache_write_1h;
      const v5m = s5m && s5m.reported && s5m.value !== null ? String(s5m.value) : "-";
      const v1h = s1h && s1h.reported && s1h.value !== null ? String(s1h.value) : "-";
      sourceCol = `usage.opencode.tokens.cache_write_5m (${v5m}) + usage.opencode.tokens.cache_write_1h (${v1h}) — ${c.note}`;
    } else if (c.note) {
      sourceCol = `${rawEntry.source_path} — ${c.note}`;
    } else {
      const provTag = `${r.field}, ${r.provenance ?? "unverified"}${r.inferred ? ", INFERRED" : ""}`;
      sourceCol = `${rawEntry.source_path} [${provTag}]`;
    }

    lines.push(`  ${label} ${tokStr} ${rateStr} ${costStr} ${sourceCol}`);
  }

  lines.push("");
  lines.push(`total (${pricing.basis}) ${formatMoney9(pricing.total_usd)} USD`);
  lines.push(`  = ${pricing.arithmetic}`);
  if (pricing.peak_total_usd !== undefined && pricing.peak_arithmetic !== undefined) {
    lines.push(`peak total ${formatMoney9(pricing.peak_total_usd)} USD (the table's headline rates)`);
    lines.push(`  = ${pricing.peak_arithmetic}`);
  }
  // --calls on usage --price prices EVERY class, so the extrapolated figure is a bill, not
  // a prefill figure: it is labelled with the word, and the assumption it rests on is named
  // on the next line rather than left for the reader to infer from the multiplication.
  if (pricing.calls !== undefined && pricing.extrapolated_usd !== undefined) {
    const billParts = [`${pricing.basis} ${formatMoney9(pricing.extrapolated_usd)} USD`];
    if (pricing.extrapolated_peak_usd !== undefined) {
      billParts.push(`peak ${formatMoney9(pricing.extrapolated_peak_usd)} USD`);
    }
    lines.push(`bill at ${pricing.calls} calls  ${billParts.join(" · ")}`);
    lines.push(
      `  = this capture's priced total × ${pricing.calls} — every call assumed to carry this capture's shape, cache-read share included`,
    );
  }
  if (pricing.provider_list_cost !== undefined || pricing.provider_allowance !== undefined) {
    const providerParts: string[] = [];
    if (pricing.provider_list_cost !== undefined) {
      providerParts.push(`list_cost ${pricing.provider_list_cost} reported (list price)`);
    }
    if (pricing.provider_allowance !== undefined) {
      providerParts.push(
        `allowance ${pricing.provider_allowance} reported (undefined by provider)`,
      );
      if (pricing.provider_list_cost !== undefined) {
        providerParts.push(
          pricing.allowance_to_list_ratio !== undefined
            ? `allowance/list ${pricing.allowance_to_list_ratio.toFixed(6)}`
            : "allowance/list n/a (list_cost is zero)",
        );
      }
    } else if (pricing.provider_list_cost !== undefined) {
      providerParts.push("allowance not reported");
    }
    if (pricing.billing_source !== undefined) {
      providerParts.push(`billing_source ${pricing.billing_source}`);
    }
    lines.push(`costs      ${providerParts.join(" · ")}`);
    if (pricing.delta !== undefined) {
      lines.push(
        `           measured: read from the payload, never what you spent · delta ${formatDelta(pricing.delta)} vs our listed-price total (${pricing.delta_note ?? "cause not stated"})`,
      );
    } else {
      lines.push("           measured: read from the payload, never what you spent");
    }
  }
  const basisLine =
    item.created === null
      ? `basis  ${pricing.basis} (${pricing.basis_reason})`
      : `basis  ${pricing.basis}: ${pricing.basis_reason}`;
  lines.push(basisLine);
  lines.push(
    `row    ${pricing.rate_row} — provenance ${pricing.row_provenance ?? "unverified"} — as_of ${pricing.as_of}${pricing.source_url ? ` — ${pricing.source_url}` : ""}`,
  );
  lines.push(`reproduce  ${pricing.reproduce}`);

  if (showAttribution) {
    for (const attr of pricing.attribution) {
      lines.push("");
      if (attr.status === "no-prior") {
        lines.push(`attribution: ${attr.detail}`);
      } else if (attr.status === "fully-reused") {
        lines.push(
          `attribution (vs ${attr.prior_file}): prior prompt ${attr.prior_prompt}, reused from cache ${attr.reused_from_cache} — ${attr.detail}`,
        );
      } else if (attr.status === "unavailable") {
        lines.push(`attribution (vs ${attr.prior_file}): ${attr.detail}`);
      } else if (attr.broken_segment) {
        const wholeNote =
          attr.reused_from_cache === 0 && attr.broken_segment.tokens === attr.prior_prompt
            ? ` — whole ${attr.prior_prompt}-token prior prefix broke`
            : "";
        lines.push(`attribution (vs ${attr.prior_file}):`);
        lines.push(`  prior prompt       ${attr.prior_prompt}`);
        lines.push(`  reused from cache  ${attr.reused_from_cache}`);
        lines.push(
          `  broken segment     [${attr.broken_segment.start}, ${attr.broken_segment.end}) (${attr.broken_segment.tokens} tokens${wholeNote})`,
        );
        lines.push(
          `  cost at miss rate  ${formatMoney9(attr.cost_at_miss_rate_usd!)} USD (${attr.broken_segment.tokens}×${attr.miss_rate_per_mtok}/1e6)`,
        );
        lines.push(
          `  cost if cached     ${formatMoney9(attr.cost_if_cached_usd!)} USD (${attr.broken_segment.tokens}×${attr.hit_rate_per_mtok}/1e6)`,
        );
        lines.push(
          `  excess (the miss)  ${formatMoney9(attr.excess_usd!)} USD (${attr.broken_segment.tokens}×(${attr.miss_rate_per_mtok}-${attr.hit_rate_per_mtok})/1e6)`,
        );
        lines.push(`  segment identity   ${attr.segment_identity}`);
      }
    }
  }

  lines.push("");
  lines.push("raw usage:");
  lines.push(JSON.stringify(report.usage, null, 2));

  return lines.join("\n");
}
