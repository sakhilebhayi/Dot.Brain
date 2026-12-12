#!/usr/bin/env bash
# Restore a backup into a NEW database (brains_restore) so it can be checked before anything is swapped.
# Usage: ./restore.sh /var/backups/dot-brains/brains-YYYYMMDDTHHMMSSZ.sql.gz.enc
set -euo pipefail
cd "$(dirname "$0")"
FILE=${1:?backup file}
docker compose exec -T postgres psql -U brains_owner -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS brains_restore" -c "CREATE DATABASE brains_restore"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:/etc/dot-brains/backup_passphrase -in "$FILE" | gunzip \
  | docker compose exec -T postgres psql -U brains_owner -d brains_restore -v ON_ERROR_STOP=1 -q
docker compose exec -T postgres psql -U brains_owner -d brains_restore -Atc \
  "SELECT 'chunks', count(*) FROM knowledge_chunks UNION ALL SELECT 'ledger', count(*) FROM ledger UNION ALL SELECT 'actions', count(*) FROM actions"
echo "Restored into brains_restore. Compare the counts with the live database before switching (docs/OPERATIONS.md)."
