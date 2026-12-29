#!/bin/sh
# Run against a disposable local Unix-socket test cluster. Keep all app installs outside the checkout.
set -eu
umask 077
unset CDPATH
cd "$(dirname "$0")/.."
root=$(pwd -P)
tmp=$(cd "${TMPDIR:-/tmp}" && pwd -P)
case "$tmp/" in "$root/"*) echo "Choose TMPDIR outside the checkout" >&2; exit 2;; esac
: "${PGHOST:?Set the private PostgreSQL test socket directory}"
: "${PGUSER:?Set the test user with CREATEDB}"
: "${PGPORT:?Set the test cluster port}"
work=$(mktemp -d "$tmp/seikotrace-pg.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP TERM
mkdir "$work/home"
npm pack --silent --pack-destination "$work"
uv build --wheel --python "${UV_PYTHON:-3.12}" --out-dir "$work" python
cp examples/langchain-service/package*.json examples/postgres-agent/agent.* "$work"
cp examples/python/langchain-agent/requirements.txt scripts/check-concurrent.mjs "$work"
cd "$work"
uv venv --no-project --python "${UV_PYTHON:-3.12}" .venv
uv pip install --python .venv/bin/python --strict ./seikotrace-*.whl -r requirements.txt 'psycopg[binary]==3.3.11'
npm ci --prefer-offline --ignore-scripts --no-audit --no-fund
npm install --prefer-offline --ignore-scripts --no-audit --no-fund --no-save ./seikotrace-*.tgz pg@8 @types/pg@8
node_modules/.bin/tsc --noEmit --module nodenext --target es2022 --strict --skipLibCheck agent.ts
env -i HOME="$work/home" PATH="$work/.venv/bin:$PATH" PGHOST="$PGHOST" PGUSER="$PGUSER" \
  PGPORT="$PGPORT" PGDATABASE=postgres .venv/bin/python "$root/scripts/verify-postgres.py" "$@"
