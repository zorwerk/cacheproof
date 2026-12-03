#!/usr/bin/env bash
# The body of the cacheproof GitHub Action, kept in a script so it can be run
# and tested locally. YAML that has never executed is a comment with indentation:
# everything here is exercised by `npm test` through the same entry point the
# action uses.
#
# Inputs arrive as environment variables (action.yml maps them), so this script
# has no dependency on the Actions runtime and nothing here can accidentally
# read a secret.
#
#   CP_BEFORE, CP_AFTER      captured requests to compare (after may be empty for a run file)
#   CP_BASELINE              baseline file path
#   CP_UPDATE_BASELINE       "true" to record this run as the baseline instead of gating
#   CP_PROVIDER, CP_MODEL, CP_MAX_MISS_MULTIPLE, CP_CALLS
#   CP_OUTPUT                where the JSON report is written
#   CP_COMMAND               the cacheproof command to invoke (default: npx --yes cacheproof@latest)
#
# Exit codes are cacheproof's own, passed through unchanged:
#   0 clean / known   1 new finding   2 cannot decide
set -uo pipefail

: "${CP_BEFORE:?CP_BEFORE is required}"
: "${CP_BASELINE:=.cacheproof-baseline.json}"
: "${CP_UPDATE_BASELINE:=false}"
: "${CP_PROVIDER:=anthropic}"
: "${CP_MAX_MISS_MULTIPLE:=1.0}"
: "${CP_CALLS:=1}"
: "${CP_OUTPUT:=cacheproof-report.json}"
: "${CP_COMMAND:=npx --yes cacheproof@latest}"

args=(check "$CP_BEFORE")
if [ -n "${CP_AFTER:-}" ]; then
  args+=("$CP_AFTER")
fi
args+=(--provider "$CP_PROVIDER" --max-miss-multiple "$CP_MAX_MISS_MULTIPLE" --calls "$CP_CALLS")
if [ -n "${CP_MODEL:-}" ]; then
  args+=(--model "$CP_MODEL")
fi

if [ "$CP_UPDATE_BASELINE" = "true" ]; then
  # Recording, not gating: no --fail-on-new-miss, because there is nothing yet
  # to be new against.
  args+=(--write-baseline "$CP_BASELINE")
else
  if [ ! -f "$CP_BASELINE" ]; then
    echo "cacheproof: no baseline at $CP_BASELINE." >&2
    echo "cacheproof: run this action once with update-baseline: true to record one, then gate against it." >&2
    echo "::error::cacheproof has no baseline to compare against ($CP_BASELINE)"
    exit 2
  fi
  args+=(--baseline "$CP_BASELINE" --fail-on-new-miss)
fi

# The report is always written, including on a failing run: a gate that fails
# without leaving evidence is the thing this tool exists to prevent.
# CP_COMMAND is either a single executable (a path that may contain spaces) or a
# command with arguments (`npx --yes cacheproof@latest`). A bare word-split breaks
# the first case, so an existing executable wins over splitting.
if [ -x "$CP_COMMAND" ]; then
  CP_CMD=( "$CP_COMMAND" )
else
  read -r -a CP_CMD <<< "$CP_COMMAND"
fi

# Capability guard. A gate that cannot gate must not look installed: an older
# cacheproof ignores nothing silently, it exits 2 on an unknown option, and a
# caller reading only "step failed" cannot tell that from a real regression.
# Guard the PROPERTY we need, not a version number we cannot know today.
if ! "${CP_CMD[@]}" --help 2>/dev/null | grep -q -- "--baseline"; then
  echo "cacheproof: this cacheproof build does not support --baseline / --fail-on-new-miss." >&2
  echo "cacheproof: refusing to run rather than failing in a way that reads like a real result." >&2
  "${CP_CMD[@]}" --version >&2 2>/dev/null || true
  echo "::error::cacheproof is installed but too old to gate (no --baseline). Pin a version that has it."
  exit 2
fi

"${CP_CMD[@]}" "${args[@]}" --json > "$CP_OUTPUT"
code=$?

status="unknown"
if [ "$code" -eq 0 ]; then status="pass"; elif [ "$code" -eq 1 ]; then status="new-miss"; elif [ "$code" -eq 2 ]; then status="error"; fi

if [ -f "$CP_OUTPUT" ]; then
  # Read the status out of the report rather than inferring it from the exit code
  # alone: `clean` and `known` both exit 0 and they mean different things.
  reported=$(node -e '
    const fs = require("fs");
    try {
      const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const b = doc && doc.baseline;
      process.stdout.write(b ? String(b.status) : (doc && doc.clean ? "clean" : "unknown"));
    } catch { process.stdout.write("unknown"); }
  ' "$CP_OUTPUT" 2>/dev/null)
  if [ -n "$reported" ]; then status="$reported"; fi
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  { echo "status=$status"; echo "exit-code=$code"; echo "report=$CP_OUTPUT"; } >> "$GITHUB_OUTPUT"
fi

case "$status" in
  new)      echo "::error::cacheproof: this change introduces a prompt-cache miss the baseline has never seen (report: $CP_OUTPUT)" ;;
  error)    echo "::error::cacheproof could not decide — see the output above (report: $CP_OUTPUT)" ;;
  known)    echo "cacheproof: the miss is known and recorded in $CP_BASELINE — not a new regression" ;;
  clean)    echo "cacheproof: no prompt-cache miss introduced" ;;
esac

exit "$code"
