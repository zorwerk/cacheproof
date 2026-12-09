#!/usr/bin/env node
/**
 * cacheproof — find the byte that killed your prompt cache, and what it cost.
 *
 * Exit codes are the contract:
 *   0  clean (or the gate's threshold was met)
 *   1  broken cached prefix, over the threshold
 *   2  cannot decide — bad input, incomparable payloads, no breakpoint declared
 *
 * Zero runtime dependencies by design: a tool that needs a key, a network call or
 * an install step cannot be tested by the reviewer who decides whether to star it.
 */

import * as fs from "fs";
import * as path from "path";
import { Json, byteSlice, estimateTokens, firstDivergence } from "./canonical";
import { Change, diffJson } from "./diff";
import { RULE_DESCRIPTIONS, RULE_IDS, classify } from "./classify";
import {
  BaselineEntry,
  BaselineError,
  BaselineFile,
  buildEntry,
  compareEntry,
  loadBaseline,
  shapeDrifted,
  writeBaseline,
} from "./baseline";
import {
  Provider,
  PROVIDERS,
  IngestError,
  Ingested,
  ingest,
  isInCachedRegion,
} from "./ingest";
import { PriceInput, RateError, computePrice, loadRates, resolveRate } from "./price";
import {
  OMIT_LINE,
  ReportContext,
  prefillLine,
  prefillScope,
  renderHuman,
  renderJson,
} from "./report";
import {
  UsageError,
  inspectUsageFile,
  priceUsageFiles,
  renderPricedUsageHuman,
  renderUsageHuman,
} from "./usage";
import { createGatewayServer } from "./gateway/proxy";

import { VERSION } from "./version";
export { VERSION };

interface Parsed {
  command: string;
  positionals: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "--rates",
  "--max-miss-multiple",
  "--calls",
  "--tokens-prefix",
  "--tokens-total",
  "--port",
  "--upstream",
  "--baseline",
  "--write-baseline",
]);

// Boolean flags consume nothing. Listed separately so `--json=true` stays accepted while an
// unknown key can never be mistaken for one of these.
const BOOLEAN_FLAGS = new Set(["--help", "--version", "--json", "--fail-on-new-miss", "--price"]);

// Fail closed: an option key outside the two sets above is an unknown option, never a silently
// ignored token. A one-character typo is how a documented flag becomes a no-op — `--rate
// /tmp/x10.json` parses as "unknown key, use the built-in table", turning a 10x pricing input into
// the default table with no diagnostic, and `--jsn` prints prose into a pipeline that asked for
// JSON. Neither is detectable downstream, so the CLI refuses to run at all (stderr + exit 2).
const KNOWN_FLAGS = new Set<string>([...VALUE_FLAGS, ...BOOLEAN_FLAGS]);

// The other half of knowing a flag: parsing it is not reading it. `check --tokens-prefix 999999`
// used to price the same request as without the flag, `diff --model` and `price --baseline`
// parsed and vanished, and `rules --json` printed prose — every one of them accepted, none of
// them honoured. So a command declares the flags it reads, and anything outside that list is
// refused by name (exit 2), exactly as an unknown option is. One table, one rule: adding a flag
// to the parser is not enough to make it run — the command that honours it has to say so.
const GLOBAL_FLAGS = new Set(["--help", "--version"]);
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  check: [
    "--provider",
    "--model",
    "--rates",
    "--max-miss-multiple",
    "--calls",
    "--json",
    "--baseline",
    "--write-baseline",
    "--fail-on-new-miss",
  ],
  diff: ["--provider", "--json"],
  price: ["--provider", "--model", "--rates", "--tokens-prefix", "--tokens-total", "--calls", "--json"],
  usage: ["--provider", "--model", "--rates", "--price", "--calls", "--json"],
  gateway: ["--provider", "--port", "--upstream"],
  rules: [],
};

// Why a flag is refused, said in the terms of the command that was asked for it.
const FLAG_REASONS: Record<string, string> = {
  "--tokens-prefix": "price is the command that takes token counts",
  "--tokens-total": "price is the command that takes token counts",
  "--port": "gateway is the only command that listens",
  "--upstream": "gateway is the only command that proxies upstream",
  "--baseline": "a baseline records check findings",
  "--write-baseline": "a baseline records check findings",
  "--fail-on-new-miss": "a baseline gates check findings",
  "--max-miss-multiple": "only check gates a miss multiple",
  "--calls": "there is no priced figure here to extrapolate",
  "--price": "usage is the only command that reads provider usage rows",
  "--model": "this command prices nothing",
  "--rates": "this command prices nothing",
  "--provider": "this command reads no payload a provider could shape",
  "--json": "this command has no machine-readable form",
};

