#!/usr/bin/env bash
# Smoke test of a built image, installed the way users install it: the release
# docker-compose.yml plus a .env made from env.example, on an empty database.
#
#   scripts/smoke-test.sh <image>        e.g. scripts/smoke-test.sh cataloghound:local
#
# Checks: first start (migrations, first admin from the documented defaults),
# sign-in, a forced password change for a weak ADMIN_PASSWORD, the console page
# and its security headers, a catalog read and a restart on the same data.
set -euo pipefail

IMAGE=${1:?usage: smoke-test.sh <image>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
PROJECT=chsmoke$$
PORT=${SMOKE_PORT:-3900}
BASE="http://127.0.0.1:$PORT"

# Run the image under the name the compose file expects.
docker tag "$IMAGE" passport888/cataloghound:smoke
cp "$ROOT/docker-compose.yml" "$WORK/docker-compose.yml"

# .env as a user would write it from env.example: secrets changed, ADMIN_USERNAME
# left out (it defaults to admin) and ADMIN_PASSWORD left at the public example
# value (must still sign in, then be changed).
sed -e 's/^DB_PASSWORD=.*/DB_PASSWORD=smoke-db-pass-1/' \
    -e 's/^DB_ROOT_PASSWORD=.*/DB_ROOT_PASSWORD=smoke-root-pass-1/' \
    -e "s/^SECRET_KEY=.*/SECRET_KEY=$(openssl rand -hex 24)/" \
    -e '/^ADMIN_USERNAME=/d' \
    -e "s/^PORT=.*/PORT=$PORT/" \
    "$ROOT/.env.example" > "$WORK/.env"
echo "CATALOGHOUND_VERSION=smoke" >> "$WORK/.env"

compose() { docker compose -p "$PROJECT" --project-directory "$WORK" "$@"; }
cleanup() {
  status=$?
  if [ $status -ne 0 ]; then
    echo "--- api log ---"
    compose logs api 2>/dev/null | tail -60 || true
  fi
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit $status
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
wait_healthy() {
  for _ in $(seq 90); do
    curl -fsS "$BASE/v1/health" >/dev/null 2>&1 && return 0
    sleep 2
  done
  fail "api did not become healthy"
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "== first start"
compose up -d --quiet-pull
wait_healthy
logs=$(compose logs api)
grep -q 'Applied migrations' <<<"$logs" || fail "no migrations applied"
grep -q 'Created super admin "admin", but ADMIN_PASSWORD is weak' <<<"$logs" || fail "first admin not created with a weak-password warning"

echo "== sign-in and forced password change"
JAR="$WORK/cookies"
login=$(curl -fsS -c "$JAR" -H 'content-type: application/json' -d '{"username":"admin","password":"ChangeMe12345"}' "$BASE/v1/auth/login")
grep -q '"mustChangePassword":true' <<<"$login" || fail "login did not report the required password change: $login"
[ "$(code -b "$JAR" "$BASE/v1/products")" = 403 ] || fail "API served data before the password change"
[ "$(code -b "$JAR" -X PUT -H 'content-type: application/json' -d '{"currentPassword":"ChangeMe12345","newPassword":"SmokeTest12345"}' "$BASE/v1/auth/password")" = 204 ] || fail "password change failed"
[ "$(code -b "$JAR" "$BASE/v1/products")" = 200 ] || fail "products not readable after the password change"

echo "== console and headers"
headers=$(curl -fsS -D - -o "$WORK/index.html" "$BASE/")
grep -q '<div id="app">' "$WORK/index.html" || fail "console page not served"
grep -qi "^content-security-policy: default-src 'self'" <<<"$headers" || fail "no CSP on the console"
grep -qi '^x-content-type-options: nosniff' <<<"$headers" || fail "no nosniff header"
[ "$(code "$BASE/v1/docs")" = 401 ] || fail "API docs served to anonymous callers"
[ "$(code -b "$JAR" "$BASE/v1/docs")" = 200 ] || fail "API docs not served to signed-in users"

echo "== restart on the same data"
compose restart api >/dev/null
wait_healthy
# Capture first: piping into grep -q under pipefail fails when grep exits early
# and the still-writing log command gets SIGPIPE (a longer log makes that likely).
logs=$(compose logs api)
grep -q 'are ignored: users already exist' <<<"$logs" || fail "restart did not explain ignored ADMIN_* variables"
[ "$(code -c "$JAR" -H 'content-type: application/json' -d '{"username":"admin","password":"SmokeTest12345"}' "$BASE/v1/auth/login")" = 200 ] || fail "sign-in with the changed password failed after restart"

echo "Smoke test passed: $IMAGE"
