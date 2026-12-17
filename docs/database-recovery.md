# PostgreSQL backup and recovery

Run the commands from the repository root on the host of the Compose stack.

## Create and verify a backup

```sh
mkdir -p backups
bash scripts/db-backup.sh dump "backups/xiangqi-$(date -u +%Y%m%dT%H%M%SZ).dump"
bash scripts/db-backup.sh restore backups/xiangqi-20261216T050000Z.dump xiangqi_restore_test
docker compose exec -T db psql -U xiangqi -d xiangqi_restore_test -c 'SELECT count(*) FROM "match"; SELECT count(*) FROM move;'
```

Use the archive name from the dump command and the configured PostgreSQL role in the verification
command. Restore creates a fresh database and applies the archive in one transaction. If restore
fails, the separate database may exist empty. Use a new database name for the next attempt.

Keep the archive off the VM with restricted access. To recover a deployment, restore the latest
verified archive to a fresh database, compare recent matches and moves, then point the server's
database configuration at the restored database during a maintenance window. Keep the previous
database available until the restored deployment is verified.

## Test an acknowledged move across a server restart

Run against an isolated Compose stack. Its PostgreSQL volume stays mounted while the server
container restarts. Set non-conflicting ports in the test stack's environment.

```sh
docker compose --project-name xiangqi-recovery-test up -d --build db server
pnpm install --frozen-lockfile
pnpm --filter @xiangqi/shared build
node apps/server/scripts/restart-persistence-smoke.mjs xiangqi-recovery-test
```

The smoke test creates a game, waits for the server to acknowledge a move, restarts the server and
resumes with the original guest cookie. It checks the stored move, FEN, hash, version and retry ACK.
