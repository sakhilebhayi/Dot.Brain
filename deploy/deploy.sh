#!/usr/bin/env bash
# Deploy a version (git ref) with automatic rollback if the new API does not become healthy.
# Usage (on the server, in the repository): deploy/deploy.sh <git-ref>
set -euo pipefail
cd "$(dirname "$0")"
REF=${1:?git ref}
PREVIOUS=$(docker compose images api --format json 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0]["Tag"] if d else "")' || true)
./backup.sh
git fetch --quiet origin && git checkout --quiet "$REF"
VERSION=$(git rev-parse --short HEAD)
BRAINS_VERSION=$VERSION docker compose build api
BRAINS_VERSION=$VERSION docker compose --profile migrate run --rm migrate
BRAINS_VERSION=$VERSION docker compose up -d api
for i in $(seq 1 30); do
  if docker compose exec -T api python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3)" 2>/dev/null; then
    echo "deployed $VERSION"; exit 0
  fi
  sleep 2
done
echo "new version unhealthy; rolling back to ${PREVIOUS:-nothing}" >&2
if [ -n "$PREVIOUS" ]; then BRAINS_VERSION=$PREVIOUS docker compose up -d api; fi
exit 1