/**
 * First flag this command would accept and then ignore, or null when every one is read.
 * An unknown command returns null: it is reported as unknown, and a flag complaint would
 * hide the real problem.
 */
function refusedFlag(command: string, flags: Map<string, string | true>): string | null {
  const allowed = COMMAND_FLAGS[command];
  if (allowed === undefined) return null;
  const honoured = new Set(allowed);
  for (const name of flags.keys()) {
    if (GLOBAL_FLAGS.has(name) || honoured.has(name)) continue;
    return `${name} is not valid on ${command} — ${FLAG_REASONS[name] ?? "no code path on this command reads it"}`;
  }
  return null;
}

function parseArgs(argv: string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  let command = "";
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (token.startsWith("--")) {
      const [name, inline] = token.split("=", 2) as [string, string | undefined];
      if (!KNOWN_FLAGS.has(name)) {
        throw new IngestError(`unknown option "${name}"`);
      }
      if (inline !== undefined) {
        flags.set(name, inline);
      } else if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new IngestError(`flag ${name} needs a value`);
        }
        flags.set(name, next);
        i += 1;
      } else {
        flags.set(name, true);
      }
      continue;
    }
    // The same hole in single-dash clothing: `-j` (a typo for --json) used to fall through as a
    // positional and be discarded. A lone "-" stays a legal filename (stdin-style), anything longer
    // that begins with a dash is an option, and an option that is not on the list is a refusal.
    if (token.length > 1 && token.startsWith("-")) {
      throw new IngestError(`unknown option "${token}"`);
    }
    if (!command) {
      command = token;
    } else {
      positionals.push(token);
    }
  }
  return { command: command || "check", positionals, flags };
}

function readPayloads(file: string): Json[] {
  const target = path.resolve(file);
  let raw: string;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch {
    throw new IngestError(`cannot read ${file}`);
  }
  try {
    return [JSON.parse(raw.replace(/^\uFEFF/, "")) as Json];
  } catch {
    // JSONL: one JSON value per non-empty line.
  }
  const values: Json[] = [];
  const lines = raw.split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.replace(/^\uFEFF/, "").trim();
    if (!trimmed) return;
    try {
      values.push(JSON.parse(trimmed) as Json);
    } catch {
      const bomHint = index === 0 && raw.startsWith("\uFEFF") ? " (file starts with a UTF-8 BOM)" : "";
      throw new IngestError(`${file}:${index + 1}: neither a JSON document nor a JSONL line${bomHint}`);
    }
  });
  if (values.length === 0) throw new IngestError(`${file}: empty`);
  return values;
}

function contextAround(text: string, offset: number, radius = 44): string {
  // `offset` is a UTF-8 byte index; slice by bytes so a multi-byte character is
  // never cut in half and the window still lines up with the offset printed.
  return byteSlice(text, Math.max(0, offset - radius), offset + radius).replace(/\n/g, "\\n");
}

function sharedCachedBlocks(a: Ingested, b: Ingested): number {
  let total = 0;
  const limit = Math.min(a.cachedBlockTexts.length, b.cachedBlockTexts.length);
  for (let index = 0; index < limit; index += 1) {
    const left = a.cachedBlockTexts[index];
    if (left === b.cachedBlockTexts[index] && left !== undefined) {
      total += Buffer.byteLength(left, "utf8");
    } else {
      break;
    }
  }
  return total;
}

/**
 * Byte start of the newest turn in A — the first byte the user is *expected* to
 * change on the next call. Everything above it is prefix they meant to keep.
 */
function newestTurnStart(a: Ingested): number | null {
  const record = a.prompt;
  if (!Array.isArray(record.messages) || record.messages.length === 0) return null;
  const lastPath = `messages[${record.messages.length - 1}]`;
  let start: number | null = null;
  for (const span of a.canonical.spans) {
    if (span.path === lastPath || span.path.startsWith(`${lastPath}.`)) {
      if (start === null || span.start < start) start = span.start;
    }
  }
  return start;
}

/** True when the divergence lands above the newest turn: a stable prefix rotted. */
function rottedAboveNewestTurn(a: Ingested, offset: number | null): boolean {
  if (offset === null) return false;
  const start = newestTurnStart(a);
  if (start === null) return false;
  return offset < start;
}

/** Span paths the divergence cuts through — a string or object that is only partly shared. */
function straddlingPaths(a: Ingested, offset: number | null): string[] {
  if (offset === null) return [];
  return a.canonical.spans
    .filter((span) => span.start < offset && offset < span.end)
    .map((span) => span.path);
}

interface CompareOptions {
  provider: Provider;
  model?: string;
  ratesFile?: string;
  maxMissMultiple: number;
  calls: number;
  json: boolean;
}

