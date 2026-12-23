# Operations

## Server sizing (with free Ollama models on the same server)

Running the models ourselves changes the size of server we need. The model needs most of the memory, and on a
CPU-only server the answer time is set by CPU speed. These are planning estimates. Measure them on the real server
with `brains-eval` before go-live.

| Profile | vCPU | RAM | Disk | GPU | Models | Expected answer time |
|---|---|---|---|---|---|---|
| **Minimum (pilot, CPU only)** | 8 | 16 GB | 100 GB SSD | none | `qwen3:4b` reasoning, `bge-m3` embeddings | about 30–90 s per answer |
| **Recommended (CPU only)** | 16 | 32 GB | 150 GB SSD | none | `qwen3:8b` reasoning, `qwen3:4b` classify, `bge-m3` | about 30–60 s, two answers at once |
| **Recommended (interactive)** | 8 | 32 GB | 200 GB SSD | 1× 16–24 GB VRAM | `qwen3:8b` or `qwen3:14b`, `bge-m3` | a few seconds |

Memory split on the recommended CPU profile:

| Component | Approximate RAM |
|---|---|
| `qwen3:8b` (4-bit) | 6 GB |
| `qwen3:4b` | 3 GB |
| `bge-m3` | 1.5 GB |
| PostgreSQL | 2 GB |
| API | 1 GB |
| Operating system and headroom | the rest |

The South African cloud providers in the Phase 1 report offer CPU servers. A GPU server may mean a provider
outside South Africa, which matters for POPIA. That is an owner decision. The code is the same either way: set the
`BRAINS_WORKLOAD_*` chains.

## Small server (4 GB, hosted answering model)

Owner decision 2026-12-23 (Option B): run Brains on a small, plain Linux server (not the cPanel host) and let
Anthropic's hosted Claude Haiku 5.5 sort the questions and write the answers (owner's pick, the lowest-cost hosted
model; about $0.002 per answer at list price, against about $0.06 on Claude Opus 5.5). Only the `bge-m3` embedding model runs here, so business
documents are turned into search vectors on our own server.

| Need | Value |
|---|---|
| Server | Unmanaged Ubuntu 24.04 VPS with root, separate from the cPanel host; South African data centre |
| RAM / disk | 4 GB plus 2 GB swap / 60 GB SSD or more |
| vCPU | 2 or more |
| Files | `deploy/docker-compose.small.yml` (memory caps) and `deploy/brains.env.small.example` (models and policy) |
| Secret | `BRAINS_ANTHROPIC_API_KEY` in `/etc/dot-brains/brains.env` |
| Answer time | a few seconds (hosted model) plus local search |

Memory caps in the override: API 512 MB, PostgreSQL 1 GB (`shared_buffers` 256 MB), Ollama 2 GB with one model
loaded and one request at a time, unloaded after 10 idle minutes. Caddy and the operating system share the rest.

What changes for the data:

- The question and the context for one answer (profile, goals, processes, platform summaries, matching document
  passages) go to Anthropic for each answer. Usage is billed per token by Anthropic.
- Identity numbers, bank and card numbers and HR records are never sent (`BRAINS_EXTERNAL_BLOCKED_CLASSES`). With
  no local answering model, a question that carries one of those gets the safe "can't answer right now" reply.
- Haiku has no automatic fallback to another model when it declines a question; that question gets the safe
  reply. To use a stronger model for answers only, put it in `BRAINS_WORKLOAD_REASON` (for example
  `["anthropic:claude-sonnet-5-5"]`); classify and extract can stay on Haiku.
- Moving back to local models later is a settings change: put `ollama:` entries first in the `BRAINS_WORKLOAD_*`
  chains, remove `COMPOSE_FILE` from `deploy/.env`, and pull the models on a bigger server.

To use it, follow "First deploy" with two differences:

1. Before step 4, add swap: `fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile`,
   then add `/swapfile none swap sw 0 0` to `/etc/fstab`.
2. In step 4, run `BRAINS_DOMAIN=brains.infodot.co.za BRAINS_PROFILE=small ./bootstrap.sh`. It writes
   `COMPOSE_FILE=docker-compose.yml:docker-compose.small.yml` to `deploy/.env`, installs the small env file, and pulls
   only `bge-m3`. Fill in `BRAINS_ANTHROPIC_API_KEY` with the other values; the second run refuses to start while any
   `CHANGE_ME` value is left.

`brains-eval` with this profile calls the hosted model for each of its 13 scenarios and is billed: run it only with
the owner's go.

## First deploy

On a fresh Ubuntu 24.04 server, as root:

