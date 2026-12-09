import { Change } from "./diff";
import { Classification, RULE_DESCRIPTIONS } from "./classify";
import { Price, RateTable, WritePricing, formatMultiple, formatUsd } from "./price";
import { Provider } from "./ingest";
import { RateBasis } from "./basis";

/**
 * Printed wherever an extrapolated figure appears. Output tokens are never
 * priced, so the figure is prefill only; saying so is the difference between a
 * scoped number and a number that gets quoted as monthly spend.
 */
export const OMIT_LINE =
  "  output tokens are not included — a captured request carries no completion, " +
  "so any output figure would rest on an assumption we did not measure";

export interface PrefillScope {
  calls: number;
  hit_cost_usd: number;
  miss_cost_usd: number;
  includes_output_tokens: false;
  scope: string;
}

/**
 * The scoped prefill block, built in one place. `check` and `price` emit
 * different documents — one describes a comparison, the other a calculation —
 * but a figure that names its boundary must be named the same way in both, or
 * the reader learns the vocabulary twice and trusts it once.
 */
export function prefillScope(calls: number, hitCost: number, missCost: number): PrefillScope {
  return {
    calls,
    hit_cost_usd: hitCost * calls,
    miss_cost_usd: missCost * calls,
    includes_output_tokens: false,
    scope: "prefill only — a captured request carries no completion, so output cost is not computed",
  };
}

/** The human line, so both commands print the same noun and the same omission. */
export function prefillLine(calls: number, hitCost: number, missCost: number): string {
  return (
    `  prefill cost at ${calls} calls: ${formatUsd(hitCost * calls)} with the cache vs ` +
    `${formatUsd(missCost * calls)} without`
  );
}

/**
 * The whole-call bill, when the capture reports its completion. `prefill` stays
 * exactly what it was — a downstream consumer reads it — so this is a SECOND
 * figure beside it, never a replacement: prefill is the cached-prefix number the
 * pair exists to produce, and the bill is prefill plus the output the provider
 * itself counted.
 */
export interface BillScope {
  calls: number;
  /** Prefill + the captured completion, per call, at each arm. */
  hit_cost_usd: number;
  miss_cost_usd: number;
  output_tokens_per_call: number;
  /** Where the count came from, e.g. `usage.completion_tokens`. */
  output_tokens_path: string;
  output_rate_per_mtok: number;
  /** The row column the output leg was billed from: `output_per_mtok` or `offpeak_output_per_mtok`. */
  output_rate_field: string;
  /** The basis this bill — prefill legs AND output leg — was priced on. One run, one basis. */
  basis: RateBasis;
  includes_output_tokens: true;
  scope: string;
}

export function billScope(
  calls: number,
  hitCost: number,
  missCost: number,
  outputTokensPerCall: number,
  outputTokensPath: string,
  outputRatePerMtok: number,
  outputRateField: string,
  basis: RateBasis,
): BillScope {
  const outputCost = (outputTokensPerCall * outputRatePerMtok) / 1_000_000;
  return {
    calls,
    hit_cost_usd: (hitCost + outputCost) * calls,
    miss_cost_usd: (missCost + outputCost) * calls,
    output_tokens_per_call: outputTokensPerCall,
    output_tokens_path: outputTokensPath,
    output_rate_per_mtok: outputRatePerMtok,
    output_rate_field: outputRateField,
    basis,
    includes_output_tokens: true,
    scope:
      "whole call — the prefill figure plus the provider-reported completion, " +
      `priced at ${outputRateField} on the ${basis} basis; nothing here is estimated from bytes`,
  };
}

/** The bill figure, named as a bill. */
export function billLine(bill: BillScope): string {
  return (
    `  bill at ${bill.calls} calls: ${formatUsd(bill.hit_cost_usd)} with the cache vs ` +
    `${formatUsd(bill.miss_cost_usd)} without`
  );
}

/** The one line that tells a reader how the two figures relate. */
export function billRelationLine(bill: BillScope): string {
  return (
    `    the prefill figure above is the cached-prefix number this pair exists to produce; ` +
    `this bill adds ${bill.output_tokens_per_call} captured completion tok/call at ` +
    `${bill.output_rate_per_mtok} USD/Mtok (${bill.output_rate_field}, read from ${bill.output_tokens_path})`
  );
}

/**
 * The block under a --calls figure: the bill when the capture reports a
 * completion, and otherwise the omission plus the reason THERE IS NO BILL — one
 * line naming which evidence is missing. Silence here would read as "output is
 * zero", which is the defect this whole class exists to stop.
 */
