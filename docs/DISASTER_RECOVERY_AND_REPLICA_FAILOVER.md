# Restorch Disaster Recovery & Standby Replica Failover Guide

This runbook documents how to protect **Restorch** against a single-VPS outage using a **Primary (Server A) + Warm Standby Replica (Server B)** setup with PostgreSQL Streaming Replication, Tailscale, Cloudflare DNS, and off-server backups.

---

## 1. Architecture Overview

```text
               restorch.com (Cloudflare DNS — Proxied)
                                │
                          [All Traffic]
                                ▼
┌─────────────────────────────────────────┐     Streaming Replication     ┌─────────────────────────────────────────┐
│        SERVER A (Primary — Contabo)     │ ─────── (real-time WAL) ────► │     SERVER B (Standby — Hetzner/DO)     │
│  • Frontend + NestJS API (RUNNING)      │    over Tailscale/WireGuard   │  • Frontend + NestJS API (STOPPED)      │
│  • Redis (RUNNING)                      │                               │  • Redis (READY)                        │
│  • Postgres PRIMARY (Read + Write)      │                               │  • Postgres REPLICA (Read-Only)         │
└─────────────────────────────────────────┘                               └─────────────────────────────────────────┘
                    │
         (Hourly encrypted pg_dump)
                    ▼
        Cloudflare R2 / Backblaze B2
```

- **Target RPO (max data loss):** ~0–2 seconds (streaming replication)
- **Target RTO (recovery time):** ~2–3 minutes (manual promote + Cloudflare IP flip)
- **Why manual failover?** With 2 nodes, automatic failover risks **split-brain** (both servers accepting different restaurant orders during a temporary network blip). Only enable automatic failover if you add a 3rd witness node (e.g., Patroni + etcd) or switch to Managed PostgreSQL.

---

## 2. One-Time Setup

### Step 1: Connect Server A and Server B privately (Tailscale)
Install Tailscale on **both** servers so Postgres replication never touches the public internet:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
tailscale ip -4
```

Note the two private IPs:
- `PRIMARY_TS_IP` (e.g., `100.64.0.10` — Server A)
- `STANDBY_TS_IP` (e.g., `100.64.0.20` — Server B)

### Step 2: Expose Postgres ONLY on Server A's Tailscale interface
In Server A's `docker-compose.prod.yml`, bind Postgres on the Tailscale IP (never `0.0.0.0`):

```yaml
services:
  postgres:
    ports:
      - "127.0.0.1:${DATABASE_PORT:-5439}:5432"
      - "${PRIMARY_TS_IP}:5439:5432"
```

### Step 3: Enable Streaming Replication on Server A (Primary)
1. Create a dedicated replication user and physical replication slot:

```bash
docker exec -it restaurant-postgres psql -U "$DATABASE_USERNAME" -d "$DATABASE_NAME" -c "
CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD 'CHANGE_TO_STRONG_PASSWORD';
SELECT pg_create_physical_replication_slot('standby_b_slot');
"
```

2. Update Postgres settings inside the Primary data volume (`postgresql.conf`):

```ini
wal_level = replica
max_wal_senders = 5
max_replication_slots = 5
wal_keep_size = 1024MB
wal_log_hints = on
hot_standby = on
```

> `wal_log_hints = on` is important so `pg_rewind` works cleanly during failback later.

3. Allow the replica to connect in `pg_hba.conf` (restrict strictly to `STANDBY_TS_IP`):

```ini
host replication replicator 100.64.0.20/32 scram-sha-256
```

4. Restart `restaurant-postgres` on Server A to apply `wal_level` and `wal_log_hints`.

### Step 4: Bootstrap Server B (Standby Replica)
On **Server B**, clone the repo/compose config, copy the same `.env` file, and pull the latest Docker images (`ghcr.io/...:production`).

**Keep `api` and frontend STOPPED on Server B** (so no duplicate cron jobs, daily closes, or SLA timers run).

Initialize Server B's Postgres data directory from Server A using `pg_basebackup`:

```bash
# 1. Make sure Postgres on Server B is stopped and its data directory is empty
docker compose -f docker-compose.prod.yml stop api postgres

# 2. Take base backup directly from Server A over Tailscale (-R writes standby.signal + primary_conninfo)
docker run --rm \
  -e PGPASSWORD='CHANGE_TO_STRONG_PASSWORD' \
  -v restaurant_postgres_backend_data_prod:/var/lib/postgresql/data \
  postgres:17.9-alpine \
  sh -c "rm -rf /var/lib/postgresql/data/* && \
    pg_basebackup -h 100.64.0.10 -p 5439 -U replicator \
      -D /var/lib/postgresql/data -Fp -Xs -P -R -S standby_b_slot && \
    chown -R postgres:postgres /var/lib/postgresql/data && \
    chmod 0700 /var/lib/postgresql/data"