function comparePair(fileA: string, payloadA: Json, fileB: string, payloadB: Json, options: CompareOptions): { ctx: ReportContext; exitCode: number } {
  const table = loadRates(options.ratesFile);
  const resolved = resolveRate(table, options.provider, options.model);
  const cacheMode = resolved.provider.cache_mode;

  const a = ingest(payloadA, options.provider, fileA);
  const b = ingest(payloadB, options.provider, fileB);

  const offset = firstDivergence(a.canonical.bytes, b.canonical.bytes);
  // Structural diff over the SAME region as the bytes: response-side siblings
  // (`usage`, `id`, `created`) are not prompt changes and must not appear here.
  const changes = diffJson(a.prompt, b.prompt);

  // For an implicit-prefix provider there is no breakpoint to violate: the cached
  // region *is* the shared byte prefix, so it is derived from spans, not from paths.
  let regionA = a;
  let sharedBytes = b.cachedBytes;
  let regionTruncated = false;
  const notes: string[] = ["token counts are estimated as canonical bytes / 4; cacheproof ships no tokeniser"];
  if (options.model && options.model !== resolved.model) {
    notes.push(
      `model "${options.model}" priced with the "${resolved.model}" row` +
        (resolved.rate.model_version ? ` (vendor version ${resolved.rate.model_version})` : ""),
    );
  }

  if (cacheMode === "implicit") {
    const shared = offset ?? b.canonical.bytes.length;
    const straddling = straddlingPaths(a, offset);

    // An implicit provider declares no breakpoint, so "is this cached?" has to be
    // decided from bytes: a divergence above the newest turn means the stable
    // prefix rotted; a divergence inside the newest turn is new content, which
    // costs a miss by design and is not a defect. That distinction is what
    // separates a healthy append from a silent cache kill (F4, F5).
    //
    // Additions are never a breach: a path that did not exist in A cannot have been
    // cached, so an append-only turn is clean by construction — no byte-prefix
    // arithmetic, which sort_keys() breaks anyway (`messages` sorts before
    // `system`, so appending truncates the document prefix at byte 105 while the
    // cached block is 100% intact).
    const additionsOnly = changes.length > 0 && changes.every((change) => change.kind === "array-item-added");
    regionTruncated = !additionsOnly && rottedAboveNewestTurn(a, offset);

    // Only a rotted prefix claims paths: the spans the divergence cuts through.
    // Claiming "every span that ends before the offset" instead let the `messages`
    // container stand in for the whole array, so an appended turn read as a change
    // inside the cached region.
    const claimed = regionTruncated ? straddling : [];
    regionA = { ...a, cachedPaths: claimed, cachedBytes: shared };
    sharedBytes = shared;
    const floor = resolved.provider.implicit_prefix_min_tokens ?? 0;
    if (floor > 0 && estimateTokens(shared) < floor) {
      notes.push(
        `shared prefix ~${estimateTokens(shared)} tok is below ${options.provider}'s ${floor}-token minimum: ` +
          `no cache hit was possible even with an intact prefix`,
      );
    }
  } else {
    sharedBytes = isInCachedRegion(changes[0]?.path ?? "", regionA.cachedPaths)
      ? sharedCachedBlocks(a, b)
      : b.cachedBytes;
    if (offset === null) sharedBytes = b.cachedBytes;
  }

  const classification = classify(regionA, b, changes, { regionTruncated });

  // A change wholly inside the final message under an implicit prefix is not a
  // broken cache: every shared byte above it still hits. It is not "clean" in a
  // reader's sense either — the request changed — so it gets its own named
  // verdict instead of CLEAN sitting under a shared figure smaller than the
  // prompt (F2). Appends stay CLEAN: a growing chat is the healthy shape and
  // must not warn (F4/F5), so only non-addition changes qualify.
  //
  // `some`, not `every`: editing the final message and then continuing the
  // conversation (one appended turn) is the same in-place edit with new content
  // after it — the append does not undo what the reader needs to see. The
  // `!classification.inCachedRegion` guard above already keeps a change in the
  // cached region BROKEN, so a mixed pair cannot swallow real prefix rot.
  const lastMessagePath =
    Array.isArray(a.prompt.messages) && a.prompt.messages.length > 0
      ? `messages[${a.prompt.messages.length - 1}]`
      : null;
  const inFinalMessage = (change: Change): boolean =>
    lastMessagePath !== null &&
    (change.path === lastMessagePath ||
      change.path.startsWith(`${lastMessagePath}.`) ||
      change.path.startsWith(`${lastMessagePath}[`));
  const changedAfterCachedRegionOffset =
    cacheMode === "implicit" &&
    !classification.inCachedRegion &&
    offset !== null &&
    changes.length > 0 &&
    changes.some(inFinalMessage)
      ? offset
      : null;

  const prefixBytes = cacheMode === "implicit" ? sharedBytes : b.cachedBytes;
  const priceInput: PriceInput = {
    prefixTokens: estimateTokens(prefixBytes),
    totalTokens: estimateTokens(b.canonical.bytes.length),
  };
  const price = computePrice(priceInput, resolved.rate, cacheMode);

  const broken = classification.inCachedRegion;
  // A provider-reported miss cannot be priced from bytes (the pricer reads no
  // usage yet), so --max-miss-multiple cannot excuse it: the provider's own
  // number is the evidence, and the run fails on it.
  const providerReportedMiss = classification.rule === "provider-reported-miss";
  const overGate = broken && (providerReportedMiss || price.multiple > options.maxMissMultiple);
  const exitCode = overGate ? 1 : 0;

  if (broken && !overGate) {
    notes.push(
      `the cached prefix broke but the miss multiple (${price.multiple.toFixed(2)}x) is within ` +
        `--max-miss-multiple ${options.maxMissMultiple.toFixed(2)}: allowed by the gate, still worth fixing`,
    );
  }
  if (providerReportedMiss) {
    notes.push(
      "the provider reported this miss, so the run fails regardless of --max-miss-multiple; " +
        "the cost of a provider-reported miss is not priced from usage yet",
    );
  }
  if (cacheMode === "explicit" && price.prefixTokens === 0) {
    notes.push("cached prefix is empty — nothing was cacheable in this request");
  }

  const ctx: ReportContext = {
    version: VERSION,
    provider: options.provider,
    model: resolved.model,
    rates: table,
    aBytes: a.canonical.bytes.length,
    bBytes: b.canonical.bytes.length,
    cachedBytesA: a.cachedBytes,
    cachedBytesB: b.cachedBytes,
    sharedBytes,
    regionBasis: cacheMode === "implicit" ? "shared_prefix" : "cached_blocks",
    breakpointPath: cacheMode === "explicit" ? a.breakpointPath : undefined,
    offset,
    contextA: offset === null ? "" : contextAround(a.canonical.text, offset),
    contextB: offset === null ? "" : contextAround(b.canonical.text, offset),
    classification,
    changes,
    changedAfterCachedRegionOffset,
    price,
    maxMissMultiple: options.maxMissMultiple,
    calls: options.calls,
    notes,
    clean: !broken,
    exitCode,
  };

  return { ctx, exitCode };
}