export function appendBill(lines: string[], ctx: ReportContext): void {
  if (ctx.bill) {
    lines.push(billLine(ctx.bill));
    lines.push(billRelationLine(ctx.bill));
    return;
  }
  lines.push(OMIT_LINE);
  if (ctx.billWithheld) lines.push(`  no bill: ${ctx.billWithheld}`);
}

/**
 * Which cache-write rate the miss figure used, and why that one. The rate is an
 * input the capture either declares or does not: printing the choice turns the
 * assumption into a statement the reader can disagree with. `whenDefault` is the
 * caller's own sentence for WHY no TTL was read — a capture that declares none and
 * a subcommand that never reads a capture are different silences, not one.
 */
export function writeBasisLine(write: WritePricing | null, whenDefault: string): string | null {
  if (!write) return null;
  const why =
    write.ttl_source === "declared"
      ? `cache_control.ttl "${write.ttl}" declared at ${write.declared_at}`
      : whenDefault;
  return `write rate: ${write.ttl} — ${write.rate_per_mtok} USD/Mtok (${why})`;
}

export interface ReportContext {
  version: string;
  provider: Provider;
  model: string;
  rates: RateTable;
  aBytes: number;
  bBytes: number;
  cachedBytesA: number;
  cachedBytesB: number;
  sharedBytes: number;
  /**
   * What `sharedBytes` is a count OF (audit D5). Under an explicit breakpoint it is the bytes of the
   * cached blocks that A and B hold in common; under an implicit prefix there are no blocks, so it is
   * the shared byte prefix. One number, two objects — this field makes the object sayable instead of
   * inferable from the provider.
   */
  regionBasis: "cached_blocks" | "shared_prefix";
  breakpointPath?: string;
  offset: number | null;
  contextA: string;
  contextB: string;
  classification: Classification;
  changes: Change[];
  /**
   * First divergence byte when the prompt changed wholly inside the final message
   * under an implicit prefix. The request changed AFTER the cached region, which is
   * not a cache miss: the provider still reads every shared byte from its cache.
   * A CLEAN verdict here would say "nothing to see" beside a shared figure that is
   * less than the prompt (F2), so the verdict is named instead. Null otherwise.
   */
  changedAfterCachedRegionOffset: number | null;

  price: Price;
  /**
   * Which column of the rate row every figure in this report was priced from, and
   * the sentence that says why. Decided once per run from request B's `created`
   * (`selectRateBasis`), then applied to the prefill legs and the whole-call bill
   * together — a report that mixed bases could not be read.
   */
  basis: RateBasis;
  basisReason: string;
  /** B's `created`, when the capture carried one; null when nothing timed the call. */
  basisFromCreated: number | null;
  /**
   * Whether the human report says the basis out loud: true when a timestamp made
   * the choice or the row can price both bases. A peak-only row has nothing to
   * announce, and printing "peak" on every one of them would bury the lines that
   * matter (and rewrite transcripts that did not move).
   */
  basisPrinted: boolean;
  maxMissMultiple: number;
  calls: number;
  /** Whole-call bill for --calls N, when the capture reported its completion. */
  bill: BillScope | null;
  /** Why no bill is printed under --calls N; null when a bill is present or calls is 1. */
  billWithheld: string | null;
  notes: string[];
  /** Present only when --baseline was given: this finding's standing. */
  baseline?: { file: string; status: "clean" | "known" | "new"; key: string | null };
  clean: boolean;
  exitCode: number;
}

function human(bytes: number): string {
  return `${bytes} B`;
}

