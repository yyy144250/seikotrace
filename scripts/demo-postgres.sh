#!/bin/sh
# Disposable local demo. No daemon or data survives normal shutdown.
set -eu
umask 077
unset CDPATH PGHOSTADDR PGSERVICE PGOPTIONS PGPASSWORD PGPASSFILE PGSERVICEFILE
cd "$(dirname "$0")/.."
native=false
if [ "${1:-}" = --apple-silicon ]; then
    [ "$(uname -sm)" = "Darwin arm64" ] || { echo "Requires Apple silicon" >&2; exit 2; }
    native=true
    shift
fi
case "${1:-}" in
    ""|--check|--load|--insights|--million|--benchmark) ;;
    *) echo 'Usage: demo-postgres.sh [--apple-silicon] [--check|--load|--insights|--million|--benchmark]' >&2; exit 2;;
esac
[ "$#" -le 1 ] || exit 2
# A short socket name avoids the macOS sun_path limit. Never reuse PGDATA.
work=$(mktemp -d /tmp/seikotrace.XXXXXXXX)
data=$work/pg
cleanup() {
    trap - EXIT
    trap '' INT HUP TERM
    if [ -f "$data/postmaster.pid" ]; then
        if ! pg_ctl -D "$data" -m fast -w stop >&2; then
            echo "Check the temporary database before deleting $work" >&2
            exit 1
        fi
    fi
    rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP TERM
trap 'exit 130' INT
if [ "$native" = true ]; then
    npm install --prefix "$work" --ignore-scripts --no-save --no-audit --no-fund --prefer-offline \
      @embedded-postgres/darwin-arm64@17.12.0-beta.19 >&2
    export PATH="$work/node_modules/@embedded-postgres/darwin-arm64/native/bin:$PATH"
fi
command -v pg_ctl >/dev/null && command -v initdb >/dev/null || {
    echo "Put PostgreSQL 17 bin on PATH or use --apple-silicon on an Apple silicon Mac" >&2
    exit 2
}
export PGHOST="$work" PGPORT=54838 PGUSER=bench PGDATABASE=postgres
initdb -D "$data" --no-locale --encoding=UTF8 -U bench --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$data" -l "$work/pg.log" -o "-p $PGPORT -k $work -c listen_addresses='' -c log_min_error_statement=panic" -w start >&2
case "${1:-}" in
    --benchmark|--million)
        uv venv --no-project --python "${UV_PYTHON:-3.12}" "$work/env"
        uv pip install --python "$work/env/bin/python" 'psycopg[binary]==3.3.11'
        if [ "$1" = --million ]; then set -- --ui; else set --; fi
        PYTHONPATH="$PWD/python/src" "$work/env/bin/python" -sB scripts/bench_postgres.py "$@"
        ;;
    --check) sh scripts/verify-postgres.sh ;;
    --load) sh scripts/verify-postgres.sh --load ;;
    --insights) sh scripts/verify-postgres.sh --insights --ui ;;
    *) sh scripts/verify-postgres.sh --ui ;;
esac
