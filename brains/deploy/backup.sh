#!/usr/bin/env bash
# Nightly encrypted database backup. Keeps 14 days locally; copy off-server with BRAINS_BACKUP_REMOTE (rclone remote).
set -euo pipefail
cd "$(dirname "$0")"
DEST=/var/backups/dot-brains
install -d -m 700 "$DEST"
KEY=/etc/dot-brains/backup_passphrase
[ -s "$KEY" ] || (umask 077; openssl rand -hex 32 > "$KEY")
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT="$DEST/brains-$STAMP.sql.gz.enc"
docker compose exec -T postgres pg_dump -U brains_owner -d brains --format=plain --no-owner \
  | gzip -9 | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY" > "$OUT"
[ -s "$OUT" ] || { echo "backup is empty" >&2; exit 1; }
find "$DEST" -name 'brains-*.sql.gz.enc' -mtime +14 -delete
if [ -n "${BRAINS_BACKUP_REMOTE:-}" ]; then rclone copy "$OUT" "$BRAINS_BACKUP_REMOTE"; fi
echo "backup written: $OUT"
