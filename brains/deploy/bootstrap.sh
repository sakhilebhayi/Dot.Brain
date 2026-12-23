#!/usr/bin/env bash
# First-time set-up on a fresh Ubuntu 24.04 server, run as root from the repository's deploy/ folder.
# Idempotent: safe to run again. Creates secrets only if they do not exist.
# Small server (4 GB, hosted answering model): first run with BRAINS_PROFILE=small as well as BRAINS_DOMAIN.
set -euo pipefail
cd "$(dirname "$0")"

install -d -m 700 /etc/dot-brains
if [ ! -s .env ]; then
  : "${BRAINS_DOMAIN:?first run: BRAINS_DOMAIN=brains.example.co.za ./bootstrap.sh}"
  printf 'BRAINS_DOMAIN=%s\n' "$BRAINS_DOMAIN" > .env
  if [ "${BRAINS_PROFILE:-}" = "small" ]; then
    printf 'COMPOSE_FILE=docker-compose.yml:docker-compose.small.yml\n' >> .env
  fi
fi
ENV_EXAMPLE=brains.env.example
grep -q '^COMPOSE_FILE=.*docker-compose.small.yml' .env && ENV_EXAMPLE=brains.env.small.example
for f in pg_owner_password pg_app_password; do
  [ -s "/etc/dot-brains/$f" ] || (umask 077; openssl rand -hex 32 > "/etc/dot-brains/$f")
done
if [ ! -s /etc/dot-brains/brains.env ]; then
  install -m 600 "$ENV_EXAMPLE" /etc/dot-brains/brains.env
  sed -i "s/CHANGE_ME_APP/$(cat /etc/dot-brains/pg_app_password)/; s/CHANGE_ME_long_random/$(openssl rand -hex 32)/" /etc/dot-brains/brains.env
  (umask 077; printf 'BRAINS_MIGRATE_DATABASE_URL=postgresql://brains_owner:%s@postgres:5432/brains\n' "$(cat /etc/dot-brains/pg_owner_password)" > /etc/dot-brains/owner.env)
  echo "Edit /etc/dot-brains/brains.env: set BRAINS_CONNECT_SECRET and the platform URLs (small profile: also BRAINS_ANTHROPIC_API_KEY), then run this again."
  exit 0
fi
if grep -q 'CHANGE_ME' /etc/dot-brains/brains.env; then
  echo "/etc/dot-brains/brains.env still has CHANGE_ME values: fill them in, then run this again." >&2
  exit 1
fi

docker compose build api
docker compose up -d postgres ollama
docker compose --profile migrate run --rm migrate
# brains_app is created by the migration without a password; give it the generated one.
docker compose exec -T postgres psql -U brains_owner -d brains -v ON_ERROR_STOP=1 \
  -c "ALTER ROLE brains_app PASSWORD '$(cat /etc/dot-brains/pg_app_password)'"
docker compose --profile ollama-pull run --rm ollama-pull
docker compose up -d
install -m 644 systemd/dot-brains-backup.service systemd/dot-brains-backup.timer systemd/dot-brains-maintain.service systemd/dot-brains-maintain.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now dot-brains-backup.timer dot-brains-maintain.timer
echo "Dot.Brains is up. Check: curl -fsS https://\$BRAINS_DOMAIN/healthz"
