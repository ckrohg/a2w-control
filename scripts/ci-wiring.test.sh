#!/usr/bin/env bash
# @purpose Keep every offline script check wired into CI and preserve the services' npm test gates.
# Run: bash scripts/ci-wiring.test.sh (no dependencies beyond bash, awk and grep)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

workflow=.github/workflows/ci.yml
fails=0

# Read run commands from this workflow's indented job blocks, including multiline run steps.
# Ignore comments: mentioning a test in the explanation above a job does not execute it.
run_commands() {
  awk -v wanted="${1:-}" '
    /^  [[:alnum:]_-]+:/ {
      job = $1
      sub(/:$/, "", job)
      block = 0
    }
    wanted != "" && job != wanted { next }
    /^[[:space:]]*#/ { next }
    {
      line = $0
      sub(/[[:space:]]+#.*$/, "", line)
      if (block && line ~ /[^[:space:]]/ && match(line, /[^ ]/) > run_indent) {
        print line
        next
      }
      if (line ~ /^[[:space:]]*$/) next
      block = 0
      if (line ~ /^[[:space:]]*(-[[:space:]]+)?run:/) {
        run_indent = index(line, "run:")
        sub(/^[[:space:]]*(-[[:space:]]+)?run:[[:space:]]*/, "", line)
        if (line ~ /^[|>][-+]?$/) block = 1
        else print line
      }
    }
  ' "$workflow"
}

commands="$(run_commands)"
shopt -s nullglob
for file in scripts/*.test.sh scripts/*.test.ts scripts/*.check.ts; do
  if grep -Fq -- "$file" <<<"$commands"; then
    printf 'PASS %s\n' "$file"
  else
    printf 'FAIL %s: missing run command in %s\n' "$file" "$workflow"
    fails=1
  fi
done

for job in planner-tests hub-tests mirror-tests; do
  if run_commands "$job" | grep -Eq '^[[:space:]]*npm[[:space:]]+test([[:space:]]|$)'; then
    printf 'PASS %s: npm test\n' "$job"
  else
    printf 'FAIL %s: missing npm test run command\n' "$job"
    fails=1
  fi
done

exit "$fails"
