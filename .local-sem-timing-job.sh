#!/usr/bin/env bash
set -euo pipefail
export PLANNOTATOR_RELAY_URL=http://127.0.0.1:9
export PLANNOTATOR_FEEDBACK_URL=http://127.0.0.1:9/feedback
export NO_ANON_PING=1
nproc || true
bun install --frozen-lockfile 2>&1 | tail -3
bun run --cwd apps/review build > /tmp/build-review.log 2>&1 || { tail -40 /tmp/build-review.log; exit 1; }
bun run build:hook > /tmp/build-hook.log 2>&1 || { tail -40 /tmp/build-hook.log; exit 1; }
mkdir -p .local
bun build apps/hook/server/index.ts --compile --no-compile-autoload-bunfig --define '__CLI_VERSION__="0.0.0-dev"' --outfile .local/plannotator 2>&1 | tail -3
mkdir -p .local/sem-timing
rm -f .local/sem-timing/results.jsonl
export SEM_TIMING_OUT="$PWD/.local/sem-timing/results.jsonl"
status=0
timeout 50m bunx playwright test -c tests/e2e/playwright.config.ts sem-timing.spec.ts --project chromium || status=$?
echo "playwright exit: $status"
wc -l .local/sem-timing/results.jsonl || true
exit $status
