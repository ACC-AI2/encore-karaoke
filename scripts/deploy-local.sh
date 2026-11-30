#!/usr/bin/env bash
# Build Encore for production and switch the PM2 app "encore-prod" to it.
#   pnpm deploy:local
#
# Two build slots, .next-prod-a and .next-prod-b; the .next-prod symlink names the live
# one. The build goes into the idle slot while the live server keeps running, so a
# failed build (say, a half-written file) changes nothing. Only after it succeeds does
# the symlink flip and PM2 (re)start the server (a few seconds' gap). If the new server
# doesn't answer, the symlink flips back. The first run starts encore-prod; save it for
# the next boot with `pm2 save` (this script does that once the server answers).
#
# The build reads NEXT_PUBLIC_APP_URL from .env.production.local if it is set there,
# otherwise from .env.local, and must carry it. Port and bind address: ENCORE_PROD_PORT
# and ENCORE_PROD_HOST (scripts/encore-settings.cjs; defaults 4003 and 0.0.0.0).
set -euo pipefail
cd "$(dirname "$0")/.."

command -v pm2 >/dev/null || { echo "deploy: pm2 not found (npm install -g pm2)" >&2; exit 1; }

live="$(readlink .next-prod 2>/dev/null || true)"
if [ "$live" = ".next-prod-a" ]; then idle=".next-prod-b"; else idle=".next-prod-a"; fi

echo "deploy: live slot ${live:-none}, building into $idle"
rm -rf "$idle"

# The build must read its settings from the env files, never from the calling
# shell: a shell that has sourced .env.local (as supabase/apply.sh asks) would
# otherwise bake the dev settings (mock rooms, the dev address) into production. The
# admin sign-in variables are unset too (ecosystem.config.cjs pins production's), so a
# shell's value can't reach encore-prod through `--update-env`.
for name in ENCORE_ADMIN_CREDENTIALS_FILE ENCORE_ADMIN_ALLOW_DEFAULT $(cat .env.local .env.production.local 2>/dev/null | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' | sort -u); do
  unset "$name"
done

# Where encore-prod will listen, exactly as ecosystem.config.cjs works it out.
PORT="$(node scripts/encore-settings.cjs ENCORE_PROD_PORT)"
HOST="$(node scripts/encore-settings.cjs ENCORE_PROD_HOST)"
case "$HOST" in 0.0.0.0 | :: | "[::]") CHECK_HOST=127.0.0.1 ;; *:*) CHECK_HOST="[$HOST]" ;; *) CHECK_HOST="$HOST" ;; esac

ENCORE_DIST_DIR="$idle" NODE_ENV=production pnpm exec next build

# Refuse a build that isn't production's: it must carry the production app URL and,
# when production has its own, must not carry the dev one.
app_url() { sed -n 's/^NEXT_PUBLIC_APP_URL=//p' "$1" 2>/dev/null | tail -1 | sed "s/^[\"']//; s/[\"']\$//"; }
prod_url="$(app_url .env.production.local)"
dev_url="$(app_url .env.local)"
want="${prod_url:-$dev_url}"
if [ -z "$want" ] || ! grep -rqF "$want" "$idle/static"; then
  echo "deploy: the build does not carry NEXT_PUBLIC_APP_URL (set it in .env.local or .env.production.local); not switching" >&2
  exit 1
fi
if [ -n "$prod_url" ] && [ -n "$dev_url" ] && [ "$dev_url" != "$prod_url" ] && grep -rqF "$dev_url\"" "$idle/static"; then
  echo "deploy: the build carries the dev app URL ($dev_url); not switching" >&2
  exit 1
fi

switch_to() {
  # A plain directory at .next-prod (an older layout) is replaced by the symlink.
  if [ -d .next-prod ] && [ ! -L .next-prod ]; then rm -rf .next-prod; fi
  ln -sfn "$1" .next-prod.tmp
  mv -T .next-prod.tmp .next-prod
  # ecosystem.config.cjs reads the slot from the symlink; --update-env applies it.
  pm2 startOrReload ecosystem.config.cjs --only encore-prod --update-env >/dev/null
}

answers() {
  local code=""
  for _ in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://$CHECK_HOST:$PORT/" || true)"
    [ "$code" = "200" ] && return 0
    sleep 1
  done
  echo "deploy: http://$CHECK_HOST:$PORT/ answered ${code:-nothing}" >&2
  return 1
}

switch_to "$idle"
if answers; then
  pm2 save >/dev/null
  echo "deploy: encore-prod now serves $idle on port $PORT (previous build kept in ${live:-none} for rollback)"
else
  if [ -n "$live" ] && [ -d "$live" ]; then
    echo "deploy: rolling back to $live" >&2
    switch_to "$live"
    answers && pm2 save >/dev/null
  fi
  exit 1
fi