function explainRules(): string {
  // Interpolate the constant: a standalone version literal in this banner drifted once already (F1).
  const lines = [`cacheproof ${VERSION} — rule ids`, ""];
  // RULE_IDS is the single source of truth: the help line and this listing are
  // both derived from its length, so a seventh rule cannot leave stale prose (F3).
  for (const id of RULE_IDS) {
    lines.push(`  ${id}`);
    lines.push(`      ${RULE_DESCRIPTIONS[id]}`);
  }
  lines.push("");
  lines.push("Exit codes: 0 clean · 1 broken prefix over the gate · 2 cannot decide");
  return `${lines.join("\n")}\n`;
}

const HELP = `cacheproof ${VERSION} — find the byte that killed your prompt cache, and what it cost.

Usage
  cacheproof check <a.json> <b.json> [options]   compare two captured requests and gate
  cacheproof check <run.jsonl> [options]         compare consecutive requests in a run
  cacheproof diff  <a.json> <b.json> [options]   offset + structural changes, no gate
  cacheproof price --tokens-prefix N --tokens-total M --provider P --model M [options]
  cacheproof usage <response.json> [more.json ...] [--price --provider P] [--model M] [--rates F] [--json]
  cacheproof rules                               list all ${RULE_IDS.length} rule ids
  cacheproof gateway [--port N] [--upstream URL] [--provider P]   local caching proxy

Options
  --provider anthropic|openai|deepseek   default anthropic (required for usage --price)
  --model <name>                         default: the provider's default in rates.json
                                         (on usage --price it overrides the payload's reported model)
  --rates <file>                         replace the rate table (data, not code)
  --max-miss-multiple <n>                default 1.0; exit 1 when the miss multiple exceeds it
  --calls <n>                            also show the extrapolated PREFILL cost
                                         (on usage --price: the priced bill at n calls,
                                         all five token classes, one capture's shape)
  --price                                price provider usage rows using rates.json (requires --provider)
  --json                                 machine-readable output
  --write-baseline <file>                record this run's findings as the known set
  --baseline <file>                      compare this run against a recorded baseline
  --fail-on-new-miss                     with --baseline: exit 1 only for a finding the
                                         baseline has never seen, never for a known one
  --port <n>                             gateway: port to listen on (default 8320)
  --upstream <url>                       gateway: upstream base URL (default https://api.openai.com)

On price, the miss/hit multiple is withheld unless both --provider and --model are given
(the provider default is a convention, not a measurement). An unknown option is refused (exit 2)
and named on stderr, never ignored: a misspelled key must not silently change the output, the
price or the gate. A flag the command does not read is refused the same way — no option is
accepted and then dropped.

Exit codes
  0 clean   1 broken cached prefix over the gate   2 cannot decide (bad input / incomparable)

  With --baseline and --fail-on-new-miss the gate changes shape: a finding already recorded in the
  baseline exits 0 even when it exceeds --max-miss-multiple, and only a finding the baseline has never
  seen exits 1. Exit 2 is unchanged. Without --fail-on-new-miss the baseline is informational and cannot
  loosen the gate.

Nothing leaves your machine: no network, no keys, no telemetry.`;

