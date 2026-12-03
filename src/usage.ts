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
