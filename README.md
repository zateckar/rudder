# Rudder

Container orchestration platform built with SvelteKit, Drizzle ORM, and SQLite. Manage containerized applications across multiple worker nodes with built-in reverse proxy, WAF, multi-team RBAC, and CI/CD integration.

## Features

### Core
- **Application deployment** -- single container, Docker Compose, and Kubernetes manifests
- **Worker provisioning** -- automated SSH-based setup of Podman, Traefik, CrowdSec, and an nftables host firewall
- **Container management** -- start, stop, restart, resource limits, scaling (replicas). Resource edits require an in-place Podman update and verified limits. An unconfirmed update can keep quota reserved. A new image is picked up by redeploying the application, which pulls the tag fresh and switches traffic over once the new version is healthy
- **Container logs** -- searchable, filterable, downloadable log viewer with line-level highlighting
- **Container terminal** -- xterm.js WebSocket terminal for container exec and host SSH. Host commands run in order. Ctrl+C clears queued commands and stops waiting. A remote command may continue
- **Health checks** -- configurable container health checks with status display
- **Image management** -- list, pull, and remove images on workers
- **Network management** -- create, list, and delete Podman networks on workers
- **Volume management** -- every application has a Storage tab listing the volumes it actually uses, whatever it was deployed from, with real sizes and controls to back up, restore, copy and delete them (see [Storage](#storage))

### Deployment & CI/CD
- **Blue/green deploys** -- the new containers are created and verified alongside the running ones and traffic only moves once they are up; a failed deploy leaves the previous version serving (see [Zero-downtime deploys](#zero-downtime-deploys))
- **Instant rollback** -- optionally keep the superseded generation stopped-but-present, so rolling back to it restarts containers instead of pulling and recreating
- **Deployment history** -- versioned deployment records with full rollback support
- **Digest-pinned rollback** -- each deployment records the image digest it actually ran, and rollback recreates containers from that digest rather than re-resolving the tag
- **Automatic image updates** -- opt into checking configured image tags and deploying changed images, every hour by default (see [Automatic image updates](#automatic-image-updates))
- **Deploy webhooks** -- per-application webhook tokens for GitHub Actions, GitLab CI, etc.
- **Application scaling** -- run multiple replicas with Traefik load balancing
- **Multi-container applications** -- a compose or Kubernetes manifest with several services is one application: one network, one page, and deploy/stop/restart act on all of it
- **Config export/import** -- transfer application settings, including team network rules, AppSec and idle settings. Supply secret values separately. Admin-managed policy cannot be imported
- **Drift detection** -- every collection cycle diffs what should be running against what is, and reports containers that are absent, out of date, failing their health check, or unaccounted for. Reporting only: nothing is corrected automatically, and containers Rudder does not own are never touched (see [Reconciliation](#reconciliation))
- **Container adoption** -- containers already on a worker are offered for adoption on its Containers tab, and become applications when an operator confirms which ones and which team owns them

### Security
- **CrowdSec WAF** -- AppSec virtual patching inline, OWASP Core Rule Set out-of-band, plus behavioral IP banning on all workers
- **No WAF bypass** -- application ports bind to 127.0.0.1 and an nftables ruleset limits inbound traffic to SSH and Traefik's HTTPS entryPoints (443, and 1443-4443 for applications publishing more than one port), so requests cannot reach an app without passing Traefik
- **Per-app rate limiting** -- configurable request rate limits via Traefik middleware
- **Worker-wide OIDC** -- one identity-provider registration protects every app on a worker, via a shared `auth.<base-domain>/oidc/callback` endpoint (requires a DNS A record for that host)
- **Per-app OIDC auth** -- protect individual applications with their own OAuth 2.0 / OIDC client (with PKCE)
- **Security headers** -- HSTS, X-Frame-Options, CSP, Permissions-Policy on all proxied apps
- **mTLS** -- mutual TLS for Podman API and Traefik dashboard access (required; no plaintext fallback)
- **Secrets store** -- AES-256-GCM encrypted secrets, automatically injected into deployments
- **File-mode secrets** -- deliver a secret as `/run/secrets/<NAME>` on a tmpfs at mode 0400 instead of an environment variable, keeping it out of `podman inspect` and the process environment
- **Host patching** -- provisioning installs pending security updates and configures unattended-upgrades, including the `-updates` pocket that podman needs
- **Pinned platform images** -- Traefik and CrowdSec run a version pinned in this repo and resolved to a digest, so no re-provision can upgrade them by accident
- **Label sanitization** -- user-provided traefik.* labels are stripped to prevent route hijacking
- **Mount policy** -- host bind mounts are denied unless explicitly allow-listed by an operator
- **Login throttling** -- per-user and per-IP rate limiting with failed attempts audited

### Monitoring & Alerts
- **Worker metrics** -- CPU, memory, disk, network with time-series charts
- **Container metrics** -- CPU%, memory, network I/O, disk I/O per container
- **Per-application HTTP telemetry** -- Traefik's Prometheus metrics, labelled by router and service, scrapeable at `https://metrics.<base-domain>/prometheus/metrics` behind the same mTLS as the Podman API
- **Patch state** -- pending updates, pending *security* updates and `reboot-required` reported per worker and usable as alert thresholds
- **Notification channels** -- webhook, Slack, email (configurable)
- **Alert rules** -- configurable thresholds with up to three delivery attempts per event. An interrupted send can result in duplicate notifications
- **Availability timeline** -- 24-hour worker uptime visualization

### Administration
- **Team-based RBAC** -- admin/member roles with team-scoped resource isolation
- **Team resource quotas** -- configurable limits on CPU, memory, containers, and applications per team
- **OIDC SSO** -- Google, GitHub, Okta, Auth0, plus generic OIDC provider
- **API keys** -- team-scoped keys (any member of that team) or global keys (admins), with optional expiry
- **kubectl-compatible API** -- manage deployments via standard Kubernetes tooling
- **Audit logging** -- every mutating request, by session user or API key, plus failed logins
- **Azure backup/restore** -- automated daily backup to Azure Blob Storage with restore

---

## Quick Start

### Prerequisites

- [Bun](https://bun.sh) 1.0+

### Local development

```sh
bun install
bun run dev
```

Use `bun run test` to run the application and script suites. It selects explicit paths so nested release checkouts cannot supply duplicate fixtures.

On first start the app creates the database, runs all migrations, and bootstraps a default admin account:

| Field | Value |
|-------|-------|
| Username | `admin` |
| Password | `admin` |

Open <http://localhost:7244> and log in. The dev port is set once, in
`vite.config.ts`, with `strictPort` so a busy port fails loudly rather than
silently moving the app somewhere `ORIGIN` does not point at.

> **Tip:** set `ADMIN_PASSWORD=yourpassword` in a `.env` file before the first start to use a custom password instead of the default.

---

## Deployment

Rudder is designed to run **always behind an HTTPS reverse proxy** (nginx, Caddy, Traefik, …). The Docker image has `X-Forwarded-Proto` / `X-Forwarded-Host` support baked in — no extra configuration needed for TLS termination.

The database schema, secrets, and admin user are all initialised automatically on first boot.

Start the built app with `bun run server.js`, not `build/index.js`. Both serve
the same application, but the adapter's own entry point cannot handle WebSocket
upgrades, so the container terminal and `kubectl exec` would connect and then
hang. `server.js` is the adapter handler plus one `upgrade` listener. Whatever
proxy sits in front must forward upgrades too (`proxy_set_header Upgrade` /
`Connection` for nginx; Traefik and Caddy do it by default).

### Docker Compose

**1. Create a `.env` file:**

```env
ADMIN_PASSWORD=yourpassword
PUBLIC_URL=https://your-domain.example.com
```

**2. Start:**

```sh
docker compose up -d
```

That's it. The app is running and the admin account is ready.

**Optional `.env` settings:**

```env
# Pin the encryption key to survive volume replacement (auto-generated otherwise).
# Losing it makes every stored secret permanently unreadable.
ENCRYPTION_KEY=<64-char-random-string>

# Session lifetime (default 7 days)
SESSION_MAX_AGE=604800

# Host directories applications may bind-mount (comma-separated).
# Empty (the default) disables host path mounts; named volumes still work.
ALLOWED_HOST_MOUNT_PREFIXES=/srv/appdata

# OIDC providers
OIDC_GOOGLE_CLIENT_ID=...
OIDC_GOOGLE_CLIENT_SECRET=...
```

> **Behind a proxy:** set `ORIGIN` to the browser-facing URL (e.g.
> `https://rudder.example.com`). SvelteKit compares it against the request origin
> for CSRF protection. The image does **not** trust `X-Forwarded-Host`, because
> doing so would let a client choose its own origin unless the proxy always
> overwrites that header.

### Run exactly one instance

Rudder is a single-process control plane, and three separate mechanisms depend
on that:

| Mechanism | Why one process |
| --- | --- |
| **SQLite** | One writer. Two instances on a shared volume corrupt each other's WAL. |
| **Deploy locks** | Held in memory (`#lib/server/locks.ts`). Two instances would each think they had the worker, allocate the same host port and collide on container names — the exact race the lock exists to prevent. |
| **Rate limits, terminal tokens, WebSocket registry** | Per-process state. A second instance halves the effective login throttle and cannot validate a terminal token minted by the first. |

So: **do not scale the deployment past one replica**, and do not run two
containers against the same data volume. The Kubernetes manifest below sets
`replicas: 1` and `strategy: Recreate` deliberately.

Stop the previous release before upgrading. Rudder locks a sibling SQLite
file (`.instance-lock`) before applying a restore or migration and holds it
until exit. Mount the database directory on storage that supports SQLite
locking. Do not remove the lock file while Rudder is running. A competing
process exits before opening the application database.

Rudder also renews a database lease every 15 seconds and exits if renewal
keeps failing for 60 seconds. A clean exit releases the lease.
After a crash, a process on the same host, including a restarted container,
takes over at once. A process on another host waits until the lease is 60
seconds old, so a pod rescheduled after a node failure may restart a few times
before it starts. A process that loses its lease to another also exits.

Before a database restore, Rudder saves the current state in `.pre-restore`.
If an interrupted restore resumes after more writes, check for earlier
copies named `.pre-restore.prior-*` too. Protect these like the database.
Manual and scheduled Azure backups share one upload slot. Retry a busy
request after the current upload finishes.

### Kubernetes

**1. Copy and edit the manifest:**

```sh
cp k8s/deployment.yaml my-deployment.yaml
```

At minimum, update:
- `ADMIN_PASSWORD` in the `rudder-secrets` Secret
- `PUBLIC_URL` in the `rudder-config` ConfigMap
- The `host:` field in the Ingress rule

**2. Apply:**

```sh
kubectl apply -f my-deployment.yaml
```

The app initialises itself on first boot — no init jobs or manual steps required.

> **Secrets persistence:** `ENCRYPTION_KEY` is auto-generated and stored in the PVC (`/app/data/.secrets.json`). Pin it explicitly in `rudder-secrets` when moving data between clusters — without the original key, stored secrets cannot be decrypted. If the data directory is not writable, the app refuses to start in production rather than generating a key that would be lost on restart.

### CI/CD

The [release workflow](.github/workflows/docker-publish.yml) checks types, tests and a
production build. It starts the image and fetches the health and login endpoints,
the browser entry scripts, a stylesheet and Monaco assets before publication.
Pushes to `master` and version tags trigger publication to GHCR. A separate
experimental Bun AOT check can fail without blocking the standard Bun image.

---

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ADMIN_PASSWORD` | **Yes** (production) | `admin` (dev only) | Password for the auto-created `admin` account. Set before first boot; ignored once the user exists. |
| `PUBLIC_URL` | **Yes** | `http://localhost:7244` | Public HTTPS address reachable by workers for routing and AppSec fetches, OIDC redirects and links. |
| `ORIGIN` | **Yes** (behind a proxy) | — | Browser-facing URL, used for CSRF origin checks. |
| `ADDRESS_HEADER` | Recommended (behind a proxy) | — | Header carrying the real client IP, e.g. `X-Forwarded-For`. Without it, a deployment that declares itself proxied (`PROTOCOL_HEADER` or `HOST_HEADER` set) sees every request as coming from the proxy, so the per-address login limit cannot distinguish callers and is skipped (a warning is logged once); the per-username limit still applies. Only set this if the proxy **overwrites** the header — otherwise a client picks its own rate-limit bucket. |
| `ENCRYPTION_KEY` | No | auto-generated | Min 32-char string for secret encryption (AES-256-GCM). Auto-generated and persisted on first boot. A shorter value is rejected at startup. |
| `SESSION_MAX_AGE` | No | `604800` (7 days) | Session lifetime in seconds. |
| `DATABASE_URL` | No | `./data/rudder.db` | SQLite database path. Accepts a bare path or `file:` URL; generated secrets and `known_hosts` are stored alongside it. |
| `ALLOWED_HOST_MOUNT_PREFIXES` | No | — | Comma-separated host directories applications may bind-mount. Empty disables host mounts. `/proc`, `/etc`, `/dev`, `/usr` and similar are always denied. |
| `VOLUME_TOOL_IMAGE` | No | `docker.io/library/busybox:1.36` | Image for the throwaway container that backs up, restores and copies a volume. Podman exposes no way to read a volume except through a container that mounts it, so these operations need one; it must provide a shell and `cp`, and is pulled on the worker on first use. |
| `BODY_SIZE_LIMIT` | No | `512K` (adapter-node's own default) | Largest request body accepted. This is what caps a **volume restore**, which uploads the whole archive in one request — at the default, any real restore is rejected before the route runs. Accepts `K`/`M`/`G` or `Infinity`. If you are behind a proxy, raise its limit too (`nginx.ingress.kubernetes.io/proxy-body-size`), or the proxy rejects the upload first with a 413 that says nothing about volumes. |
| `ALLOW_INSECURE_PODMAN` | No | `false` | Permit talking to a worker's Podman API without mTLS, **and** skip verification of the worker's TLS certificate. Development only — with this set, anything on the network path can impersonate a worker and drive its root-equivalent API. |
| `RUDDER_BACKGROUND_JOBS` | No | `on`, but `off` under `bun run dev` | `on` or `off`. Controls the jobs that act on workers and outside services: metrics collection, alert notifications, scheduled backups and automatic image updates. The dev server defaults to `off` so a copy of a production database cannot drive its real workers from a laptop. |
| `WORKER_REGISTRATION_SECRET` | No | — | Enables worker self-registration (`POST /api/workers/register`). Shared by every worker, so it only switches the endpoint on: the request must *also* carry the worker's own `configToken` as `workerToken`, which is what identifies which worker is calling. |
| `OIDC_GOOGLE_CLIENT_ID` | No | — | Google OAuth client ID. |
| `OIDC_GOOGLE_CLIENT_SECRET` | No | — | Google OAuth client secret. |
| `OIDC_GITHUB_CLIENT_ID` | No | — | GitHub OAuth client ID. |
| `OIDC_GITHUB_CLIENT_SECRET` | No | — | GitHub OAuth client secret. |
| `OIDC_OKTA_CLIENT_ID` | No | — | Okta OIDC client ID. |
| `OIDC_OKTA_CLIENT_SECRET` | No | — | Okta OIDC client secret. |
| `OIDC_OKTA_DOMAIN` | No | — | Okta domain (e.g. `company.okta.com`). |
| `OIDC_AUTH0_CLIENT_ID` | No | — | Auth0 client ID. |
| `OIDC_AUTH0_CLIENT_SECRET` | No | — | Auth0 client secret. |
| `OIDC_AUTH0_DOMAIN` | No | — | Auth0 domain (e.g. `company.auth0.com`). |
| `OIDC_LEGACY_LINK_MIGRATION_ISSUER` | No | — | One-time startup migration for generic browser OIDC login links. Use the exact saved issuer only after confirming it issued the legacy subjects. Remove the setting after migration. |
| `MCP_OIDC_ISSUER` | No | — | Enables the [MCP server](#mcp-server) at `/mcp`. The exact `iss` of the identity provider whose access tokens are accepted, e.g. `https://idp.example.com/realms/skoda`. Unset, `/mcp` answers 404. |
| `MCP_OIDC_JWKS_URI` | No | discovered | Signing-key set URL. Only needed when the provider's discovery document is unreachable from Rudder. |
| `MCP_ALLOWED_ORIGINS` | No | — | Comma-separated browser origins allowed to call `/mcp` besides `PUBLIC_URL`'s. Native clients send no `Origin` and need nothing here. |

---

## Architecture

```
Browser (Svelte 5 + xterm.js + Monaco Editor)
    |
    v
SvelteKit Server (Bun runtime with Node adapter)
    |-- Security headers, session auth, audit logging
    |-- REST API + WebSocket (terminal)
    |-- K8s-compatible API (/k8s/) for kubectl access
    |
    +-- SQLite (Drizzle ORM, WAL mode)
    |
    +-- Worker Nodes (via SSH + Podman REST API)
        |-- Traefik (reverse proxy, Let's Encrypt, CrowdSec plugin, OIDC plugin)
        |-- CrowdSec (WAF + IPS, behavioral banning)
        |-- Podman containers (user applications)
```

### Control-plane routing

Rudder generates routes, rate limits, network policies and OIDC middleware together.
Each worker polls Rudder every ten seconds and persists the configuration in
`/etc/traefik/dynamic/routes.yml`. Traefik uses its file provider exclusively.
The worker checks the loaded routes before acknowledging the snapshot, including
after an HTTP 304. Application ports stay on loopback behind TLS and CrowdSec.
Rudder manages Podman over mTLS.

**Upgrading existing workers**

1. Before upgrading, verify every worker already fetches and acknowledges
   control-plane routes. Check for unmanaged routes that still depend on Docker
   discovery. Migrate those routes first. Back up the database.
2. The database migration removes the routing selector and the old OIDC push
   timestamp. Existing control-plane workers keep their tokens and acknowledgements.
3. Reprovision workers one at a time to remove Traefik's Podman socket mount,
   Docker discovery and the redundant standalone OIDC file. This can interrupt
   traffic. A control-plane upgrade alone does not rewrite worker hosts.
4. Verify the routing acknowledgement, HTTPS, WAF, login, WebSockets and management
   endpoints before proceeding to the next worker. To roll back the schema change,
   restore the matching pre-upgrade database and release together.

Provisioning pins the OIDC plugin to `v0.25.1` and keeps newer installed stable
versions. It skips shipping the Go runtime archive when both installed binaries
match the release checksums.

---

## Security

- All API endpoints require authentication (session or API key) **and** authorization:
  applications, containers and terminals are scoped to the caller's teams; workers,
  users and system settings are admin-only
- SSH private keys are never stored server-side — they live in an encrypted
  browser-side vault and are supplied per operation
- Stored worker credentials (Podman mTLS client key, CrowdSec bouncer key, worker
  OIDC secrets) and all user secrets are encrypted at rest (AES-256-GCM)
- Session tokens are 256-bit and stored hashed; database read access does not
  yield usable sessions
- Passwords hashed with bcrypt (12 rounds); logins are rate limited per user and
  per source address
- Podman API secured with mutual TLS (client certificate required; connections
  fail closed if credentials are missing)
- Host bind mounts are denied by default and must be explicitly allow-listed
- Traefik binds five HTTPS entryPoints — 443, and 1443-4443 for an application
  that publishes more than one HTTP port on one hostname — and the firewall
  admits exactly those plus SSH. The extra ports are additional doors into the
  same Traefik: same TLS termination, same certificate, same CrowdSec and
  security-header middleware. They are not a second way in, and an application
  is only reachable on one if it has asked to be. Workers provisioned before
  this need re-provisioning to bind them, and a client network that blocks
  non-standard HTTPS ports will not reach them
- The nftables ruleset filters traffic from the container bridges as well as from
  outside, so a container cannot reach the Podman API, the CrowdSec LAPI or the
  metrics endpoint on the host gateway (nor via `host.containers.internal`). The
  one exception is UDP/TCP port 53 on the podman bridges, which is where
  `aardvark-dns` serves container name resolution
- CrowdSec AppSec WAF on all application routes with IP ban enforcement.
  Virtual-patching rules block known exploit signatures inline (403); the OWASP
  Core Rule Set runs out-of-band. The aggregate out-of-band AppSec scenario
  records alerts for observation. Other CrowdSec scenarios keep their
  configured remediation.
- Security headers: HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy
- User-provided container labels sanitized to prevent Traefik route hijacking
- Secrets can be delivered as files on a tmpfs (`/run/secrets/<NAME>`, mode 0400)
  instead of environment variables, which keeps them out of `podman inspect` and
  out of the environment of every process in the container. Set per secret;
  `env` remains the default because changing delivery under a running
  application breaks it
- OIDC credentials travel in the protected routing snapshot. Rudder never adds
  them to application container labels. The provisioning transcript is
  masked before logging (it echoes the worker's mTLS client key and CrowdSec
  bouncer key on stdout, which is how they reach the database)
- Re-provisioning a worker installs pending security updates and writes
  Rudder's own unattended-upgrades policy, adding the `${distro}-updates` pocket
  — without it podman, which lives in `universe`, is never upgraded at all.
  Select **Restart worker VM after provisioning** for a planned outage. This
  interrupts every application on the VM, even if no update needs a restart.
  The option defaults off each time and works independently of package updates.
  Rudder checks for a new boot ID and active worker services for up to five
  minutes. It reports incomplete recovery separately if tracked containers
  or a fresh routing acknowledgement are missing. Verify application health
  separately before ending maintenance.
- Traefik and CrowdSec images are pinned to a version in this repository and
  resolved to a digest at provisioning time, so a re-provision run for an
  unrelated reason cannot move Traefik to a new major version
- Access logs rotated daily (logrotate, 14-day retention)
- Traefik dashboard protected with mTLS (same as Podman API)

### Recent traffic sources

**Application → Firewall** shows sources for the application's deployed hostnames.
**Worker → Network access** shows worker-wide traffic or traffic for the app selected
in that view. Observations come from the latest 2 MiB of the current Traefik access
log on each relevant worker. First seen, last seen, and request totals describe that
sample. Use **Allow** or **Deny** to edit an observed address or CIDR and add it to the
draft. **Save rules** publishes the draft through control-plane routing.

For country and network-provider labels, put
[MaxMind-compatible GeoIP databases](https://dev.maxmind.com/geoip/geolite2-free-geolocation-data/)
in the control plane data directory's `geoip` subdirectory. With Docker Compose,
this directory is `/app/data/geoip` in the Rudder container.

- `GeoLite2-Country.mmdb` or `GeoLite2-City.mmdb` for country. Rudder can also use
  the DB-IP City Lite database it downloads for geographic rules.
- `GeoLite2-ASN.mmdb` for the autonomous system and its organization

Replace refreshed files atomically. Rudder opens the new version on the next traffic
read. IP lookups run locally, and missing databases leave the traffic list and
rule editor available.

### Country and region rules

Enter country codes such as `CZ`, recognized subdivision codes such as `US-CA`,
or country-qualified subdivision names such as `AU:New South Wales` in the
allow or deny location fields under **Firewall → Network access** or **Worker →
Network access**. These rules require control-plane routing. A worker rule
overrides administrator application rules, which override application team rules.
Within a policy, a deny match wins over an allow match across both the IP and
location lists. Enable **Deny addresses that match no IP or location rule in this
policy** to allow only the listed locations and IP ranges at that scope.

Rudder downloads the public [DB-IP City Lite database](https://db-ip.com/db/download/ip-to-city-lite)
on the control plane at startup and checks daily for a new monthly release.
This requires outbound HTTPS to `download.db-ip.com`. A configured
`geoip/GeoLite2-City.mmdb` in the Rudder data directory takes precedence as a
local override. DB-IP data is provided under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Subdivision names reflect the dataset's coverage. Rudder recognizes ISO codes
where the data supplies a code or the name maps to a known code.

Rudder keeps the last usable database on a failed refresh. If a protected app
has no usable database, its ingress denies requests until data is available or
the location rules are removed. If a database update loses the ranges for a
saved deny location, that policy denies all addresses at its scope until the
location resolves or the rule is updated.

Rudder uses native Traefik source IP rules. Geolocation estimates the location of
the address seen by Traefik, which can be a proxy or VPN exit address. An IP with
no geographic record falls through to explicit IP and unmatched-address rules.

### Reviewing a CrowdSec tuning proposal

On a learning-enabled application, use **Firewall → Learning session** to
review captured requests as expected, unexpected or uncertain. Download the
review before leaving the page. The export contains the selected request IDs,
review labels and matched rule IDs.

Import paired observations in the Firewall panel to compare them with the
current review. The command below can compare observations across multiple
downloaded sessions.

Compare a proposed global removal of one rule using paired observations from
isolated runs with the same CrowdSec build and equivalent inputs. Supply the
SHA-256 fingerprints of the complete baseline and candidate policies, and use a
separate set of known probes with an explicit expected outcome for each.
Record alerts, inline blocks and IP bans separately. Include the observed
rule IDs with each outcome. An HTTP status
by itself does not identify a CrowdSec outcome.

```json
{
  "schemaVersion": 1,
  "baselineRun": {
    "engineVersion": "v1.8.2",
    "policyFingerprint": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "candidateRun": {
    "engineVersion": "v1.8.2",
    "policyFingerprint": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  },
  "change": { "kind": "disable-rule", "ruleId": "native_rule:12345" },
  "legitimate": [{
    "requestId": "rudder-22222222-2222-4222-8222-222222222222",
    "baseline": { "alerted": true, "blocked": false, "banned": false, "rules": ["native_rule:12345"] },
    "candidate": { "alerted": false, "blocked": false, "banned": false, "rules": [] }
  }],
  "probes": [{
    "id": "known-probe",
    "required": ["blocked"],
    "baseline": { "alerted": true, "blocked": true, "banned": false, "rules": ["native_rule:12346"] },
    "candidate": { "alerted": true, "blocked": true, "banned": false, "rules": ["native_rule:12346"] }
  }]
}
```

```sh
bun scripts/crowdsec-learning-compare.ts observations.json session.json [more-sessions.json ...]
```

The JSON report lists improvements and regressions per request and retention
per probe. Exit code `0` means the supplied evidence supports operator review,
`1` means the evidence is incomplete or shows a regression, and `2` means
the input was rejected. The tool only compares supplied observations. The
operator verifies the fingerprints, isolated runs and fixture coverage before
any policy change.

The release workflow checks the metadata patch against the provisioning
version and runs the compiled binary in that version's CrowdSec image.
Run `bash scripts/crowdsec-learning-engine.sh --verify` on Linux for the same
check. It uses Podman by default and accepts `CONTAINER_RUNTIME=docker`.

---

## Zero-downtime deploys

Rudder uses blue/green deployments for applications with dynamically allocated
host ports. The running generation stays available during the following steps.

1. **Create** — generation N+1 is created and started alongside generation N,
   which is still serving. New containers are named `<app>-<id8>-gN` and are
   invisible to the routing configuration until step 3.
2. **Verify** — Rudder waits for the new containers. If the application defines
   a health check, it waits for `healthy`; otherwise it waits for them to stay
   up, and fails immediately if one exits or starts restarting. The wait is
   bounded by **Health timeout** on the application (default 120s).
3. **Cut over** — the new generation is marked active and the old one draining,
   which changes what the worker's next configuration fetch returns. No
   container is recreated; traffic moves when Traefik reloads the file.
4. **Reap** — after a grace period the superseded containers are stopped and
   removed, or kept if the application opts into a rollback window.

A failure in step 1 or 2 removes the partial generation and leaves the previous
one serving. The deploy reports the failure without an outage.

**Shared writable storage.** During a deploy, automatic image update or instant
rollback, Rudder stops containers that write to the same named volume or bind
source as the replacement before starting it. This releases database locks and
briefly interrupts those services. If verification fails, Rudder stops the
replacement and restarts the previous active writers. Container rollback cannot
undo data migrations. Read-only mounts and temporary filesystems do not require
this pause.

**Rollback.** Set **Keep previous version** on an application to leave the
superseded containers stopped but present for N minutes. While that window is
open, the deployment history marks that version *Rollback (instant)* and
restoring it restarts those containers rather than pulling and recreating —
traffic is back on the old version in about the configured poll interval.
Outside the window rollback uses a full redeploy from the manifest.
New history records retain the deployment plan, including replica count.
For older single-container deployments without a recorded plan, a full
redeploy uses the current replica count. Check capacity after rollback.
The application page distinguishes the two before you commit, because the
difference is minutes and you find out during an incident.

A single-container application with an explicit host port uses destroy-then-create
because two generations cannot bind the same port.

Compose and Kubernetes manifests are not affected: Rudder allocates their host
ports regardless of what the file says, because Traefik does the routing and the
host port is an implementation detail. A Pod spec's `containerPort` describes the
port *inside* the container, and that is what `kubectl get pod -o yaml` reports.

Because a health check is the only real readiness signal available — Rudder
reaches a worker through the Podman API and cannot connect to a published port
itself — an application without one is accepted as soon as its containers have
stayed up briefly. Define a health check on anything where "the process started"
and "the process can serve" are meaningfully different.

---

## Automatic image updates

Enable **Automatically deploy new images** when creating or editing an application
to opt in. It is off by default for every application type: single container,
Compose, and Kubernetes. **Check interval (minutes)** defaults to **60 minutes**
and accepts whole minutes from 1 to 10080 (one week).

Each check pulls the application's configured image tags through its worker's
Podman API and compares the resolved digests with the digests recorded for the
active deployment. A changed digest triggers a normal deployment using the exact
images found by that check. Unchanged tags do not create a deployment, and images
pinned to a digest (`@sha256:…`) are skipped. Checks require a successfully
deployed application with recorded image digests. After saving manifest changes,
deploy them manually before automatic checks can resume.

Applications stopped manually stay stopped. Offline workers and busy deployment
locks defer checks, and failed pulls or unresolved digests do not trigger a
deployment. Automatic deployments include health verification and keep the previous
version serving where blue/green deployment applies (see
[Zero-downtime deploys](#zero-downtime-deploys)). Last-check timestamps are saved
in the database, so the schedule survives Rudder restarts; checks are dispatched
on a one-minute cycle. Automatic deployment attempts appear in deployment history
and the audit log.

---

## Reconciliation

For two or more tracked running containers, the collector first requests one
Libpod stats report. It matches full IDs and retries missing or invalid samples
individually. Unsupported endpoints fall back to individual calls. Batch CPU
uses Podman's initial value, then CPU time divided by elapsed time between
samples, with 100% representing one busy core. Expect differences from the
older one-shot readings when comparing alerts across an upgrade.

Every collection cycle, Rudder computes what each application's containers
*should* be from the database, reads what is actually running from each worker's
Podman API, and records the difference. Drift shows up on the application's page
with a **Re-check** to run the comparison immediately and, where a deploy would
fix it, a **Reconcile now**.

| Finding | Means |
| --- | --- |
| **Not running** | Intent says run it and it is not running — a deploy that failed partway through its containers, or something removed it. |
| **Out of date** | Running, but built from different configuration. Only a new deploy can replace it; a running container cannot be rebuilt in place. |
| **Failing health check** | Running and failing its own health check. |
| **Untracked** | Carries Rudder's ownership label, but Rudder has no record of it — usually an application that was deleted while its containers were left behind. |
| **Not managed by Rudder** | Someone else's container. Reported so it is visible, and never modified. |

**Reconciliation only reports.** It makes exactly one Podman call per worker,
`listContainers`, and has no code path to a create, start, stop or remove.
Correction is a deliberate act: pressing Reconcile now, which runs an ordinary
deploy.

Two rules govern it, and neither is negotiable:

- **A container is only ever removable if it carries `rudder.managed=true`.**
  Workers are not necessarily single-tenant, and a reconciler that garbage
  collected containers it did not recognise would destroy a co-tenant's workload
  the first time it ran. The test lives in exactly one function.
- **An application whose manifest stops parsing loses nothing.** Its intent cannot
  be computed, so it is reported as unreconcilable — never as an application with
  no containers, which would make a typo in a YAML file look like a reason to
  delete things.

A container whose configuration Rudder did not produce — one adopted from a
worker, or deployed before this existed — has no recorded configuration hash and
is therefore never reported out of date. Rudder does not claim to know what built
it.

### Adopting existing containers

Containers already running on a worker are listed on its **Containers** tab under
*Adopt existing containers*. Choosing some of them, naming the applications and
picking their teams creates the application records; nothing is imported on its
own, and provisioning a worker imports nothing at all.

Two limits are worth knowing before you rely on it:

- **An adopted container cannot be labelled.** Podman fixes labels when a
  container is created and offers no way to add one afterwards, so an adopted
  container is not `rudder.managed` and the reconciler will never remove it. It
  picks the label up on its first deploy.
- **Authentication settings do not survive.** Adoption cannot reconstruct OIDC
  settings from a container. Configure authentication before publishing the app.

The image, environment, mounts, restart policy, and the hostname the container's
own Traefik router serves are all read off the container and carried over.

### Surviving a worker reboot

Podman has no daemon. A restart policy is enforced by the container's own conmon
process for as long as the host is up, and by nothing at all across a reboot — so
a worker that restarted came back with Traefik and CrowdSec running, because they
have systemd units, and every application stopped. Nothing reported it: the
containers still existed, so reconciliation saw them as *Not running* and waited
for someone to notice.

`rudder-container-boot.service`, installed by provisioning, is what replays the
policies. At boot it starts every container whose restart policy is `always` or
`unless-stopped`; on shutdown it gives the same containers a 30-second `podman
stop` so a database is not killed mid-write. Podman ships `podman-restart.service`
for this, but it covers `always` alone, so provisioning disables it rather than
letting two units start the same containers.

Two consequences worth knowing:

- **`unless-stopped` behaves as `always` here.** Podman documents the two as
  identical and, being daemonless, has no daemon-restart event to tell them
  apart. A container you stopped by hand comes back when the worker reboots.
- **`on-failure` containers stay down.** Neither Podman's own unit nor Docker
  starts those at boot, and a container that exits non-zero every time it starts
  would otherwise spin from the moment the worker powers on.

A compose service with no `restart:` key takes the application's **Restart
Policy** (default `always`) rather than Compose's own default of `no`. An
explicit `restart:` still wins, including an explicit `no`.

### Publishing more than one port

An application that serves two things — a web UI and an API, say — can publish
both on the same hostname and the same certificate. Traefik binds five HTTPS
entryPoints on every worker, and an application's **Public Ports** decide which
container ports take them, in the order they are written:

| Declaration position | Public port | Reached at |
| --- | --- | --- |
| first | 443 | `https://app.example.com` |
| second | 1443 | `https://app.example.com:1443` |
| third | 2443 | `https://app.example.com:2443` |
| fourth | 3443 | `https://app.example.com:3443` |
| fifth | 4443 | `https://app.example.com:4443` |

**The order you write is the mapping.** It is not derived from the manifest's
port order or from the port numbers, so adding a port later cannot silently
re-point a client at a different service — moving one is an edit you make on
purpose. Declare nothing and the behaviour is what it has always been: the first
published port is routed and the rest are reachable only from the worker and from
sibling containers.

Three ways to say it, all landing in the same place:

```yaml
# compose — per service, for a file that defines several
services:
  versity:
    image: ghcr.io/versity/versitygw:latest
    ports: ["7070", "7071", "8080"]
    labels:
      rudder.expose: "8080,7070"      # web UI on 443, S3 API on 1443
```

```yaml
# kubectl
metadata:
  annotations:
    rudder.dev/expose-ports: "8080,7070"
```

…or the **Public Ports** field on the application form. A `kubectl apply`
carrying the annotation overwrites what is set there, the same way
`rudder.dev/domain` already does.

**What guards these ports.** CrowdSec, the security headers and the
application's rate limit are on every one of them — the extra ports are more
doors into the same Traefik, not a way around it. **OIDC is on 443 alone.** That
is deliberate: OIDC is an interactive browser redirect, and the extra ports carry
machine traffic — an S3 endpoint, an admin API, a scrape target — that cannot
follow one. Putting the login flow in front of an S3 endpoint does not protect
it, it makes it unusable. So an application whose second port needs protecting
must provide it itself: an API key, signature authentication, mTLS. The
application page marks which of its URLs the login flow covers.

Three limits worth knowing before you rely on it:

- **Five ports per container**, because there are five entryPoints. A sixth is
  reported as a deploy note and on the application page, not silently dropped.
- **HTTP services only.** Every entryPoint terminates TLS and speaks HTTP, so a
  database or a game server published here gets a router that cannot work.
- **Existing workers need re-provisioning** to bind 1443–4443. Traefik reads
  entryPoints from its *static* configuration, so a worker that has not been
  re-provisioned since this landed listens on 443 alone — `ss -lntp | grep 1443`
  on the worker is the check.
- **The cloud network security group has to allow them too.** Rudder's nftables
  rule is the inner of two gates; an Azure NSG or AWS security group in front of
  the VM drops what it does not allow before nftables ever sees it. Provisioning
  cannot set that rule and says so in its output. The symptom when it is missing
  is a **timed-out** connection rather than a refused one, which reads like a
  broken application instead of a closed port.
- A client network that blocks non-standard HTTPS ports will not reach them
  either.

Where wildcard DNS is available, separate hostnames remain the better answer: a
multi-service compose file already gets `<app>-<service>.<base>` per service, all
on 443, with none of the caveats above. Extra ports are for the case where one
container serves several things and they have to share a hostname.

---

## Storage

Every deployment format produces storage, and it is all listed on an
application's **Storage** tab — with its real size on the worker, and controls to
back it up, copy it, restore it and delete it.

### Where a volume's name comes from

Three rules, all in `src/lib/server/volumes.ts`, which is the only place any of
them is written down:

| Written as | Becomes | Scope |
| --- | --- | --- |
| A registry volume referenced by a single-container app | `rudder-<app8>-<name>` | The application |
| A compose `./data:/var/lib/x` (relative or `~`) | `rudder-<app8>-<service>-<base>` | One service of the application |
| A compose `pgdata:/var/lib/x` (a bare name) | `pgdata`, **exactly as written** | Nothing — see below |
| A copy, taken on request | `rudder-copy-<app8>-<base>-<epochMs>` | The application; nothing runs on it |

The first two may never change. A volume's name is the only thing tying a running
application to the data it wrote last week, so renaming one leaves Podman
creating a fresh empty volume while the old data sits on the worker under a name
nothing refers to.

**A bare compose volume name is not namespaced.** `pgdata:/data` creates a volume
called `pgdata` on the worker, and any other application naming `pgdata` gets the
same data — which is sometimes what a compose file means and is usually a
surprise. Rudder marks these `shared` on the Storage tab and refuses **every**
operation on one — delete, restore, copy and backup alike, since a tar of a
neighbour's database is the whole of the exposure — while another application on
the same worker declares it, naming that application.

**A manifest can name any volume, so declaring one is not owning it.** A
non-relative source is passed through as written, so nothing stops a manifest
saying `rudder-<someone-else8>-db-data:/data`. Because the first three rules above
all embed `<app8>`, the name of any volume Rudder created says which application
it belongs to — so a name in another application's namespace is marked `foreign`
on the Storage tab and refused outright, with no lookup and no controls offered.
That check is deliberately independent of who currently *declares* the volume:
that question answers "nobody" for a neighbour's leftover volumes, for every copy
a neighbour has taken, and for everything a neighbour owns while its manifest does
not parse.

What remains, and cannot be closed: a volume Rudder did not name that nothing
declares — a `pgdata` created by hand on the worker. There is no ownership record
for such a name, so "nobody else claims it" is the most that can be asked.

A Kubernetes manifest produces no named volumes at all: `emptyDir` becomes a
tmpfs, `hostPath` a bind mount, and `configMap`/`secret` become files. See
[what a manifest does and does not get](#what-a-manifest-does-and-does-not-get).

### Backup, restore and copy

Podman has no export or import for a volume — the API exposes nothing that reads
one. Each of these therefore runs a throwaway container on the worker with the
volume mounted (`VOLUME_TOOL_IMAGE`), which is the same mechanism behind
`docker cp`:

- **Backup** streams a `.tar` of the volume to your browser. Nothing is buffered
  on the control plane, and the application does not need to be stopped — a live
  backup carries the usual caveat that it is a snapshot of whatever was on disk.
- **Restore** uploads one back. `replace` stages the archive and installs its
  contents. `merge` extracts over the existing files and keeps any files the
  archive omits.
- **Copy** duplicates the volume on the worker as `rudder-copy-…`. Nothing leaves
  the machine, so it is the cheap safety net before a risky change. Copies are
  listed under the volume they came from, and can be downloaded, restored or
  deleted.

Two guards, both refusals rather than warnings:

- **Restore requires the application to be stopped.** Writing over files a
  process has open is how a restore produces a corrupt database rather than the
  state that was backed up. The refusal names the containers to stop.
- **Restore and copy hold the worker's deploy lock** until the operation
  finishes. Rudder checks the worker for running containers inside that lock.

Both replacement paths need temporary space on the worker for the incoming data
and a recovery copy of the destination. If installation fails, Rudder attempts
to restore the previous contents. If that also fails, the response identifies
the recovery copy in the application's Storage tab.

`BODY_SIZE_LIMIT` caps a restore upload and defaults to 512 KB — see
[Environment Variables](#environment-variables). Raise it, and your proxy's limit
with it, before relying on restore.

### Deleting a volume

Deleting from the Storage tab deletes the volume and its data. There is no undo
and no automatic backup, so take a copy or download one first.

The `/volumes` page manages the *registry* — the declarations single-container
applications reference — and offers both outcomes separately: **Remove entry**
leaves the data on the worker (reachable from the application's Storage tab), and
**Delete data** removes the volume as well. A registered volume is namespaced per
application, so one entry referenced by two applications is two volumes on disk
and both are removed.

A volume the current manifest no longer mounts is still listed, marked
*not declared*. It still holds data and still costs disk; before this it appeared
nowhere at all.

---

## kubectl Integration

Rudder exposes a Kubernetes-compatible API at `/k8s/` that lets you manage deployments with standard `kubectl` commands.

Scaling accepts 1–10 replicas for a single-container application or one
Kubernetes Deployment. Deploy Pods and multiple workloads from their
manifests. Scaling refuses shared writable host paths and claims. Each
replica counts as ready only when all its active containers are running.
Retained generations do not contribute to readiness.

Deployment reads can conceal environment values. Keep the original manifest
for edits. Use a merge patch for partial changes. JSON merge patch replaces
arrays in full. Rudder rejects unsupported patches and unsafe replacements
of projected manifests.

### Supported Commands

```sh
kubectl get namespaces              # List teams
kubectl get deployments -n <team>   # List applications
kubectl get pods -n <team>          # List containers
kubectl describe deployment <name>  # Application details
kubectl apply -f deployment.yaml    # Create or update + deploy
kubectl scale deploy <name> --replicas=3  # Scale replicas
kubectl delete deployment <name>    # Undeploy + remove
kubectl logs <pod-name>             # Container logs
kubectl logs -f <pod-name>          # Follow (streamed)
kubectl exec <pod-name> -- <cmd>    # Run a command in a container
kubectl get events -n <team>        # Deploy history as events
kubectl delete pod <pod-name>       # Remove container
```

`kubectl exec` runs over WebSocket (`v4`/`v5.channel.k8s.io`), so it needs
kubectl 1.29 or newer — older clients negotiate SPDY, which is not supported.

**Interactive sessions (`-i` / `-it`) are not available.** Rudder reaches a
worker's Podman API through that worker's Traefik for mTLS, and Traefik does not
proxy the non-WebSocket connection upgrade that attaching stdin requires; the
request is answered with a 500. Commands run and their output and exit code come
back normally — only stdin is missing, and asking for it returns an error
saying so rather than silently discarding your input. The same constraint
applies to the container terminal in the UI.

### What a manifest does and does not get

Rudder runs every application as plain containers on a bridge network. There are
no Podman pods: containers in one share a network namespace, so two of them
cannot both bind port 80 — an ordinary thing for a manifest to ask — and
published ports have to be fixed when the pod is created. Bridge networking
gives each container its own address instead.

That buys a lot and costs one thing, so the whole list is here rather than left
to be discovered:

| Manifest asks for | What happens |
| --- | --- |
| Containers talking over `localhost` | **Does not work.** Each container has its own address; they reach each other by container name (`http://api:8080`), and by `<app>-<name>` as a qualified alternative. Every multi-container deploy records a note saying so. |
| `containerPort` | The port inside the container, reported as such by `kubectl get pod -o yaml`. The host port is allocated by Rudder so two applications can both listen on 80. |
| `hostPort` | Ignored, and noted on the deployment. Traefik routes to whatever host port was allocated. |
| `emptyDir` | A tmpfs. Ephemeral, which is the intent; `sizeLimit` is honoured. One mounted by two containers is refused — sharing it needs a shared namespace. |
| `configMap` / `secret` volume | Delivered as files at the mount path, on a tmpfs, before the container starts. Secret data is decoded and lands at mode 0400, so it never reaches the worker's disk or `podman inspect`. |
| `envFrom`, `configMapKeyRef`, `secretKeyRef` | Resolved against ConfigMaps and Secrets **declared in the same manifest**. There is no cluster to look anything else up in, so a reference to an object that is not there is refused unless it is marked `optional`. |
| `hostPath` | Allowed only under `ALLOWED_HOST_MOUNT_PREFIXES`, and refused by name otherwise. |
| `persistentVolumeClaim` | A named Podman volume on the worker, called `claimName` — the same thing a compose file's `models:/models` is. An existing volume of that name is mounted as it stands, which is how a manifest reuses one; otherwise it is created empty on first use and kept across redeploys. The name is used as written, so a name Rudder generated for another application is refused. A `PersistentVolumeClaim` document is accepted and needs nothing done. |
| `nfs`, `projected`, `downwardAPI`, `csi`, `ephemeral` | Refused, naming the kind. |
| `fieldRef`, `resourceFieldRef` | Refused. They describe a Pod that does not exist here. |
| `subPath` on a volume mount | Refused. |
| `command` / `args` | Mapped onto the container's entrypoint and command — the same split OCI makes, under swapped names. |
| `restartPolicy` | Translated to Podman's spelling (`Always` → `always`, `OnFailure` → `on-failure`, `Never` → `no`). |

Refusals happen before anything is created or torn down, so a manifest Rudder
will not deploy leaves the running application exactly as it was. Anything
Rudder does differently rather than refuses is recorded on the deployment and
shown in the application's history — nothing is dropped in silence.

Several containers that need to be managed together belong in **one
application**: a compose file or a Kubernetes manifest with several services is
deployed, stopped, restarted and rolled back as a unit, and its containers share
one network and reach each other by name across it. There is no grouping layer
above that — an application is the unit.

### Setup

1. Generate a kubeconfig. This mints an API key, so it needs an active session
   and the same privileges as creating one by hand: **membership of the team**
   for a team-scoped config, **admin** for a global one.

```sh
# Team-scoped access (members of that team, and admins)
curl -X POST https://your-rudder/api/kubeconfig \
  -H "Content-Type: application/json" \
  -H "Cookie: session_id=YOUR_SESSION" \
  -d '{"teamId": "your-team-id"}'

# Global access across every team (admins only)
curl -X POST https://your-rudder/api/kubeconfig \
  -H "Content-Type: application/json" \
  -H "Cookie: session_id=YOUR_SESSION" \
  -d '{}'
```

The returned token is shown once and cannot be retrieved again. Revoke it from
**Settings → API keys** if it leaks.

2. Save the returned `kubeconfig` field to `~/.kube/config` (or use `KUBECONFIG` env var).

3. Use kubectl normally:

```sh
kubectl get deployments
kubectl get pods
```

### Resource Mapping

| Kubernetes | Rudder | Notes |
|------------|--------|-------|
| Namespace | Team | Identified by team slug |
| Deployment | Application | Supports create, update, scale, delete |
| Pod | Container | One container, one Pod. `Pod` is the only Kubernetes noun for a running thing, but the mapping stays 1:1 — a Pod listing several containers would promise a shared namespace, and Rudder gives every container its own address on a bridge. A two-container manifest therefore appears as two Pods, and the deployment records a note saying so. |
| Scale | Replicas | `kubectl scale` adjusts replica count |

### Deployment YAML Example

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-app
  annotations:
    rudder.dev/worker: "worker-name"        # optional: target worker
    rudder.dev/domain: "app.example.com"    # optional: custom domain
    rudder.dev/expose-ports: "8080,9090"    # optional: 8080 on :443, 9090 on :1443
spec:
  replicas: 2
  selector:
    matchLabels:
      app: my-app
  template:
    metadata:
      labels:
        app: my-app
    spec:
      containers:
      - name: my-app
        image: nginx:latest
        env:
        - name: NODE_ENV
          value: production
        # Host ports are allocated by Rudder; these are the ports inside the
        # container, and the ones expose-ports names.
        ports:
        - containerPort: 8080
        - containerPort: 9090
```

`rudder.dev/expose-ports` is emitted by `kubectl get -o yaml` as well as read, so
piping that output back into `kubectl apply` keeps the declaration rather than
silently dropping the extra ports.

---

## MCP Server

Rudder serves a [Model Context Protocol](https://modelcontextprotocol.io) endpoint
at `/mcp` (Streamable HTTP, stateless, JSON responses) so an AI agent can operate a
team's applications. It is for applications only: there are no tools for workers,
users, teams, secrets or settings, and none that create or delete an application.

| Tool | What it does |
|------|--------------|
| `list_teams` | The teams the token acts for |
| `list_applications` | Applications with URL, desired state, running containers, latest deployment |
| `get_application` | Containers, URLs, recent deployments and tasks of one application |
| `deploy_application` | Deploy the current configuration — **returns a task** |
| `rollback_application` | Roll back to a recorded deployment — **returns a task** |
| `control_application` | Start, stop or restart — **returns a task** |
| `scale_application` | Set replicas (1–10) and redeploy — **returns a task** |
| `get_task` / `list_tasks` | Progress of those tasks: `running`, `succeeded`, `failed`, plus the deployment row being written |
| `list_deployments` / `get_deployment` | Deployment history; a failed one includes what its containers printed |
| `get_application_logs` | Recent output of the serving containers |

Applications are addressed by id or by name. Anything outside the token's teams is
reported as not found.

**Tasks** run in the background because a deploy takes as long as an image pull
plus the health timeout. The application page, deploy webhook, and MCP share
operation records. Deploy and rollback stages are saved as the operation runs.
Rudder keeps finished operations for up to 24 hours. After a restart it checks
the linked deployment history and reports interrupted operations without
replaying them. Only one tracked operation per application runs at a time.

Deploy webhooks wait for the deployment result by default. Send
`Prefer: respond-async` on the POST to receive HTTP 202 and an
`operation.id` immediately. Poll the same webhook URL with GET and the
`id` query parameter, using the original bearer token in the Authorization
header. The `operation.status` is `running`, `succeeded`, or `failed`.

### Authentication

Every request carries `Authorization: Bearer <access token>` from the provider in
`MCP_OIDC_ISSUER`. A token is accepted when the provider signed it (RS/PS/ES
algorithms, keys from its JWKS), it is unexpired, and it is an access token —
Keycloak ID and refresh tokens (`typ` other than `Bearer`) are refused. Session
cookies and Rudder API keys are not accepted here.

**Teams come from the token's audience.** Each `aud` entry of the form
`<team>_<anything>` grants that team: `podp_x7f2` → team `podp`. The part before
the *first* underscore is the team; entries without one (Keycloak's `account`) are
ignored. The team is matched to an existing one by name or slug,
case-insensitively, and **created automatically** if there is none. A token with no
team-shaped audience is refused with 403.

In Keycloak, that means one client per team named `<team>_<suffix>`, and an
*Audience* protocol mapper so the client's id lands in `aud` of the tokens the agent
uses. Because any client in the realm whose id has that shape gets the team, who may
create clients in the realm decides who may operate Rudder applications.

An unauthenticated request gets a 401 whose `WWW-Authenticate` points at
`/.well-known/oauth-protected-resource/mcp` (RFC 9728), which names the provider, so
MCP clients can discover where to get a token.

Actions are written to the audit log with `via: "mcp"`, the token's `sub`, `azp`
and `preferred_username`. Requests are limited to 300 per minute per token subject.

```json
{
  "mcpServers": {
    "rudder": {
      "type": "http",
      "url": "https://rudder.example.com/mcp",
      "headers": { "Authorization": "Bearer ${RUDDER_TOKEN}" }
    }
  }
}
```

---

## Tech Stack

| Component | Technology |
|-----------|------------|
| Runtime | Bun |
| Frontend | Svelte 5, xterm.js, Monaco Editor |
| Backend | SvelteKit (Node adapter) |
| Database | SQLite (bun:sqlite, WAL mode) |
| ORM | Drizzle ORM |
| Container runtime | Podman |
| Reverse proxy | Traefik |
| WAF/IPS | CrowdSec |
| Auth | bcrypt, OIDC, API keys |
| Encryption | AES-256-GCM |
