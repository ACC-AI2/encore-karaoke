#!/usr/bin/env bash
# Apply pending Encore migrations to the database in $SUPABASE_DB_URL.
#
#   set -a; . ./.env.local; set +a      # load SUPABASE_DB_URL without echoing it
#   supabase/apply.sh --dry-run         # list pending migrations, change nothing
#   supabase/apply.sh                   # apply them
#
# Each pending file runs in its own transaction with ON_ERROR_STOP, and the
# same transaction records it in supabase_migrations.schema_migrations (the
# Supabase CLI's table: version text primary key, statements text[], name
# text). So a file applies completely and is recorded, or not at all; a
# failed run stops at that file and the next run resumes there; and a later
# `supabase db push` sees these versions as applied.
#
# The connection string never appears on a command line (other users on the
# box can read process arguments) or in output: it is split into libpq
# environment variables for psql.
#
# Options:
#   --dry-run   list pending files only (read-only; creates nothing)
#   -h, --help  this text
# Environment:
#   SUPABASE_DB_URL          required: postgresql://user:password@host:port/db?sslmode=...
#   ENCORE_MIGRATIONS_DIR    optional: defaults to the migrations/ next to this script

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${ENCORE_MIGRATIONS_DIR:-$here/migrations}"
dry_run=0

case "${1:-}" in
  "") ;;
  --dry-run) dry_run=1 ;;
  -h | --help)
    sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "apply.sh: unknown option '$1' (try --help)" >&2
    exit 2
    ;;
esac

if [[ -z "${SUPABASE_DB_URL:-}" ]]; then
  echo "apply.sh: SUPABASE_DB_URL is not set (set -a; . ./.env.local; set +a)" >&2
  exit 2
fi
command -v psql >/dev/null || { echo "apply.sh: psql not found" >&2; exit 2; }
command -v python3 >/dev/null || { echo "apply.sh: python3 not found" >&2; exit 2; }
[[ -d "$dir" ]] || { echo "apply.sh: no migrations directory at $dir" >&2; exit 2; }
# psql's \i takes the path unquoted, so it must not contain whitespace.
[[ "$dir" != *[[:space:]]* ]] || { echo "apply.sh: migrations path must not contain spaces: $dir" >&2; exit 2; }

# postgresql://user:password@host:port/db?sslmode=require -> PGUSER, PGPASSWORD, ...
eval "$(
  python3 -I - <<'PY'
import os, shlex, sys
from urllib.parse import urlsplit, unquote, parse_qs

url = os.environ["SUPABASE_DB_URL"]
p = urlsplit(url)
if p.scheme not in ("postgres", "postgresql"):
    sys.exit("apply.sh: SUPABASE_DB_URL must start with postgresql://")
env = {
    "PGHOST": p.hostname or "",
    "PGPORT": str(p.port or 5432),
    "PGUSER": unquote(p.username or ""),
    "PGPASSWORD": unquote(p.password or ""),
    "PGDATABASE": unquote(p.path.lstrip("/")) or "postgres",
}
names = {"sslmode": "PGSSLMODE", "sslrootcert": "PGSSLROOTCERT",
         "application_name": "PGAPPNAME", "connect_timeout": "PGCONNECT_TIMEOUT"}
for key, values in parse_qs(p.query).items():
    if key in names:
        env[names[key]] = values[-1]
for k, v in env.items():
    if v:
        print(f"export {k}={shlex.quote(v)}")
PY
)"
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
export PGAPPNAME="${PGAPPNAME:-encore-apply}"
unset SUPABASE_DB_URL

run_psql() { psql -X -q -v ON_ERROR_STOP=1 "$@"; }

# Versions already recorded (none if the table does not exist yet).
has_table="$(run_psql -At -c "select to_regclass('supabase_migrations.schema_migrations') is not null")"
applied=""
if [[ "$has_table" == "t" ]]; then
  applied="$(run_psql -At -c "select version from supabase_migrations.schema_migrations")"
fi

pending=()
for f in "$dir"/*.sql; do
  [[ -e "$f" ]] || continue
  base="$(basename "$f")"
  if [[ ! "$base" =~ ^([0-9]{14})_(.+)\.sql$ ]]; then
    echo "apply.sh: skipping $base (name must be <14-digit version>_<name>.sql)" >&2
    continue
  fi
  version="${BASH_REMATCH[1]}"
  if grep -qx "$version" <<<"$applied"; then
    continue
  fi
  pending+=("$f")
done

if ((${#pending[@]} == 0)); then
  echo "Nothing to apply: every migration in $(basename "$dir")/ is recorded."
  exit 0
fi

if ((dry_run)); then
  echo "Pending (${#pending[@]}):"
  for f in "${pending[@]}"; do echo "  $(basename "$f")"; done
  exit 0
fi

run_psql <<'SQL'
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (
  version    text primary key,
  statements text[],
  name       text
);
SQL

count=0
for f in "${pending[@]}"; do
  base="$(basename "$f")"
  [[ "$base" =~ ^([0-9]{14})_(.+)\.sql$ ]]
  version="${BASH_REMATCH[1]}"
  name="${BASH_REMATCH[2]}"
  echo "== applying $base"
  # One transaction: serialise with any concurrent run, apply the file, record
  # it. A second run racing this one fails on the primary key (or on the
  # file's own objects) and rolls back cleanly.
  if ! run_psql --single-transaction \
      -v encore_mig_version="$version" -v encore_mig_name="$name" \
      -v encore_mig_file="$f" -v encore_mig_content="$(cat "$f")" \
      -f - <<'SQL'
do $lock$ begin perform pg_advisory_xact_lock(hashtext('encore.apply_migrations')); end $lock$;
\i :encore_mig_file
insert into supabase_migrations.schema_migrations (version, statements, name)
values (:'encore_mig_version', array[:'encore_mig_content'], :'encore_mig_name');
SQL
  then
    echo "apply.sh: $base failed; nothing from it was applied. Fix it and run again to resume." >&2
    exit 1
  fi
  count=$((count + 1))
done

echo "Applied $count migration(s)."
