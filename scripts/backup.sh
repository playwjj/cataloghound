#!/usr/bin/env bash
# Back up a docker compose install: the database plus the media and export files.
# Run it in the folder with docker-compose.yml and .env (the containers must be up):
#
#   scripts/backup.sh [output-dir]          default: ./backups
#
# Writes <output-dir>/cataloghound-<UTC time>.tar.gz. Keep .env (above all
# SECRET_KEY) safe separately: stored channel credentials cannot be decrypted without it.
# Daily via cron, for example:
#   15 3 * * * cd /srv/cataloghound && scripts/backup.sh >> backups/backup.log 2>&1
set -euo pipefail

OUT=${1:-backups}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

docker compose ps --status running --services | grep -qx db || { echo "The db service is not running here." >&2; exit 1; }
docker compose ps --status running --services | grep -qx api || { echo "The api service is not running here." >&2; exit 1; }

echo "Dumping the database..."
docker compose exec -T db sh -c \
  'exec mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" --single-transaction --routines --triggers --databases "$MARIADB_DATABASE"' \
  > "$WORK/database.sql"

echo "Copying media and export files..."
docker compose exec -T api tar -C /data -czf - media files > "$WORK/data.tar.gz"

{
  echo "created=$STAMP"
  echo "image=$(docker inspect --format '{{.Config.Image}}' "$(docker compose ps -q api)" 2>/dev/null || echo unknown)"
  echo "migrations=$(docker compose exec -T db sh -c 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -N "$MARIADB_DATABASE" -e "SELECT name FROM kysely_migration ORDER BY name DESC LIMIT 1"' 2>/dev/null || echo unknown)"
} > "$WORK/backup-info.txt"

FILE="$OUT/cataloghound-$STAMP.tar.gz"
tar -C "$WORK" -czf "$FILE" database.sql data.tar.gz backup-info.txt
echo "Backup written: $FILE ($(du -h "$FILE" | cut -f1))"