function truncate(value: string, limit = 120): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 1)}…`;
}

export function renderHuman(ctx: ReportContext): string {
  const lines: string[] = [];
  const pricingLine = ctx.rates.display ?? `Pricing as of ${ctx.rates.as_of}`;

  lines.push(`cacheproof ${ctx.version} — ${pricingLine}`);
  lines.push(`provider ${ctx.provider} · model ${ctx.model}${ctx.breakpointPath ? ` · breakpoint ${ctx.breakpointPath}` : " · implicit prefix"}`);
  lines.push("");
  lines.push(`request A  ${human(ctx.aBytes)} canonical · prompt region model+tools+system+messages (~${Math.round(ctx.aBytes / 4)} tokens, estimated)`);
  lines.push(`request B  ${human(ctx.bBytes)} canonical · prompt region model+tools+system+messages (~${Math.round(ctx.bBytes / 4)} tokens, estimated)`);
  const share = ctx.cachedBytesB > 0 ? (ctx.sharedBytes / ctx.cachedBytesB) * 100 : 0;
  const basisLine =
    ctx.regionBasis === "shared_prefix"
      ? `  region: implicit prefix — shared bytes are the common byte prefix, not blocks`
      : `  region: explicit breakpoint — shared bytes are cached blocks held in common`;
  lines.push(
    `cached prefix  A ${human(ctx.cachedBytesA)} · B ${human(ctx.cachedBytesB)} · shared ${human(ctx.sharedBytes)} (${share.toFixed(1)}%)`,
  );
  lines.push(basisLine);
  lines.push("");

  if (ctx.offset === null) {
    lines.push("first divergence: none — the requests are byte-identical in canonical form");
  } else {
    lines.push(`first divergence: byte ${ctx.offset} of the canonical serialisation`);
    lines.push(`  A …${truncate(ctx.contextA)}…`);
    lines.push(`  B …${truncate(ctx.contextB)}…`);
  }
  lines.push("");

  if (ctx.clean) {
    if (ctx.changedAfterCachedRegionOffset !== null) {
      lines.push(
        `verdict: CHANGED AFTER CACHED REGION — the cached prefix is intact; ` +
          `the request differs at byte ${ctx.changedAfterCachedRegionOffset} inside the final message (not a cache miss)`,
      );
    } else {
      lines.push("verdict: CLEAN — the cached prefix is intact");
    }
  } else {
    const rule = ctx.classification.rule ?? "unknown";
    if (ctx.classification.rule === "provider-reported-miss") {
      lines.push(`verdict: PROVIDER-REPORTED MISS — rule provider-reported-miss (${ctx.classification.confidence})`);
    } else {
      lines.push(`verdict: BROKEN PREFIX — rule ${rule} (${ctx.classification.confidence})`);
    }
    if (ctx.classification.rule) {
      lines.push(`  ${RULE_DESCRIPTIONS[ctx.classification.rule]}`);
    }
    for (const evidence of ctx.classification.evidence) {
      lines.push(`  evidence: ${evidence}`);
    }
  }
  if (ctx.changes.length > 0 && !ctx.clean) {
    const changedPaths = [...new Set(ctx.changes.map((change) => change.path))].slice(0, 8);
    lines.push(`  paths: ${changedPaths.join(", ")}`);
  }
  if (ctx.baseline) {
    const verdict =
      ctx.baseline.status === "clean"
        ? "no finding to compare — nothing broke the prefix"
        : ctx.baseline.status === "known"
          ? "KNOWN — recorded in the baseline, cannot fail the run"
          : "NEW — not in the baseline";
    lines.push(`baseline: ${verdict}  (${ctx.baseline.file})`);
    if (ctx.baseline.key) lines.push(`  key: ${ctx.baseline.key}`);
  }
  lines.push("");

  const p = ctx.price;
  const providerMiss = ctx.classification.rule === "provider-reported-miss";
  if (ctx.clean) {
    lines.push(
      `cost per request with the prefix intact: ${formatUsd(p.hitCost)}  ` +
        `(prefix ~${p.prefixTokens} tok · tail ~${p.tailTokens} tok)`,
    );
    lines.push(
      `  a broken prefix would cost ${formatUsd(p.missCost)} — ${formatMultiple(p.multiple)} more, ` +
        `with no error and no log line`,
    );
    if (ctx.calls > 1) {
      // "at N calls" read as a bill. It is a PREFILL bill: output is never priced,
      // and output is usually the larger half of one. Name the scope, then say what
      // is missing — a figure that names its boundary is worth more than one that
      // quietly absorbs an assumption.
      lines.push(prefillLine(ctx.calls, p.hitCost, p.missCost));
      appendBill(lines, ctx);
    }
  } else if (providerMiss) {
    // The bytes are identical, so a hit/miss multiple computed from them is 1.00x
    // and says nothing. The provider's number is the finding; the join that would
    // price it is separate work, and this line must not pretend otherwise.
    lines.push(
      `cost per request: not priced from usage — the provider reported the miss; ` +
        `byte estimate is ~${p.prefixTokens} tok of ~${p.totalTokens} tok (${formatUsd(p.hitCost)} at these rates)`,
    );
    if (ctx.calls > 1) {
      lines.push(OMIT_LINE);
    }
  } else {
    lines.push(
      `cost per request as measured (prefix broken): ${formatUsd(p.missCost)}  ` +
        `(prefix ~${p.prefixTokens} tok of ~${p.totalTokens} tok)`,
    );
    lines.push(
      `  with a live prefix it would be ${formatUsd(p.hitCost)} — ${formatMultiple(p.multiple)} less`,
    );
    if (ctx.calls > 1) {
      lines.push(
        `  prefill cost at ${ctx.calls} calls: ${formatUsd(p.missCost * ctx.calls)} vs ` +
          `${formatUsd(p.hitCost * ctx.calls)} ` +
          `(burning ${formatUsd((p.missCost - p.hitCost) * ctx.calls)})`,
      );
      appendBill(lines, ctx);
    }
  }
  // The write rate is a decision, not a detail: a 1h cache entry and a 5m one are
  // billed at different rates, and which one was used has to be readable from the
  // report rather than inferred from the provider's name. The rate BASIS is the
  // same kind of decision, one level up: every figure above came from one column
  // of the row, and when a timestamp chose between peak and off-peak — or when the
  // row could have been billed either way — the report says which. A peak-only row
  // prints nothing (there was no choice), which is also why the existing anthropic
  // transcripts stay byte-identical; `--json` always carries `basis` with its reason.
  if (ctx.basisPrinted) {
    // The two forms `usage` prints, verbatim: a timestamp reads as `basis off-peak:
    // created …`, an absence as `basis peak (no created timestamp in the payload)`.
    lines.push(
      ctx.basisFromCreated === null
        ? `basis  ${ctx.basis} (${ctx.basisReason})`
        : `basis  ${ctx.basis}: ${ctx.basisReason}`,
    );
  }
  const writeLine = writeBasisLine(
    p.write,
    "no cache_control.ttl on the cached blocks, so the 5m default is assumed",
  );
  if (writeLine) lines.push(writeLine);
  lines.push("");

  for (const note of ctx.notes) lines.push(`note: ${note}`);

  lines.push(`gate: --max-miss-multiple ${ctx.maxMissMultiple.toFixed(2)} → exit ${ctx.exitCode}`);
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJson(ctx: ReportContext): string {
  return `${JSON.stringify(
    {
      tool: "cacheproof",
      version: ctx.version,
      provider: ctx.provider,
      model: ctx.model,
      pricing: { as_of: ctx.rates.as_of, display: ctx.rates.display ?? null, sources: ctx.rates.sources ?? null },
      requests: {
        a: { canonical_bytes: ctx.aBytes, cached_bytes: ctx.cachedBytesA },
        b: { canonical_bytes: ctx.bBytes, cached_bytes: ctx.cachedBytesB },
        region_basis: ctx.regionBasis,
        cached_region_bytes: ctx.sharedBytes,
        // Deprecated alias, kept for one release: v0.1.0 shipped this key with two different senses
        // (audit D5). Same value as `cached_region_bytes`; `region_basis` says which object it counts.
        shared_bytes: ctx.sharedBytes,
      },
      breakpoint: ctx.breakpointPath ?? null,
      offset: ctx.offset,
      classification: {
        rule: ctx.classification.rule,
        confidence: ctx.classification.confidence,
        in_cached_region: ctx.classification.inCachedRegion,
        changed_after_cached_region: ctx.changedAfterCachedRegionOffset !== null,
        evidence: ctx.classification.evidence,
      },
      changes: ctx.changes.map((change) => ({
        path: change.path,
        kind: change.kind,
        index: change.index ?? null,
      })),
      price: {
        prefix_tokens: ctx.price.prefixTokens,
        total_tokens: ctx.price.totalTokens,
        tail_tokens: ctx.price.tailTokens,
        miss_cost_usd: ctx.price.missCost,
        hit_cost_usd: ctx.price.hitCost,
        miss_multiple: Number.isFinite(ctx.price.multiple) ? ctx.price.multiple : null,
        // Which write rate the miss figure used. `null` means no write leg was
        // priced at all (implicit provider), never "we forgot to say".
        write: ctx.price.write,
        token_estimate: "canonical_bytes/4 — cacheproof ships no tokeniser",
      },
      // Always present, even when nothing timed the call: "peak" with its reason is
      // a statement a machine reader can check, and `from_created: null` says the
      // question was asked and the capture had no answer.
      basis: {
        basis: ctx.basis,
        reason: ctx.basisReason,
        from_created: ctx.basisFromCreated,
      },
      calls: ctx.calls,
      prefill: prefillScope(ctx.calls, ctx.price.hitCost, ctx.price.missCost),
      // Beside `prefill`, never instead of it: one downstream consumer already
      // reads that block, and the two figures answer different questions. `null`
      // says no bill was printed — `bill_withheld` says why, so an absent bill is
      // never read as an output count of zero.
      bill: ctx.bill,
      ...(ctx.billWithheld ? { bill_withheld: ctx.billWithheld } : {}),
      gate: { max_miss_multiple: ctx.maxMissMultiple, exit: ctx.exitCode },
      clean: ctx.clean,
      notes: ctx.notes,
      baseline: ctx.baseline ?? null,
    },
    null,
    2,
  )}\n`;
}
