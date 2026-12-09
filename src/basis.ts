/**
 * Rate basis: which column of a rate row a figure was priced from.
 *
 * A vendor that publishes off-peak rates bills the same call at half price out
 * of hours, and it decides that from the call's own timestamp — not from the
 * column a reader happens to pick. Two commands priced the same capture off
 * different columns for exactly that reason: `usage --price` read the payload's
 * `created` and switched columns; `check` read nothing and always billed peak.
 *
 * So the decision lives here, once, and every pricer asks this module. It is
 * deliberately separate from `price.ts` (which imports it, so that `ModelRate`
 * stays defined in one place) and from `usage.ts` (which no longer keeps a
 * second copy that could drift).
 */
import type { ModelRate } from "./price";

export type RateBasis = "off-peak" | "peak";

const UTC_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** `Fri 2026-12-04 12:00:00 UTC` — the same stamp `usage` prints, so two reports agree. */
export function formatUtcTimestamp(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const day = UTC_DAYS[d.getUTCDay()] ?? "UTC";
  return `${day} ${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} UTC`;
}

/**
 * DeepSeek's peak hours, from the vendor's own footnote: 01:00-04:00 and
 * 06:00-10:00 UTC, Monday through Friday. Every other hour — weekends and the
 * night/weekday remainder — is off-peak. Chinese public holidays are not
 * modelled; the reason string says so rather than letting a peak figure look
 * like an off-peak one on a holiday.
 */
export function isPeakWindowUtc(epochSeconds: number): boolean {
  const d = new Date(epochSeconds * 1000);
  const dow = d.getUTCDay(); // 0=Sun .. 6=Sat
  if (dow === 0 || dow === 6) return false;
  const hour = d.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

/**
 * Whether the row publishes both bases. A row that carries only peak columns
 * cannot be billed any other way, so a report on it has no basis choice to
 * announce; a row that carries both can, and then silence would hide the decision.
 */
export function hasOffpeakRates(row: ModelRate): boolean {
  return (
    row.offpeak_input_per_mtok !== undefined &&
    row.offpeak_cache_read_per_mtok !== undefined &&
    row.offpeak_output_per_mtok !== undefined
  );
}

/**
 * The basis for one run, and the sentence that says why.
 *
 * `created === null` means the capture carried no timestamp: peak is the only
 * honest answer, because switching columns on a guess would discount a bill the
 * provider has not discounted. A row that carries no off-peak columns is peak by
 * construction, and the reason names the row rather than a window, so a reader
 * cannot mistake "no off-peak rates published" for "we did not look".
 */
export function selectRateBasis(
  created: number | null,
  row: ModelRate,
): { basis: RateBasis; reason: string } {
  const hasOffpeak = hasOffpeakRates(row);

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