1. Install Docker Engine and the compose plugin (Docker's own apt repository), git and openssl.
2. `git clone https://github.com/sakhilebhayi/Dot.Brain.git /opt/dot-brain`, then `ln -s /opt/dot-brain/brains /opt/dot-brains`.
   The service lives in Dot.Brain's `brains/` folder; every path below (`/opt/dot-brains/deploy`, the systemd units) goes
   through that link, and a deploy ref is a Dot.Brain ref.
3. Point the DNS name (for example `brains.infodot.co.za`) at the server.
4. `cd /opt/dot-brains/deploy && BRAINS_DOMAIN=brains.infodot.co.za ./bootstrap.sh`. The domain is saved to
   `deploy/.env`, so later compose commands, timers and deploys find it.
   - **The first run** writes `/etc/dot-brains/brains.env` (app role only) and `/etc/dot-brains/owner.env`
     (owner role, given only to the migrate and maintain jobs, never to the API), then stops. Fill in `BRAINS_CONNECT_SECRET` (the value InfoDot holds as `ECOSYSTEM_SECRET_BRAIN`) and the platform
     URLs.
   - **The second run** builds, migrates, sets the app role's password, pulls the models, starts everything, and
     enables the nightly backup and maintenance timers.
5. Firewall: allow 22 (from known addresses only), 80 and 443. Nothing else.
6. **Pin images:** record the digest of each running image (`docker compose images --format json`) and set
   `CADDY_IMAGE`, `POSTGRES_IMAGE` and `OLLAMA_IMAGE` to `name@sha256:…` in `/opt/dot-brains/deploy/.env`.
7. **Check:**
   - `curl -fsS https://$BRAINS_DOMAIN/healthz`
   - `curl -fsS -H "Authorization: Bearer <guardian token>" https://$BRAINS_DOMAIN/guardian/health`. Every check
     should be healthy.
   - Run the evaluation against a **separate** database, never the live one: it seeds test businesses and
     writes ledger rows the app cannot remove. Create `brains_eval`, migrate it, then:
     `docker compose run --rm -e BRAINS_ENVIRONMENT=staging -e BRAINS_CONTEXT_SOURCE=fixtures -e BRAINS_DATABASE_URL=postgresql://brains_app:<app password>@postgres:5432/brains_eval api brains-eval --out /tmp/eval`.
8. **Monitoring:** enrol Brains with Guardian. Add `platforms/guardian/dot-brains.json` in Dot.Brain, with the
   health URL above and the token secret.

## Deploying a new version

Use Dot.Brain's GitHub Actions workflow **Dot.Brains deploy** (`.github/workflows/brains-deploy.yml`), run by hand with a git ref. It runs `deploy/deploy.sh` on the server:

1. a backup
2. checkout
3. build
4. migrate
5. restart the API
6. a health check for up to 60 s

If the health check fails, the previous image is restarted. Migrations must be backwards compatible with the
previous version (add, never rename or drop in the same release), so a rollback never needs a database restore.

The deploy workflow needs the repository secrets `BRAINS_DEPLOY_HOST`, `BRAINS_DEPLOY_USER`,
`BRAINS_DEPLOY_SSH_KEY` and `BRAINS_DEPLOY_KNOWN_HOSTS`, and a GitHub environment `production` with required
reviewers.

## Backups and restore

- **Nightly backup:** `dot-brains-backup.timer` runs `deploy/backup.sh` at 01:30. It writes a compressed,
  AES-256-encrypted `pg_dump` to `/var/backups/dot-brains`, keeps 14 days, and copies it off the server when
  `BRAINS_BACKUP_REMOTE` (an rclone remote) is set in `/etc/dot-brains/backup.env`. **Set the remote. A backup kept
  only on the same server is not a backup.**
- **The passphrase** is in `/etc/dot-brains/backup_passphrase`. Keep a copy outside the server (the owner's
  password manager).
- **Restore drill (monthly, and before go-live):**
  1. Run `deploy/restore.sh <file>`. It restores into a separate `brains_restore` database and prints row counts.
  2. Compare them with the live database.
  3. To switch: stop the API, rename the databases, start the API.
- **Ollama models** are not backed up. `docker compose --profile ollama-pull run --rm ollama-pull` downloads them
  again.

## Daily maintenance

`dot-brains-maintain.timer` runs at 02:30, as the database owner:

- deletes conversations older than `BRAINS_CONVERSATION_RETENTION_DAYS` (default 180)
- deletes expired knowledge
- deletes usage rows older than 400 days
- verifies every business's ledger chain

A broken chain exits with code 2 and shows as a failed unit in `systemctl --failed`.

## Restart and recovery

- Every container restarts automatically, unless an operator stopped it.
- **Ollama down:** answers degrade to "can't answer right now" and nothing changes. Guardian sees `models: critical`.
- **PostgreSQL down:** the API returns 500 and Guardian sees `database: critical`.
- **A platform down:** answers say that platform is unavailable.

## Secrets

| Secret | Where | Rotate |
|---|---|---|
| Database owner and app passwords | `/etc/dot-brains/pg_*_password`, `brains.env` | yearly, or on staff change |
| `BRAINS_CONNECT_SECRET` | `brains.env`, and InfoDot as `ECOSYSTEM_SECRET_BRAIN` | via InfoDot's `_NEXT` slot, no downtime |
| `BRAINS_GUARDIAN_TOKEN` | `brains.env`, and Dot.Brain repository secret | yearly |
| `BRAINS_ANTHROPIC_API_KEY` (only if approved) | `brains.env` | per provider policy |
| Backup passphrase | `/etc/dot-brains/backup_passphrase` and the owner's password manager | never without re-encrypting old backups |
