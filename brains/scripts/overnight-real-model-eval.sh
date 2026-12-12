#!/usr/bin/env bash
# One-off (owner-approved 2026-12-12): download the default Ollama models and run the evaluation with them.
# Uses its own PostgreSQL cluster under ~/.local/share/dot-brains so nothing depends on temporary folders.
# Writes eval-results/ in the repo and a log; leaves Ollama's models in ~/.ollama for later use.
set -uo pipefail
REPO="$HOME/Dot/Dot.Brains"
STATE="$HOME/.local/share/dot-brains"
LOG="$REPO/eval-results/overnight-$(date +%Y%m%d).log"
PG="$HOME/.homebrew/opt/postgresql@18/bin"
PORT=54319
mkdir -p "$STATE" "$REPO/eval-results"
exec >>"$LOG" 2>&1
echo "== start $(date)"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 PATH="$HOME/.homebrew/bin:$PATH"

started_ollama=0
if ! curl -fsS http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
  ollama serve >"$STATE/ollama.log" 2>&1 &
  OLLAMA_PID=$!; started_ollama=1
  for i in $(seq 1 30); do curl -fsS http://127.0.0.1:11434/api/tags >/dev/null 2>&1 && break; sleep 1; done
fi
if [ -z "${DRY_RUN:-}" ]; then
  for m in qwen3:8b qwen3:4b bge-m3; do
    echo "-- pulling $m"; ollama pull "$m" || { echo "pull failed: $m"; FAILED=1; }
  done
  ollama list
  # One raw call with the real answer schema, kept so a bad run can be diagnosed without re-running.
  "$REPO/.venv/bin/python" - "$REPO/eval-results/raw-ollama-sample.json" <<'PY'
import json, sys, time, httpx
from brains.orchestrator import ANSWER_SCHEMA
t = time.monotonic()
r = httpx.post("http://127.0.0.1:11434/api/chat", timeout=600, json={
    "model": "qwen3:8b", "stream": False, "format": ANSWER_SCHEMA, "options": {"temperature": 0.2, "num_ctx": 16384, "num_predict": 4000},
    "messages": [{"role": "system", "content": "Answer as JSON matching the schema."},
                 {"role": "user", "content": "<question>How can a small grocery shop reduce weekend stock-outs?</question>"}]})
out = {"status": r.status_code, "seconds": round(time.monotonic() - t, 1), "body": r.json() if r.headers.get("content-type", "").startswith("application/json") else r.text}
open(sys.argv[1], "w").write(json.dumps(out, indent=2))
print("raw sample:", out["status"], out["seconds"], "s")
PY
fi

if [ -z "${FAILED:-}" ]; then
  if [ ! -d "$STATE/pg" ]; then
    "$PG/initdb" -D "$STATE/pg" -U postgres --auth=trust --locale=en_US.UTF-8 >/dev/null
  fi
  "$PG/pg_ctl" -D "$STATE/pg" -o "-p $PORT -k $STATE -c listen_addresses=''" -l "$STATE/pg.log" -w start
  "$PG/psql" -h "$STATE" -p $PORT -U postgres -qc "DROP DATABASE IF EXISTS brains_eval" -c "CREATE DATABASE brains_eval"
  "$REPO/.venv/bin/brains-migrate" --dsn "host=$STATE port=$PORT user=postgres dbname=brains_eval"
  cd "$REPO"
  BRAINS_ENVIRONMENT=local BRAINS_CONTEXT_SOURCE=fixtures \
  BRAINS_DATABASE_URL="host=$STATE port=$PORT user=brains_app dbname=brains_eval" \
  BRAINS_WORKLOAD_REASON="${R:-[\"ollama:qwen3:8b\"]}" BRAINS_WORKLOAD_EXTRACT="${R:-[\"ollama:qwen3:8b\"]}" \
  BRAINS_WORKLOAD_CLASSIFY="${C:-[\"ollama:qwen3:4b\"]}" BRAINS_WORKLOAD_EMBED="${E:-[\"ollama:bge-m3\"]}" \
  BRAINS_DAILY_TOKEN_BUDGET_PER_BUSINESS=10000000 \
    "$REPO/.venv/bin/brains-eval" --out "$REPO/eval-results"
  echo "eval exit code: $?"
  "$PG/pg_ctl" -D "$STATE/pg" -m fast stop
fi
[ "$started_ollama" = 1 ] && kill "$OLLAMA_PID" 2>/dev/null || true
# A failed download keeps the schedule, so it tries again at 23:00 the next night. A dry run never touches it.
if [ -n "${FAILED:-}" ] || [ -n "${DRY_RUN:-}" ]; then echo "== end (schedule kept) $(date)"; exit 0; fi
# Remove the one-off schedule (bootout last: it ends this job).
rm -f "$HOME/Library/LaunchAgents/co.infodot.brains.overnight-eval.plist"
echo "== end $(date)"
launchctl bootout "gui/$(id -u)/co.infodot.brains.overnight-eval" 2>/dev/null