# 3. Start ONLY postgres (and redis) on Server B — do NOT start api yet
docker compose -f docker-compose.prod.yml up -d postgres redis
```

### Step 5: Verify Replication Health
Run on **Server A**:

```bash
docker exec -it restaurant-postgres psql -U "$DATABASE_USERNAME" -d "$DATABASE_NAME" -c "
SELECT client_addr, state, sync_state, sent_lsn, replay_lsn, replay_lag
FROM pg_stat_replication;
"
```

Expected: `state = streaming`, `replay_lag` under `1 second`.

Run on **Server B** to confirm it is in Read-Only standby mode:

```bash
docker exec -it restaurant-postgres psql -U "$DATABASE_USERNAME" -d "$DATABASE_NAME" -c "SELECT pg_is_in_recovery();"
```

Expected: `t` (`true`).

### Step 6: Off-VPS Automated Full Backups (Defense in Depth)
Replication does **not** protect against accidental `DROP TABLE` / bad migration (a bad SQL command replicates instantly to Server B!). Always keep off-server snapshots too:

- Schedule an hourly/6-hourly cron on Server A:
  ```bash
  docker exec restaurant-postgres pg_dump -U "$DATABASE_USERNAME" -Fc "$DATABASE_NAME" \
    | gzip > /tmp/restorch_$(date +%Y%m%d_%H%M).dump.gz
  # Upload to Cloudflare R2 / S3 / Backblaze B2 via rclone or aws-cli
  rclone copy /tmp/restorch_*.dump.gz r2:restorch-backups/db/
  rm -f /tmp/restorch_*.dump.gz
  ```
- Keep **7 daily + 4 weekly** backups in R2/B2.
- Keep `PROD_ENV_FILE`, Nginx/Caddy configs, and secrets in GitHub Secrets + a password manager.

### Step 7: DNS, Uptime Alerts & Deployment Sync
1. **Cloudflare DNS:** Point `restorch.com` A record to Server A's public IP with **Proxy ON** (orange cloud).
2. **Health Alerts:** Configure Better Stack or UptimeRobot to check `https://restorch.com/backend/v1/health` every 60s and alert via Telegram/SMS on failure.
3. **Keep Server B's image updated:** Whenever you deploy to Server A, also run `docker pull ghcr.io/<repo>:production` on Server B (without starting `api` or running migrations) so Server B is always on the exact same code version.

---

## 3. Emergency Failover Runbook (Server A Is Down)

Follow these steps in order when Server A goes offline during service:

### Step 1: Confirm Server A is down (and stop it if reachable)
- Check Contabo dashboard / SSH.
- If Server A is partially reachable, stop its stack immediately so it cannot accept stray writes:
  ```bash
  docker compose -f docker-compose.prod.yml down
  ```

### Step 2: Promote Server B's Postgres to Primary
On **Server B**:

```bash
docker exec restaurant-postgres pg_ctl promote -D /var/lib/postgresql/data
```

Verify Postgres is now Read-Write (`pg_is_in_recovery()` returns `f`):

```bash
docker exec -it restaurant-postgres psql -U "$DATABASE_USERNAME" -d "$DATABASE_NAME" -c "SELECT pg_is_in_recovery();"
```

### Step 3: Start API & Frontend on Server B
On **Server B**:

```bash
docker compose -f docker-compose.prod.yml up -d
# Verify health locally
curl -fsS http://127.0.0.1:6060/backend/v1/health
```

### Step 4: Switch Traffic in Cloudflare
1. Open Cloudflare → **DNS** for `restorch.com`.
2. Edit the `A` record IP from **Server A IP** → **Server B IP** (keep Proxy ON).
3. Wait 10–30 seconds and verify `https://restorch.com/backend/v1/health` responds from Server B.
4. Notify active restaurants to refresh if their WebSocket reconnects.

---

## 4. Safe Failback Runbook (When Server A Comes Back)

> **CRITICAL:** Never start Server A as Primary after Server B has taken live orders. Server B is now the source of truth.

1. Keep Server A's `api` and frontend **stopped**.
2. Create a replication slot on Server B (the new Primary):
   ```bash
   docker exec -it restaurant-postgres psql -U "$DATABASE_USERNAME" -d "$DATABASE_NAME" -c "
   SELECT pg_create_physical_replication_slot('standby_a_slot');
   "
   ```
3. Re-sync Server A's Postgres from Server B using `pg_basebackup` (or `pg_rewind`) so **Server A becomes the new Standby Replica** following Server B.
4. Keep running on Server B until off-hours (e.g., 3:00 AM after daily close).
5. If you want to move Primary back to Server A during a planned maintenance window:
   - Stop `api` on Server B (drains writes cleanly, ~30s pause).
   - Verify Server A has caught up (`replay_lag = 0`).
   - Promote Server A (`pg_ctl promote`), start `api` on Server A, flip Cloudflare back to Server A, and re-point Server B as Replica.

---

## 5. Restorch-Specific Checklist

- **Media uploads (dish photos, transfer receipts):** Store all uploads in **Cloudinary / S3 / R2** — never rely solely on local VPS disk, or Server B won't have recent receipts/photos after failover.
- **Redis / BullMQ:** Ephemeral; starting a fresh Redis on Server B during failover is safe.
- **Cron jobs (`backup.cron.ts`, `sync.cron.ts`, idle monitors):** Only run on the active Primary (guaranteed by keeping `api` stopped on Standby).
- **Monthly drill:** Once a month, test restoring your R2 `pg_dump` onto a clean staging Postgres container and verify `pg_stat_replication` lag is `< 1s`.
