/**
 * Cacheproof Gateway — Upstream Provider Usage Extractor
 *
 * Parses OpenAI and Anthropic response payloads (JSON or SSE streams) to
 * extract measured token usage and provider-side cache hits. Never throws;
 * returns null when no valid usage block is present.
 */

export interface ProviderUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;        // tokens the PROVIDER served from its own cache
  cacheCreationTokens: number; // tokens written into the provider cache
  provider: "openai" | "anthropic" | "unknown";
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function num(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function normalizeUsageObject(u: Record<string, unknown>): ProviderUsage {
  const isOpenAI =
    "prompt_tokens" in u ||
    "completion_tokens" in u ||
    isPlainObject(u.prompt_tokens_details);

  if (isOpenAI) {
    const details = isPlainObject(u.prompt_tokens_details)
      ? u.prompt_tokens_details
      : undefined;
    return {
      promptTokens: num(u.prompt_tokens),
      completionTokens: num(u.completion_tokens),
      cachedTokens: details ? num(details.cached_tokens) : 0,
      cacheCreationTokens: 0,
      provider: "openai",
    };
  }

  const isAnthropic =
    "input_tokens" in u ||
    "output_tokens" in u ||
    "cache_read_input_tokens" in u ||
    "cache_creation_input_tokens" in u;

  if (isAnthropic) {
    return {
      promptTokens: num(u.input_tokens),
      completionTokens: num(u.output_tokens),
      cachedTokens: num(u.cache_read_input_tokens),
      cacheCreationTokens: num(u.cache_creation_input_tokens),
      provider: "anthropic",
    };
  }

  return {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    provider: "unknown",
  };
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function providerCacheLabel(
  usage: ProviderUsage | null | undefined
): "hit" | "miss" | "unknown" {
  if (!usage) return "unknown";
  return usage.cachedTokens > 0 ? "hit" : "miss";
}

/**
 * Populates measured savings headers on a cache HIT response.
 * When recorded usage is unavailable, emits none of these headers.
 */
export function applyHitSavingsHeaders(
  headers: Record<string, string>,
  usage: ProviderUsage | undefined,
  upstreamMs: number | undefined,
  overheadMs: number
): void {
  if (!usage) return;
  headers["x-cacheproof-tokens-saved"] = String(
    usage.promptTokens + usage.completionTokens
  );
  headers["x-cacheproof-tokens-saved-basis"] = "recorded-upstream-usage";
  headers["x-cacheproof-provider-cache"] = providerCacheLabel(usage);
  if (upstreamMs !== undefined && upstreamMs - overheadMs > 0) {
    headers["x-cacheproof-latency-saved-ms"] = (upstreamMs - overheadMs).toFixed(1);
  }
}

export function extractUsage(raw: Buffer | string): ProviderUsage | null {
  try {
    const text = (typeof raw === "string" ? raw : raw.toString("utf8")).trim();
    if (!text) return null;

    const top = tryParseJson(text);
    if (top !== undefined) {
      if (isPlainObject(top) && isPlainObject(top.usage)) {
        return normalizeUsageObject(top.usage);
      }
      return null;
    }

    // Event stream (SSE): locate usage in the last `data: {...}` JSON line
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const rawLine = lines[i];
      if (!rawLine) continue;
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;

      const parsed = tryParseJson(payload);
      if (isPlainObject(parsed) && isPlainObject(parsed.usage)) {
        return normalizeUsageObject(parsed.usage);
      }
    }

    return null;
  } catch {
    return null;
  }
}