function main(argv: string[]): number {
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`cacheproof: ${(error as Error).message}\n`);
    return 2;
  }

  if (parsed.flags.has("--help") || parsed.command === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (parsed.flags.has("--version") || parsed.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  // A flag this command would parse and then never read is refused here, before any work:
  // the same refusal --price already gets on a non-usage command, applied to the whole table.
  const refused = refusedFlag(parsed.command, parsed.flags);
  if (refused !== null) {
    process.stderr.write(`cacheproof: ${refused}\n`);
    return 2;
  }
  if (parsed.command === "rules") {
    process.stdout.write(explainRules());
    return 0;
  }

  if (parsed.command === "gateway") {
    const portFlag = parsed.flags.get("--port");
    const port = typeof portFlag === "string" ? parseInt(portFlag, 10) : 8320;
    if (isNaN(port) || port <= 0 || port > 65535) {
      process.stderr.write("cacheproof: --port must be a valid port number (1-65535)\n");
      return 2;
    }
    const upstreamFlag = parsed.flags.get("--upstream");
    const upstreamUrl = typeof upstreamFlag === "string" ? upstreamFlag : "https://api.openai.com";
    const providerFlag = parsed.flags.get("--provider");
    const targetProvider = typeof providerFlag === "string" ? providerFlag : "openai";

    const server = createGatewayServer({
      port,
      upstreamUrl,
      targetProvider,
    });

    server.listen(port, "127.0.0.1", () => {
      process.stdout.write(
        `[cacheproof-gateway] v${VERSION} listening on http://127.0.0.1:${port} -> ${upstreamUrl} (${targetProvider})\n`
      );
    });

    return 0;
  }

  const providerFlag = parsed.flags.get("--provider");
  const provider = (typeof providerFlag === "string" ? providerFlag : "anthropic") as Provider;
  if (!PROVIDERS.includes(provider)) {
    process.stderr.write(`cacheproof: unknown provider "${String(providerFlag)}" (${PROVIDERS.join(", ")})\n`);
    return 2;
  }
  const json = parsed.flags.has("--json");
  // A flag accepted and then ignored is a documented flag that does nothing: --price prices a
  // provider usage payload, so on any other command it is an error, not a no-op.
  if (parsed.flags.has("--price") && parsed.command !== "usage") {
    process.stderr.write(
      `cacheproof: --price is only valid on usage, not ${parsed.command ?? "(no command)"}\n`,
    );
    return 2;
  }
  const modelFlag = parsed.flags.get("--model");
  const ratesFlag = parsed.flags.get("--rates");
  const gateFlag = parsed.flags.get("--max-miss-multiple");
  const callsFlag = parsed.flags.get("--calls");

  const maxMissMultiple = typeof gateFlag === "string" ? Number(gateFlag) : 1.0;
  if (!Number.isFinite(maxMissMultiple) || maxMissMultiple < 1) {
    process.stderr.write("cacheproof: --max-miss-multiple must be a number >= 1\n");
    return 2;
  }
  const calls = typeof callsFlag === "string" ? Number(callsFlag) : 1;
  if (!Number.isFinite(calls) || calls < 1) {
    process.stderr.write("cacheproof: --calls must be a number >= 1\n");
    return 2;
  }

  const options: CompareOptions = {
    provider,
    model: typeof modelFlag === "string" ? modelFlag : undefined,
    ratesFile: typeof ratesFlag === "string" ? ratesFlag : undefined,
    maxMissMultiple,
    calls,
    json,
  };

  try {
    if (parsed.command === "price") {
      const table = loadRates(options.ratesFile);
      const resolved = resolveRate(table, provider, options.model);
      const prefixFlag = parsed.flags.get("--tokens-prefix");
      const totalFlag = parsed.flags.get("--tokens-total");
      const prefixTokens = Number(prefixFlag);
      const totalTokens = Number(totalFlag);
      if (!Number.isFinite(prefixTokens) || !Number.isFinite(totalTokens)) {
        process.stderr.write("cacheproof: price needs --tokens-prefix and --tokens-total\n");
        return 2;
      }
      if (totalTokens < prefixTokens) {
        process.stderr.write("cacheproof: --tokens-total must be >= --tokens-prefix\n");
        return 2;
      }
      const price = computePrice(
        { prefixTokens, totalTokens },
        resolved.rate,
        resolved.provider.cache_mode,
      );
      const bothNamed = typeof providerFlag === "string" && typeof modelFlag === "string";
      const reproduceParts = [
        "cacheproof",
        "price",
        "--provider",
        provider,
        "--model",
        options.model ?? resolved.model,
        "--tokens-prefix",
        String(price.prefixTokens),
        "--tokens-total",
        String(price.totalTokens),
      ];
      if (options.ratesFile) reproduceParts.push("--rates", options.ratesFile);
      if (calls > 1) reproduceParts.push("--calls", String(calls));
      const invocation = reproduceParts.join(" ");
      const withheldReason = bothNamed
        ? null
        : `withheld — name --provider and --model; the default (${provider}/${resolved.model}) is a different claim`;

      if (json) {
        process.stdout.write(`${JSON.stringify(
            {
              tool: "cacheproof",
              version: VERSION,
              provider,
              model: resolved.model,
              model_requested: options.model ?? null,
              model_version: resolved.rate.model_version ?? null,
              ...price,
              multiple: bothNamed ? price.multiple : null,
              ...(withheldReason ? { multiple_withheld: withheldReason } : {}),
              invocation,
              calls,
              // Same scoped block `check` emits, from the same builder: this
              // document is a calculation rather than a comparison, but a figure
              // that names its boundary must be named identically in both.
              prefill: prefillScope(calls, price.hitCost, price.missCost),
            },
            null,
            2,
          )}\n`);
      } else {
        process.stdout.write(
          `cacheproof ${VERSION} — ${table.display ?? `pricing as of ${table.as_of}`}\n` +
            `${provider} / ${resolved.model}` +
            (options.model && options.model !== resolved.model
              ? `  (resolved from "${options.model}")`
              : "") +
            `\n\n` +
            `prefix ${price.prefixTokens} tok · tail ${price.tailTokens} tok · total ${price.totalTokens} tok\n` +
            `miss ${price.missCost.toFixed(8)} USD · hit ${price.hitCost.toFixed(8)} USD` +
            (bothNamed ? ` · ${price.multiple.toFixed(4)}x\n` : `\nmultiple  ${withheldReason}\n`) +
            // --calls is documented on this command, so it must actually print
            // something: a flag that is advertised and then silent is the same
            // defect as a gate that fails to gate.
            (calls > 1 ? `${prefillLine(calls, price.hitCost, price.missCost)}\n${OMIT_LINE}\n` : "") +
            `reproduce  ${invocation}\n`,
        );
      }
      return 0;
    }

    if (parsed.command === "usage") {
      if (parsed.positionals.length === 0) {
        process.stderr.write("cacheproof: usage needs at least one response JSON file\n");
        return 2;
      }
      // A flag this command cannot honour is refused here, never accepted and then ignored —
      // the same rule --price follows on every other command. Before this, `usage f.json
      // --baseline b.json` exited 0 having read nothing, and `usage --price --calls N`
      // printed no bill at all: the flag was advertised in --help and silently dropped.
      const unhonouredOnUsage: Array<[string, string]> = [
        ["--max-miss-multiple", "the gate applies to check's miss multiple; a usage report is not a verdict"],
        ["--baseline", "a baseline records check findings"],
        ["--write-baseline", "a baseline records check findings"],
        ["--fail-on-new-miss", "a baseline records check findings"],
      ];
      for (const [flag, why] of unhonouredOnUsage) {
        if (parsed.flags.has(flag)) {
          process.stderr.write(`cacheproof: ${flag} is not valid on usage — ${why}\n`);
          return 2;
        }
      }
      if (typeof callsFlag === "string" && !parsed.flags.has("--price")) {
        process.stderr.write(
          "cacheproof: --calls needs --price on usage — an unpriced usage report has no cost to extrapolate\n",
        );
        return 2;
      }
      // --provider/--model/--rates describe a bill. Without --price the report is read from the
      // payload's own numbers, so naming a provider would change nothing — and a caller who
      // passes them plainly expects a priced run. Refuse, never accept-and-ignore.
      if (!parsed.flags.has("--price")) {
        for (const flag of ["--provider", "--model", "--rates"]) {
          if (parsed.flags.has(flag)) {
            process.stderr.write(
              `cacheproof: ${flag} needs --price on usage — an unpriced usage report is read from the payload, not priced\n`,
            );
            return 2;
          }
        }
      }
      if (parsed.flags.has("--price")) {
        if (typeof providerFlag !== "string") {
          process.stderr.write(
            "cacheproof: usage --price needs --provider (the rate table is keyed by provider; it cannot be inferred from a usage shape)\n",
          );
          return 2;
        }
        const table = loadRates(options.ratesFile);
        // One captured call, one bill: multiplying each of N different captures by the same
        // call count would be a figure about a shape no single payload has, so refuse it.
        if (calls > 1 && parsed.positionals.length > 1) {
          process.stderr.write(
            "cacheproof: --calls extrapolates one captured call; pass a single file\n",
          );
          return 2;
        }
        const priced = priceUsageFiles(parsed.positionals, {
          provider,
          model: options.model,
          ratesFile: options.ratesFile,
          table,
          calls,
        });
        const mismatches = priced.filter((p) => p.report.reconciliation.status === "mismatch");
        if (json) {
          const toJsonItem = (p: (typeof priced)[number]) => ({
            ...p.report,
            pricing: p.pricing,
          });
          const doc =
            priced.length === 1
              ? { tool: "cacheproof", version: VERSION, ...toJsonItem(priced[0]!) }
              : { tool: "cacheproof", version: VERSION, files: priced.map(toJsonItem) };
          process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
        } else {
          const header = `cacheproof ${VERSION} — provider usage, priced`;
          const showAttribution = priced.length >= 2;
          const body = priced.map((p) => renderPricedUsageHuman(p, showAttribution)).join("\n\n");
          process.stdout.write(`${header}\n\n${body}\n`);
        }
        if (mismatches.length > 0) {
          for (const m of mismatches) {
            process.stderr.write(
              `cacheproof: MISMATCH in ${m.report.file}: ${m.report.reconciliation.detail}\n`,
            );
          }
          return 1;
        }
        return 0;
      }
      // Validate all files before printing anything so a bad second file never leaves partial stdout.
      const reports = parsed.positionals.map((file) => inspectUsageFile(file));
      const mismatches = reports.filter((r) => r.reconciliation.status === "mismatch");
      if (json) {
        const doc =
          reports.length === 1
            ? { tool: "cacheproof", version: VERSION, ...reports[0] }
            : { tool: "cacheproof", version: VERSION, files: reports };
        process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
      } else {
        const header = `cacheproof ${VERSION} — provider usage (no pricing)`;
        const body = reports.map((r) => renderUsageHuman(r)).join("\n\n");
        process.stdout.write(`${header}\n\n${body}\n`);
      }
      if (mismatches.length > 0) {
        for (const m of mismatches) {
          process.stderr.write(
            `cacheproof: MISMATCH in ${m.file}: ${m.reconciliation.detail}\n`,
          );
        }
        return 1;
      }
      return 0;
    }

    if (parsed.command !== "check" && parsed.command !== "diff") {
      process.stderr.write(`cacheproof: unknown command "${parsed.command}" (see --help)\n`);
      return 2;
    }

    // Baselines belong to `check`: `diff` has no gate to affect.
    const baselineFlag = parsed.flags.get("--baseline");
    const writeBaselineFlag = parsed.flags.get("--write-baseline");
    const failOnNewMiss = parsed.flags.has("--fail-on-new-miss");
    const baselineFile = typeof baselineFlag === "string" ? baselineFlag : undefined;
    const writeBaselineFile = typeof writeBaselineFlag === "string" ? writeBaselineFlag : undefined;

    if (baselineFile !== undefined && writeBaselineFile !== undefined) {
      process.stderr.write(
        "cacheproof: --baseline and --write-baseline do not combine; write one run, then gate against it\n",
      );
      return 2;
    }
    if ((baselineFile !== undefined || writeBaselineFile !== undefined) && parsed.command !== "check") {
      process.stderr.write(`cacheproof: --baseline is only valid on check, not ${parsed.command}\n`);
      return 2;
    }
    if (failOnNewMiss && baselineFile === undefined) {
      process.stderr.write(
        "cacheproof: --fail-on-new-miss needs --baseline <file> — there is nothing to compare a run against\n",
      );
      return 2;
    }
    if (writeBaselineFile !== undefined && failOnNewMiss) {
      process.stderr.write(
        "cacheproof: --write-baseline records findings, it does not gate; drop --fail-on-new-miss\n",
      );
      return 2;
    }

    let baseline: BaselineFile | undefined;
    if (baselineFile !== undefined) baseline = loadBaseline(baselineFile);

    const [first, second] = parsed.positionals;
    if (!first) {
      process.stderr.write(`cacheproof: ${parsed.command} needs at least one file\n`);
      return 2;
    }

    const pairs: Array<[string, Json, string, Json]> = [];
    if (second) {
      const left = readPayloads(first);
      const right = readPayloads(second);
      if (left.length !== 1 || right.length !== 1) {
        process.stderr.write("cacheproof: when two files are given, each must hold exactly one JSON request\n");
        return 2;
      }
      pairs.push([first, left[0] as Json, second, right[0] as Json]);
    } else {
      const run = readPayloads(first);
      if (run.length < 2) {
        process.stderr.write(`cacheproof: ${first} holds a single request; pass the next request as a second file\n`);
        return 2;
      }
      for (let index = 0; index < run.length - 1; index += 1) {
        pairs.push([
          `${first}#${index + 1}`,
          run[index] as Json,
          `${first}#${index + 2}`,
          run[index + 1] as Json,
        ]);
      }
    }

    let worstExit = 0;
    const rendered: string[] = [];
    const recorded: BaselineEntry[] = [];
    for (const [fileA, payloadA, fileB, payloadB] of pairs) {
      const { ctx, exitCode } = comparePair(fileA, payloadA, fileB, payloadB, options);
      let pairExit = exitCode;

      const entry = buildEntry(ctx.classification);
      if (writeBaselineFile !== undefined) {
        if (entry) recorded.push(entry);
      } else if (baseline !== undefined) {
        const status = compareEntry(entry, baseline);
        ctx.baseline = { file: baselineFile as string, status, key: entry ? entry.key : null };
        if (entry && status === "known" && shapeDrifted(entry, baseline)) {
          ctx.notes.push(
            `baseline: the recorded value shape differs from this run (${entry.shapes.join(",")}); ` +
              `same rule at the same path, so it is still known — not a new miss`,
          );
        }
        // A known finding cannot fail the run: that is the whole point of a
        // baseline. Only a finding the baseline has never seen exits 1.
        if (failOnNewMiss) pairExit = status === "new" ? 1 : 0;
      }

      worstExit = Math.max(worstExit, pairExit);
      if (parsed.command === "diff") {
        if (json) {
          rendered.push(
            JSON.stringify(
              {
                tool: "cacheproof",
                version: VERSION,
                a: fileA,
                b: fileB,
                offset: ctx.offset,
                clean: ctx.clean,
                changes: ctx.changes.map((change: Change) => ({
                  path: change.path,
                  kind: change.kind,
                  index: change.index ?? null,
                })),
              },
              null,
              2,
            ),
          );
        } else {
          const lines = [
            `${fileA} vs ${fileB}`,
            `first divergence: ${ctx.offset === null ? "none" : `byte ${ctx.offset}`}`,
            ...ctx.changes.map((change: Change) => `  ${change.kind.padEnd(18)} ${change.path}`),
          ];
          rendered.push(lines.join("\n"));
        }
      } else {
        rendered.push(json ? renderJson(ctx).trimEnd() : renderHuman(ctx).trimEnd());
      }
    }

    process.stdout.write(`${rendered.join(parsed.command === "check" && !json ? "\n\n" : "\n")}\n`);

    if (writeBaselineFile !== undefined) {
      const written = writeBaseline(writeBaselineFile, recorded);
      const count = Object.keys(written.findings).length;
      process.stderr.write(
        `cacheproof: wrote ${count} finding${count === 1 ? "" : "s"} to ${writeBaselineFile} — ` +
          `gate a later run with --baseline ${writeBaselineFile} --fail-on-new-miss\n`,
      );
      return 0;
    }

    return parsed.command === "diff" ? 0 : worstExit;
  } catch (error) {
    if (
      error instanceof IngestError ||
      error instanceof RateError ||
      error instanceof BaselineError ||
      error instanceof UsageError
    ) {
      process.stderr.write(`cacheproof: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

/**
 * A reader that closes the pipe early (`| head -1`, `| true`, `grep -q`, or a CI
 * step whose consumer dies) makes the next write raise EPIPE. That is the
 * consumer's choice, not a failure of this run: exit 0 with nothing on stderr
 * instead of a stack trace. Anything that is NOT EPIPE is rethrown, never
 * swallowed — a real stream fault must still be visible (F2).
 */
function guardStreams(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error && error.code === "EPIPE") {
        process.exit(0);
      }
      throw error;
    });
  }
}

if (require.main === module) {
  guardStreams();
  process.exitCode = main(process.argv.slice(2));
}

export { main };
// Exported so the suite can grade the parser against the commands: every declared flag must be
// read by a command that honours it, and every honoured flag must appear as a read.
export { BOOLEAN_FLAGS, COMMAND_FLAGS, GLOBAL_FLAGS, KNOWN_FLAGS, VALUE_FLAGS };
