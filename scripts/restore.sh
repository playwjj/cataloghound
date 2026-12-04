#!/usr/bin/env bash
# Restore a backup made by scripts/backup.sh into this docker compose install.
# Run it in the folder with docker-compose.yml and .env:
#
#   scripts/restore.sh backups/cataloghound-<time>.tar.gz [--yes]
#
# Replaces the current database, media and export files. Use the same SECRET_KEY
# as when the backup was made, and an image at least as new as the one recorded
# in the backup (migrations only go forward).
set -euo pipefail

FILE=${1:?usage: restore.sh <backup.tar.gz> [--yes]}
[ -f "$FILE" ] || { echo "No such file: $FILE" >&2; exit 1; }
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
tar -C "$WORK" -xzf "$FILE"
for f in database.sql data.tar.gz; do
  [ -f "$WORK/$f" ] || { echo "$FILE is not a CatalogHound backup (no $f)." >&2; exit 1; }
done
[ -f "$WORK/backup-info.txt" ] && sed 's/^/  /' "$WORK/backup-info.txt"

if [ "${2:-}" != "--yes" ]; then
  read -r -p "This replaces ALL current data with the backup. Type 'restore' to continue: " answer
  [ "$answer" = restore ] || { echo "Cancelled."; exit 1; }
fi

docker compose ps --status running --services | grep -qx db || { echo "Start the database first: docker compose up -d db" >&2; exit 1; }

echo "Stopping the api..."
docker compose stop api

echo "Restoring the database..."
docker compose exec -T db sh -c \
  'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -e "DROP DATABASE IF EXISTS \`$MARIADB_DATABASE\`"'
docker compose exec -T db sh -c 'exec mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"' < "$WORK/database.sql"

echo "Restoring media and export files..."
docker compose run --rm --no-deps -T --entrypoint sh api \
  -c 'rm -rf /data/media/* /data/files/* && tar -C /data -xzf -' < "$WORK/data.tar.gz"

echo "Starting the api..."
docker compose up -d api
echo "Restored from $FILE."
