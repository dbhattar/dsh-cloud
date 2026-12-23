# Per-user domain ownership verification, allowed through egress once verified (ARTEX only)

Related: [plan-phase-6.md](plan-phase-6.md) (D2, S6-14 to S6-16 — this document is the decided design for that slice),
[research-artex.md](research-artex.md) (the `artex` sandbox kind), [design-pentest-auto-trigger.md](design-pentest-auto-trigger.md)
(the single fixed `PENTEST_TARGET_HOST` this feature is meant to generalise, per account, without an operator editing `.env`).

## Context

Phase 6 already calls for this — a user declares a domain, proves they control it, and the egress proxy then lets their own
sandbox reach it — and flagged it as "the largest piece of the phase," explicitly gated on deciding the verification method.
That decision is made (below), so this document designs and sequences the actual build. It is a design document, not a status
report: update it as the three stages below ship, and correct anything that turns out wrong once built.

**What exploration found, confirmed by reading the real code (not assumed), 2026-12-20:**

- The egress proxy (both the general one and ARTEX's) is **one shared container** today, attached to every user's network,
  identifying a caller only by raw source IP (`egress-proxy/src/server.js:18`), reading its allowlist once from env vars at
  process start (`egress-proxy/src/config.js`). Changing scope today means editing `.env` and recreating the container,
  affecting every user of that proxy at once (`scripts/egress-scope.sh`).
- There is **no channel at all** between the gateway and the egress proxy — zero outbound calls either direction in
  `egress-proxy/src/`. Building one would be brand-new infrastructure.
- The runner already has the exact mechanism this feature needs, just applied to ARTEX's target hosts, not a per-user domain
  list: it labels a container with the host list it was created with (`TARGETS_LABEL`), and exposes a boolean
  (`targetsCurrent`, `runner/src/server.js:134`) comparing that label to the current desired list; the **gateway**
  (`SandboxManager`) is the one that decides to recreate a stale container, volumes kept, next time the sandbox is ensured.
  This is the pattern this feature reuses, not reinvents.

## Decisions (the owner's, 2026-12-20)

1. **ARTEX sandboxes only.** `dsh` sandboxes default to open (any public host) and keep that behavior unchanged — this
   feature does not touch them, now or by default later. Everything below is scoped to the ARTEX kind.
2. Verification is **DNS TXT record only** — no well-known HTTP file. This matters structurally: the gateway never fetches a
   URL the user names, so it needs no new SSRF-safe outbound-fetch helper (none exists today) and doesn't need to borrow the
   egress proxy's own address-filtering logic.
3. **One dedicated egress-proxy container per ARTEX sandbox**, replacing the shared singleton `egress-proxy-artex` is today,
   **and fully automatic**: no `.env` edit, no manual restart. The moment DNS verification succeeds, the gateway itself
   triggers the proxy-container swap (see "Automatic, not manual" below) — the account can use the domain within seconds,
   without touching anything themselves.

## Design

### What a "verified domain" does

ARTEX sandboxes already default to strict/deny-by-default scope (`EGRESS_SCOPE_STRICT=1`). A verified domain is simply added
to that user's own proxy's allowlist, alongside the existing base list and (if the operator set one) `PENTEST_TARGET_HOST`.
No behavior change for anyone until they verify a domain; no change at all to the `dsh` kind.

### Gateway: domain declaration and verification (new)

- **Store** (`gateway/src/db.js`): new table `verified_domains` (id, user_id, domain, status: `pending`/`verified`/`failed`,
  challenge_token, created_at, verified_at, last_checked_at), indexed on `user_id` — modeled directly on the existing
  `sandboxes`/`invites` tables (typed status enum like `inviteStatus`, `xOf(userId)` list method, `#check*` private
  validators). In-place `ALTER TABLE`/`CREATE TABLE IF NOT EXISTS` migration, same as every other addition in `db.js`.
- **Validation, up front** (defense in depth; the proxy's own address filter is still the real boundary, unchanged): strict
  hostname syntax (the same bare-hostname shape already used for `pentest trigger`'s target host in `cli.js`), a small cap on
  domains per account, no wildcards.
- **Verification**: `dns.promises.resolveTxt('_dsh-verify.' + domain)`, looking for an exact `dsh-verify=<token>` value. A
  random per-domain token is generated when the domain is declared. Rate-limited per account and per domain (a check is
  itself a small DNS-amplification-style surface if left unlimited) and every attempt audited (`domain.declare`,
  `domain.verify_attempt`, `domain.verified`, `domain.verify_failed`, `domain.revoke` — same shape as
  `pentest.trigger`/`pentest.trigger_failed`).
- **API** (`gateway/src/server.js`, following the `/gw/api/sandboxes` pattern exactly: session auth, same-origin check on
  writes, a per-account rate limiter, JSON body size cap): `GET/POST /gw/api/domains` (list, declare), `POST
  /gw/api/domains/:id/verify` (check now), `DELETE /gw/api/domains/:id` (retract).
- **CLI** (`gateway/src/cli.js`), for support/ops, mirroring `kinds grant|revoke|list`: `domains list|revoke EMAIL ...`.
- **A small account-facing page** (`gateway/web/src/pages/`, new `Domains.tsx` in the style of `SandboxGrid.tsx`): declare a
  domain, see the TXT record to publish and its current status, retract it. Shown only to accounts with ARTEX access (same
  gating as the kind grant itself).

### Runner: one egress-proxy container per ARTEX sandbox (replaces the shared singleton, ARTEX only)

- Today, `attachShared()` (`runner/src/network.js:86`) finds the one already-running shared proxy container and attaches it
  to each new user network — for both kinds. This changes **only for the ARTEX kind**: instead of attaching the shared
  `egress-proxy-artex`, the runner **creates a dedicated proxy container** for that user's ARTEX network, from the same
  `egress-proxy` image, with its allowlist baked into its own env (`EGRESS_ALLOW_HOSTS`) at creation. `dsh`-kind networks
  keep attaching the existing shared `egress-proxy` exactly as today — no change to that path at all. No change to
  `egress-proxy/src/scope.js` or `filter.js` either way; only who computes the ARTEX list and how often a fresh container is
  made for that kind.
- The gateway computes the desired list (the kind's existing base/strict settings, unioned with that account's verified
  domains) and passes it as a parameter on the **existing** sandbox create/ensure call it already makes to the runner
  (`runner/src/spec.js`) — no new runner→gateway call, no new trust direction; the runner stays exactly as "the only holder
  of the Docker socket," called only by the gateway, as `AGENTS.md` requires.
- The runner labels the proxy container with a hash of the list it was created with, and exposes an `egressCurrent` boolean
  on the sandbox status response, the same way `targetsCurrent` already works (`runner/src/server.js:134`). The gateway's
  `SandboxManager` recreates only the stale proxy container (not the sandbox, not its volumes) when this is false —
  identical shape to today's ARTEX target-host recreate.
- Teardown: when a user's network is removed (`runner/src/network.js` network-removal path), the dedicated proxy container
  is stopped and removed alongside it, instead of merely disconnected (today's shared container is never removed, only
  disconnected).
- A side benefit worth noting in the PR: this also shrinks blast radius generally — one user's scope mistake or a
  compromised sandbox no longer shares a proxy process with every other user of that kind.

### Automatic, not manual: no `.env` edit, no restart the user has to do

This is a hard requirement, not a nice-to-have: **the account never touches `.env` and never has to stop or restart their
own sandbox for a verified domain to start working.**

- The gateway already decides, on its own, when a container is stale and recreates it — exactly as it already does for
  ARTEX target-host changes today, driven by gateway logic, not a person.
- **What changed from the first draft of this section (found while building stage 3).** Allowing a name at the proxy is
  not enough: ARTEX will not scan a name the sandbox cannot resolve, nothing resolves names on a sandbox's internal
  network (there is no resolver, and gVisor cannot use Docker's embedded DNS), and `/etc/hosts` is fixed when a
  container is created. So a newly verified name reaches an already-running sandbox only if the sandbox container is
  made again. The draft said the sandbox is never recreated; that was wrong, and it would have left the person with a
  domain that is "allowed" and still unreachable.
- What is built: the moment a TXT check succeeds, the gateway (`SandboxManager.syncEgress`) (1) puts the account's
  verified domains on the account's own proxy immediately (`PUT /v1/sandboxes/:id/egress`; the runner replaces that
  proxy on the same address), and (2) if the ARTEX sandbox is running and **not busy**, restarts it (the existing
  `restart`, volumes kept) so the new container has the name in `/etc/hosts` and in its targets label. A **busy**
  sandbox (a model call or CPU in the last `BUSY_SIGNAL_SECONDS`) is left running so a scan in progress is not cut; it
  is allowed at the proxy at once and gets the name at its next start, when the existing "targets changed" rule in
  `#start` recreates it. A stopped sandbox is not started by a sync. Removing a domain updates the proxy at once and
  restarts nothing: the gate is the proxy, and a name left in `/etc/hosts` reaches nothing.
- Also, every start sets the list again (`setEgress` before `runner.start`), and a start fails if it cannot, so a
  removal that could not be pushed (runner down at that moment, audited as `domain.egress_sync_failed`) is applied the
  next time the sandbox starts and never silently skipped on a start.
- Net effect: the account declares a domain, publishes one TXT record and clicks verify; within seconds the proxy allows
  it and, when the sandbox is idle, the sandbox has been restarted with the name. No `.env` edit and no manual restart.
  The one case that needs patience is a busy sandbox, which picks the name up after it goes idle and restarts.

```mermaid
flowchart TD
    A["Account declares a domain<br/>POST /gw/api/domains"] --> B["Gateway stores it pending,<br/>generates a token,<br/>shows the TXT record to publish"]
    B --> C["Account publishes<br/>_dsh-verify.DOMAIN TXT dsh-verify=TOKEN"]
    C --> D["Account clicks verify<br/>POST /gw/api/domains/:id/verify"]
    D --> E{"dns.resolveTxt matches?"}
    E -- no --> F["status: failed<br/>audit: domain.verify_failed"]
    E -- yes --> G["status: verified<br/>audit: domain.verified"]
    G --> H["syncEgress: PUT the account's verified<br/>domains to the runner, which replaces<br/>this account's own proxy"]
    H --> I{"Sandbox running<br/>and not busy?"}
    I -- yes --> K["restart: new container with the name<br/>in /etc/hosts, volumes kept"]
    I -- busy --> L["Left running; the name follows<br/>at its next start"]
    I -- stopped --> L
    K --> M["Domain reachable from the<br/>ARTEX sandbox, within seconds"]
    L --> N["Allowed at the proxy now;<br/>resolvable after the next start"]
```

### Sequencing (separate branches/PRs, per AGENTS.md)

1. **Declaration and verification only** (gateway DB, API, CLI, audit, the account page). No egress effect yet — safe to
   ship and test alone. Tests: Store unit tests, a fake-resolver unit test for the DNS TXT check, rate-limit tests, a
   browser check of the new page.
2. **Runner: per-sandbox proxy container for ARTEX only**, behavior-preserving (each ARTEX user's dedicated proxy gets
   exactly the same base list the shared one would give today — no verified domains wired in yet; `dsh` untouched). Tests:
   Docker cases that an ARTEX sandbox gets its own proxy, two ARTEX users' proxies are genuinely independent, teardown
   removes it, `dsh` sandboxes still attach the unchanged shared proxy, the existing egress-proxy/isolation suites still
   pass.
3. **Wire them together**: the gateway passes the account's verified domains to the runner for its ARTEX sandbox (create,
   status and a `PUT` route), and the verification handler calls `syncEgress` immediately on success (see "Automatic, not
   manual" above), not only on the next start. Built as `PUT /v1/sandboxes/:id/egress` plus `syncEgress`, not
   `manager.ensure()`, so that a sandbox which is stopped is not started by a verification. Tests: a Docker case that a domain verified **while the sandbox is already running** becomes
   reachable with no other action taken; a verified domain is reachable and nothing else is for that account; an unverified
   or revoked domain is refused; a neighbor account is unaffected; `dsh` behavior is unchanged throughout.

This document covers all three stages up front because they share one design; update the "Status" line below as each ships,
rather than splitting the document per stage.

**Status (2026-12-20):** stage 1 (declaration and verification, no egress effect) is merged (#114): `gateway/src/domains.js`, the `verified_domains` table, the API, `scripts/domains.sh`, the `/gw/domains` page. Stage 2 (a proxy container of its own for each ARTEX sandbox, same behavior as the shared one) is built on `feature/artex-dedicated-egress-proxy`: `runner/src/egress.js`, `runner/src/network.js`, the shared `egress-proxy-artex` compose service removed, `scripts/egress-scope.sh --artex` now restarts the runner. Verified: unit tests with an in-memory daemon (`tests/runner/artex-dedicated-proxy.test.mjs`, `kind-networks`), the compose and script tests, `docker compose config` parses. **Not verified in this document's first version: anything against a real Docker daemon** (`tests/phase4/artex-dedicated-proxy.test.mjs` is written for it; see the pull request for whether it was run), idle memory of N proxies (each is limited to 512 MB, typically 20 to 120 MB, not measured here), and a real ARTEX scan through a dedicated proxy. 

**Decisions made while building stage 2.** The runner, not compose, owns these containers (it already owns every sandbox's network and containers, and compose cannot make one per sandbox). They carry no `dsh-cloud.role` label, because `attachShared` attaches every container with a role label to every network of that kind. They are not stopped when the sandbox stops: the network persists, so does the proxy (about one small process per ARTEX sandbox; reconcile would otherwise need to know whether the sandbox runs). A setting is the operator's, read at the runner's start, so changing it (`scripts/egress-scope.sh --artex`) restarts the runner and every proxy is replaced within about 15 seconds; this is the same "stale, replace, keep the data" pattern as `TARGETS_LABEL`, with a hash label. The proxy is created from an environment the runner builds, never from a request.

**Rolling out stage 2 on an existing stack.** `scripts/vps/deploy.sh` already starts with `--remove-orphans`, so the old shared `egress-proxy-artex` container is removed; `scripts/restart.sh` does the same. After a hand-made `docker compose up -d` it stays running (harmless: the runner takes it off every ARTEX network, and it holds no sandbox's traffic); remove it with `docker rm -f dshcloud-egress-proxy-artex-1`. Existing ARTEX sandboxes need no recreation: the runner makes their proxy on the next start or reconcile round and puts it at the address their `/etc/hosts` already holds. Sandboxes lose web access for a moment while that happens.

### Left out of this design, deliberately

- The full "engagement" concept from S6-14 (client name, authorization reference, dates, address ranges) — the user asked
  for domain verification specifically; a bare per-user domain list is simpler and sufficient for this.
- Re-verification over time (catching a domain changing hands after the TXT record is removed) — noted as a later
  improvement, not core to a first version.
- Any admin-facing view of all accounts' verified domains — useful later for abuse review, not required to satisfy the two
  things asked for here.

## Verification

- `tests/run.sh unit` after each of the three stages above.
- Docker suites in `tests/egress-proxy/`, `tests/runner/`, and `tests/phase4` (isolation): updated for per-sandbox proxy
  containers rather than a shared one; new cases for verified-domain reachability and cross-account isolation, in the style
  of `tests/egress-proxy/scope-limits.test.mjs`.
- A browser check of the new Domains page as a real user: declare a domain, see the TXT instructions, verify, see status
  change.
- Think-like-an-attacker pass before calling it done: who can declare/verify a domain for an account that isn't theirs
  (session-scoped, should be impossible); what happens with a hostile domain string (oversized, control characters, a name
  that resolves to a private address — still refused downstream by the unchanged proxy filter); whether the verify-check
  endpoint can be hammered as a DNS-lookup oracle (rate-limited, audited); whether one account's declared domain can ever
  reach another account's sandbox (no — each proxy container is created from that one account's own computed list only).

**Status, stage 3 (2026-12-20, branch `feature/verified-domains-egress`):** built. Runner: `common/hostname.js` (one exact-DNS-name check shared by gateway and runner), `buildProxySpec(cfg, id, extraHosts)`, `Networks.setProxyHosts`, create body `egressHosts`, `GET ...?egressHosts=`, `PUT /v1/sandboxes/:id/egress`; the account's hosts are also scan targets (resolved into `/etc/hosts` and the targets label). Gateway: `RunnerClient.setEgress`, `SandboxManager.egressHostsOf` and `syncEgress`, calls from the verify and remove handlers and from `cli.js domains revoke`. Verified: unit tests with in-memory fakes (`tests/runner/artex-egress-hosts.test.mjs`, `tests/gateway/domain-egress.test.mjs`), with two defences (the list set before start, the busy guard) shown to fail their tests when removed. **Verified on the VPS (2026-12-22, by the owner, real Docker daemon, after fixes #117 to #119):** a verified domain is reachable from the ARTEX sandbox, and any other domain is refused by the egress proxy with 403. Only that outcome was reported; the revocation path on a real daemon, the exact restart timing and an ARTEX scan result were not recorded. **Not verified: the stage 2 live test (`tests/phase4/artex-dedicated-proxy.test.mjs`) does not cover extras yet**, DNS rebinding between verification and use (the runner resolves a name once, when the container is made, and refuses private and metadata addresses; the proxy filters again per connection), and the behaviour of a verified name whose address later changes (it stays pinned in `/etc/hosts` until the next recreate).

**Decisions and limits of stage 3.**
- Exact names only. Verifying `app.example.org` allows `app.example.org`, not its subdomains and not the apex; a wildcard cannot be declared.
- At most 10 hosts per proxy (a runner limit, equal to the per-account cap); the runner re-checks every host as an exact lower-case DNS name before it reaches an environment variable, so a compromised gateway cannot inject an option or a list separator.
- A proxy made by stage 2 has the same settings hash when the account has no domains, so upgrading replaces no proxy. The extras live in a label (`dsh-cloud.egress-extra`); when the runner is asked to ensure a proxy without a list (reconcile, a start), it keeps the list the proxy already has instead of wiping it.
- If the gateway cannot reach the runner when a domain is verified, the person still gets their answer, `domain.egress_sync_failed` is audited, and the list is pushed again at the next start of the sandbox. A removal that fails that way keeps the name allowed until then; this is the one place where "revoke" is not immediate, and `domains revoke` says so and exits non-zero. Not built: a background retry.
- The harness (`dsh`) kind is untouched: it has no dedicated proxy and `egressHosts` is refused for it.

**Found on the first real deploy (2026-12-21): `PUT egress` -> 502 "Address already in use".** An ARTEX sandbox whose network predated the kind label still had the open shared proxy attached, on the address the dedicated proxy is pinned to. The sandbox-start path detaches such a proxy, but the gateway sets the list before it starts the sandbox, and `setProxyHosts` skipped the detach, so Docker refused the attach and the start failed. Fixed: `setProxyHosts` now runs the same clean-up (`attachShared(name, 'artex', hosts)`). The in-memory fake daemon could not produce Docker's address conflict, so no earlier test saw it; the fake now refuses a second container on an address, and `tests/runner/artex-egress-hosts.test.mjs` reproduces the server's state (verified to fail without the fix). Lesson: the first deploy over an existing network is a case to test on a real daemon, which the stage 2 live test does not cover (it starts from fresh networks).

