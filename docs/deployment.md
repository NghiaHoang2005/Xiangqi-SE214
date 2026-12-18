# Temporary HTTPS demo

Use Docker Compose 2.24.4 or newer (for `!override`) and `cloudflared` on the same host.
Run commands from the repository root. This setup uses a local Docker host.
Deployment on a Linux VM is still pending.

1. Copy `.env.demo.example` to `.env.demo.local` once. Git ignores the local file.
   Generate two different secrets by running the following command twice.
   Put one result in `POSTGRES_PASSWORD` and the other in `ACCOUNT_TOKEN_SECRET`.
   Keep the database password for subsequent starts. Use a shell without exported
   development credentials because shell variables take precedence over the file.

   ```sh
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```

2. Make sure port 8080 is free. Start the tunnel in a separate terminal and keep it open.

   ```sh
   cloudflared tunnel --url http://127.0.0.1:8080
   ```

3. Set `ACCOUNT_ORIGIN` in the local file to the printed HTTPS URL without a trailing slash.
   Start the stack. The project name isolates the demo database volume from development.
   Only Nginx publishes a host port. Cloudflare terminates TLS and Nginx forwards
   `/api/` and WebSocket upgrades under `/socket.io/` to the backend.

   ```sh
   docker compose -p xiangqi-demo --env-file .env.demo.local -f docker-compose.yml -f docker-compose.demo.yml up -d --build
   ```

4. Open the public URL. Check that `/api/health` and `/api/ready` return HTTP 200.
   Use two browser profiles to create and join a room, then verify moves on both boards.
   Anyone with the URL can reach the demo. Use sample data only.

Stop the tunnel with Ctrl+C before stopping the stack. This keeps the database volume.

```sh
docker compose -p xiangqi-demo --env-file .env.demo.local -f docker-compose.yml -f docker-compose.demo.yml down
```

Each new Quick Tunnel can change the hostname. Update `ACCOUNT_ORIGIN` and repeat
step 3 with `--force-recreate` to refresh both the server and Nginx upstream.
