#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  echo "Usage: bash scripts/db-backup.sh dump <new-file.dump>" >&2
  echo "       bash scripts/db-backup.sh restore <file.dump> <new-database>" >&2
  exit 2
}

case "${1:-}" in
  dump)
    [[ $# == 2 && ! -e "$2" ]] || usage
    destination=$2
    temporary=$(mktemp "${destination}.partial.XXXXXX")
    trap 'rm -f -- "$temporary"' EXIT
    docker compose exec -T db sh -eu -c '
      export PGPASSWORD="$POSTGRES_PASSWORD"
      exec pg_dump --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --format=custom --no-owner --no-acl
    ' > "$temporary"
    # A hard link publishes the completed archive without overwriting another backup.
    ln -- "$temporary" "$destination"
    printf 'Created %s\n' "$destination"
    ;;
  restore)
    [[ $# == 3 && -f "$2" && "$3" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || usage
    docker compose exec -T db sh -eu -c '
      export PGPASSWORD="$POSTGRES_PASSWORD"
      createdb --username "$POSTGRES_USER" --template template0 -- "$1"
      exec pg_restore --username "$POSTGRES_USER" --dbname "$1" +        --exit-on-error --single-transaction --no-owner --no-acl
    ' sh "$3" < "$2"
    printf 'Restored into %s\n' "$3"
    ;;
  *) usage ;;
esac
