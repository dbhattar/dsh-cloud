# Design: ARTEX as a managed scan service, not a sandbox the user logs into

Written 2026-12-22. **Status: design only. Nothing here is built.** Claims are marked **(read)** (read in source, not run), **(reported)** (told to us by the owner from a real run, not measured by us) or **(assumed)**. ARTEX facts come from an untrusted clone of `baarai/artex` at commit `1a42d61` (2026-12-22, after release 0.7.2), read with `git grep`; none of it has been run by a script of ours. The spike in the last section exists to turn the open ones into measurements.

Related: [research-artex.md](research-artex.md) (the tool and today's `artex` sandbox kind), [design-verified-domains.md](design-verified-domains.md) (which targets an account may scan), [design-pentest-pipeline.md](design-pentest-pipeline.md) and [design-pentest-auto-trigger.md](design-pentest-auto-trigger.md) (the operator's own scans, whose results sanitiser and ARTEX questions U1 to U6 this document reuses), [plan-phase-6.md](plan-phase-6.md) (D2, S6-14 to S6-16), [security-review.md](security-review.md).

## Summary

Today an account that has the `artex` kind gets a whole ARTEX panel in its own sandbox and signs in to it through the gateway. This document proposes the opposite: **the user never sees ARTEX.** They use a **Scans page** in our UI: pick one of their verified domains, pick a scan type and a time limit, press start. The gateway runs ARTEX under the hood, on an operator-owned instance, collects the findings and the report, cleans them, stores them against the account, and shows them in our UI.

Three decisions carry the design:

1. **The gateway, not ARTEX, is the tenant boundary.** ARTEX has no per-user data (below). Every job, finding and report is stored in the gateway's database under one account, and ARTEX is only ever called by the gateway.
2. **One scan, one throwaway instance** (option A below), not one shared instance. "Reuse" means one operator-owned kind, a queue and a pool size, not shared state between users.
3. **The target comes from the account's verified domains and nothing else.** The user cannot type a scope, a proxy, an approval rule or a free target. The gateway fixes every ARTEX setting that decides what the scan may touch.

## Why not give users the ARTEX panel, and why not share one panel

Found by reading the 2026-12-22 source **(read)**:

- **ARTEX has no per-user data.** The `tasks` table in `db/schema.sql` has no user or owner column; `users` exists to sign in. The 313 signed-in routes in `server/server.go` all use one permission, `perm.Authenticated` (7 more are public), so any signed-in ARTEX user can list, read and control every task and finding. The `companies` table groups assets; it is not access control. Two accounts on one panel would see each other's targets and findings.
- **Our kind runs ARTEX with its own isolation off** (`ARTEX_ALLOW_UNISOLATED=1`, `ARTEX_SANDBOX=off`), because ARTEX's isolation needs root, capabilities and the Docker socket, which our sandboxes do not have ([research-artex.md](research-artex.md)). The panel's banner says agent shells run with the server's identity and may read its signing and secret keys and its database credentials. With one user per sandbox the blast radius is that user's own sandbox. With a shared panel, hostile content on user A's target could steer the model into reading user B's targets and findings from the same database.
- **ARTEX does have a real isolation mode**: a panel that holds the secrets, a runner that holds the Docker socket, and one disposable worker container plus one egress proxy per task ([ARTEX `docs/SANDBOX.md`](https://github.com/baarai/artex/blob/main/docs/SANDBOX.md), read). Using it means our runner would have to serve ARTEX's runner protocol; the Docker socket stays with our runner only ([AGENTS.md](../AGENTS.md) and [runner/README.md](../runner/README.md)).

## Options

| | How | Isolation between users | Cost and risk |
| --- | --- | --- | --- |
| **A. One throwaway instance per scan (recommended first)** | The existing `artex` kind, owned by an operator account. A job creates an instance, runs one task, the gateway exports the results, and the instance and its volumes are removed. A pool size caps how many run at once | Strong: nothing from one user survives for the next, and the degraded-isolation warning is contained to one scan of one user's own target | A new instance per scan: start-up time and a 2 GB, 2 CPU instance per running scan (unmeasured). No change to ARTEX. Concurrency is the pool size |
| B. One shared ARTEX in its real sandbox mode | Our runner implements ARTEX's runner API; the panel is long-lived, workers are per task | Strong if the runner is done right; tenancy is still ours (see above) | Best density; the largest build; ARTEX's runner API is not read yet, and its workers under gVisor are not tried |
| C. One shared degraded instance | The kind as it is, shared | **Not acceptable** for several users | — |

Option A needs nothing from ARTEX and reuses what already exists: the kind, the runner's per-sandbox egress proxy for exactly the verified names ([design-verified-domains.md](design-verified-domains.md)), and the llm-proxy token per sandbox. B is the density upgrade once there is a measured reason.

## Architecture

```mermaid
flowchart LR
  subgraph user["Account's browser"]
    UI["Scans page<br/>start, watch, read results"]
  end
  subgraph gw["Gateway (the tenant boundary)"]
    API["Scans API<br/>session, same-origin, limits"]
    DB[("scans, findings, reports<br/>per account")]
    Q["Job queue<br/>per-account and global limits"]
    SAN["Sanitiser<br/>untrusted model and target text"]
  end
  subgraph run["Runner (sole Docker socket holder)"]
    INST["Throwaway ARTEX instance<br/>one scan, own network,<br/>own egress proxy"]
  end
  LLM["llm-proxy<br/>token for this job, metered to the account"]
  TGT["Target: a verified domain"]
  UI --> API
  API --> DB
  API --> Q
  Q -->|create, with the one verified host| INST
  Q -->|API calls as the only ARTEX client| INST
  INST --> LLM
  INST -->|strict egress proxy| TGT
  INST -->|findings, report| SAN
  SAN --> DB
```

### A job

```mermaid
flowchart TD
  S1["queued"] --> S2["starting<br/>instance created, signed in"]
  S2 --> S3["running<br/>task created with fixed settings"]
  S3 --> S4["collecting<br/>findings and report read"]
  S4 --> S5["done"]
  S3 -->|time limit, cancel, or ARTEX failed| S6["stopped or failed<br/>partial findings kept"]
  S6 --> S4
  S5 --> S7["instance and volumes removed"]
  S6 --> S7
```

The gateway keeps the job's state in its own database, not in the instance, so a gateway or runner restart resumes the job: the existing reconcile loop already finds instances by label, and a job whose instance is gone is marked failed with what was collected.

## What the user sees and sets

Mapped to ARTEX's task fields (`createTaskReq` in `server/server.go`, **read**):

| In our UI | ARTEX field | Decided by |
| --- | --- | --- |
| Target: one of the account's verified domains | scope, `company` and goal text are built by the gateway from it | gateway; the user picks from a list, never types a host |
| Scan type: web and API, authenticated access, external surface | `coverage_profile` (`web_api`, `auth_access`, `recon_surface`) with `task_mode: coverage` | gateway maps a fixed menu |
| Time limit, within a cap | `timeout_seconds` | user, capped by plan |
| Optional test credentials for the target | `credentials[]` (`domain`, `username`, `password`, `note`) | user; see "Credentials" |
| Optional notes for the scanner | appended to `goal` inside a fixed template | user, length-limited, treated as untrusted ([threats](#thinking-like-an-attacker)) |
| Start, cancel | task create, `POST /api/tasks/{id}/control` | user |
| Results: findings with severity, class, endpoint, evidence; the report; an export; "retest this finding" | `GET /api/exploration/findings`, `/findings/{id}`, `GET /api/report?task=`, `POST /api/exploration/findings/{id}/retests` | gateway reads, sanitises and stores; user reads our copy |

**Not exposed:** chat, intercept and approval rules, scope edits, custom tools and MCP servers, model profile choice, Turbo and the target gate. The gateway sets them, always explicitly: in the source `Turbo: req.Turbo == nil || *req.Turbo` **(read)**, so an omitted `turbo` means **on**, while ARTEX's README says Turbo is off by default. The gateway must send `turbo` and `target_gate` in every create call and a test must check it.

## Limits, cost and capacity

- **Per account:** one running scan at a time at first, a daily count, a time cap, and targets only from the verified list (itself capped at 10 per account). A refusal is audited once.
- **Global:** a pool size (instances running at once) and a queue length; a full queue answers "try later" without creating anything.
- **Model cost is large, and the current quota will not hold it.** One real ARTEX run the owner reported on 2026-12-22 used 90 model turns over 23 minutes and **7,054,500 input tokens (6,836,096 of them cache reads) and 77,435 output tokens (reported)**. The llm-proxy default is `DAILY_TOKEN_QUOTA=500000` and `MONTHLY_TOKEN_QUOTA=5000000` per account, so a single scan would use more than the whole day, and most of a month. Whether cache reads count against the quota depends on the provider's `usage` field and was not checked. Scans need their own token budget per job and per day, set from measurement (spike S0).
- **Instance cost (unmeasured):** the kind's limits are 2 GB and 2 CPUs; the image is about 8.8 GB (0.7.1) and its start-up time (database creation, ARTEX start, sign-in) is not known. A warm spare is an option if start-up is slow.

## Credentials the user gives for a target

The user's test account on the target is a secret of theirs. It is sent once over HTTPS, stored encrypted in the gateway (a key from the runner secret family, never the database alone), passed to the instance only at job start, shown back masked, and deleted with the instance and, on request, from the gateway when the job ends. It never appears in logs, the audit trail, error text or the findings the user reads. The scanner can read it (it must), so a scan with credentials runs against a target the user owns: this is what verified domains are for. Whether ARTEX writes a credential into a report or a finding is unknown and is part of the sanitiser's job and of the spike.

## Thinking like an attacker

- **Who can call it?** Only a signed-in account, for its own jobs; another account's job id answers like one that does not exist. A browser write with a cookie is refused when its `Origin` is another site. ARTEX has no port reachable from a browser or from another sandbox: only the gateway reaches it, with credentials only the gateway can compute (as in `#artexPassword` today).
- **What if the input is hostile?** The target is an id of a verified domain row, never a string used in a command. Notes and credentials have a type, a size and a character set. Anything else is a plain 4xx.
- **The target is the attacker.** Everything ARTEX reads from a site, and everything the model writes about it, is untrusted. A page can carry instructions meant for the model (prompt injection). The instance is why that is survivable: it holds one user's one job, its egress proxy lists one host, its llm token is that job's, and it is removed when the job ends. Findings and reports are treated as text from the target: no HTML, no links followed, no content into a shell, a prompt or a notification unfiltered; the pentest pipeline's sanitiser design ([design-pentest-pipeline.md](design-pentest-pipeline.md)) is the starting point.
- **What if the caller is a script?** Starting a scan creates an instance and spends model tokens: per-account concurrency and daily limits, a global pool cap, an audit record for each start, refusal and stop.
- **What does it leak?** Another account's targets or findings (ruled out by one-job-one-instance and by per-account rows); ARTEX's keys (inside the instance, gone with it); the user's credentials (above); model content in logs (not logged, as for the llm-proxy).
- **What is the least it needs?** The instance has no route to the gateway, to other sandboxes or to the open egress proxy; it reaches the llm-proxy and one verified host only. The gateway needs the runner only to create, start, stop and remove, as today.

## Slices (each its own branch)

| Slice | What | Tests |
| --- | --- | --- |
| **S0 spike** (Lima VM, throwaway `spk-*` resources only) | Answer the unknowns below with measurements, in a doc | measured, not asserted |
| S1 | Gateway: `scans` table, API, audit, limits, the Scans page, against a **fake ARTEX** (the fake panel in `tests/gateway/domain-egress.test.mjs` is the pattern) | gateway tests; a browser check as a fresh user |
| S2 | Runner and gateway: the operator-owned throwaway instance per job (create with the one verified host, remove after), pool cap | runner tests with the in-memory daemon; one Docker test on Lima |
| S3 | Results: read, sanitise, store, show, export; retest (**built, retest only as "scan again"**, see below) | sanitiser tests with hostile findings (HTML, links, control characters, instructions to the model) |
| S4 | Token budget per job and per day in the llm-proxy for scan tokens (**built**, see below) | proxy tests |

## Unknowns the spike must answer

| # | Question | Why it matters |
| --- | --- | --- |
| 1 | Does a coverage-mode task with Turbo on and the target gate on run unattended to the end, or stop on an approval nobody answers (pentest U1)? | Whether a job can finish without a person |
| 2 | Time to start an instance on an empty volume (database, ARTEX, sign-in), and time to remove it | Pool size, warm spares |
| 3 | Real duration and tokens of a scan of a small site, by coverage profile, and whether cache reads count in the llm-proxy | Time caps and the scan token budget |
| 4 | Can scope be pinned so a task cannot widen it: the fields to send, and what the API does with a goal that names another host (recent commits seed exact-host scope from the goal and limit Turbo to the operator's scope) | The core safety property |
| 5 | What `findings/export` and `GET /api/report` return, which fields are stable, and whether a credential can appear in them (pentest U3, U4, U6) | Sanitiser and retest |
| 6 | What `control` does on cancel and on timeout: are partial findings readable afterwards | The "stopped" state |
| 7 | Does a 0.7.2 image build and run in our kind, and does a migrated 0.7.1 volume start (the 0.7.2 bump and what was read for it are in [research-artex.md](research-artex.md), section "Upgrade from 0.7.1 to 0.7.2", once that branch is merged) | A prerequisite for all of this |
| 8 | Is ARTEX's real sandbox mode (option B) workable under gVisor with our runner serving its API | Whether B is realistic later |

## Status

**S1 built (branch `feature/scans-gateway`):** the gateway side against a fake backend: `scans` table, `ScanManager` (states queued, starting, running, collecting, done, stopped, failed; the limits above; restart recovery), the API, audit, and the Scans page; **no real backend, so nothing is reachable in production**. Decisions taken in it that the owner may want to change: the task sent for every scan is `task_mode: coverage` with the chosen `coverage_profile`, `turbo: true`, `target_gate: false` (the spike saw a goal-mode task run unattended with those values; coverage mode with the gate on was not run); only two profiles are offered (`web_api`, `recon_surface`), because `auth_access` needs credentials; defaults are 3 scans a day per account, one at a time, 2 running and 10 queued overall, a time limit of 5 minutes to an hour. Tested: `tests/gateway/scans.test.mjs` (the state machine, limits, failures, a cancel during start, hostile input), `tests/gateway/scans-api.test.mjs` (session, origin, grant, ownership, hostile bodies and ids, the write limit), `tests/ui/scans.test.mjs` (real browser, fresh account, screenshots). Seven defences were each removed in turn and each made a test fail: ownership, the ARTEX grant, the write limit, the explicit `target_gate`, one scan at a time, the pool and verified-only.

**S2 built (branch `feature/scans-backend`):** the real backend, `gateway/src/scan-backend.js`, off unless `SCANS_ENABLED=true` (and ARTEX is in `ENABLED_KINDS` and the llm-proxy is configured; otherwise the gateway logs why scans stay off). One scan is one ARTEX container made through the runner under an id in a reserved range (`common/scan-ids.js`: 900,000,001 up, nine digits, far above account sandbox ids), with its own network, its own egress proxy, its own volumes and its own model token. The runner decides what such an id may reach **from the id alone**, so the rule survives a reconcile round, a restart and a changed host list without another label: its proxy allows **its one verified host and the base list, never the operator's `ARTEX_EGRESS_ALLOW_HOSTS`/`PENTEST_TARGET_HOST`**, its `/etc/hosts` and targets label carry only that host, and the runner refuses (400, nothing created) an id in the range that is not an ARTEX sandbox with exactly one host, on create and on `PUT .../egress`. The gateway signs in to the instance with a password derived from the runner secret under its own prefix, creates the task from `buildTask`, reads a status and four counts, pauses on stop, and removes container, network, volumes and token at the end; a **sweep** (at start and every ten minutes) removes instances whose scan is over or unknown, so a crash between "scan ended" and "instance removed" leaves nothing. `RunnerClient.list()` hides scan instances from the sandbox manager, so the idle stop, eviction and disk rules never touch them. Tested without Docker: `tests/runner/scan-instance.test.mjs` (the one-host rule, refusals, reconcile, an ordinary id unchanged), `tests/gateway/scan-backend.test.mjs` (a fake runner, fake model client and a fake ARTEX panel over real HTTP: what it asks for, sign-in, the task, state mapping, counts, stop, removal, sweep), `tests/gateway/scan-ids.test.mjs`, and the manager's sweep in `scans.test.mjs`. Six defences were removed in turn and each made a test fail (the list filter, the token revoke, the volume wipe, the final refusal, the failed-state mapping, the sweep audit), and three more in the runner (the proxy rule, the target rule, the create refusal).

**Live check, 2026-12-23 ([research-artex.md](research-artex.md#live-check-of-the-managed-scan-path-2026-12-23)):** the real `ScanManager` and `ArtexScanBackend` ran five scans against the real ARTEX image on Lima with a stand-in for the runner: start, poll, collect, cancel, time limit, removal and the job budget all worked, and a scan of a demo app found its 6 seeded problems and stored them. Still **not** run live: the real runner and egress proxy, the HTTP routes and page against a real scan, a task that finishes by itself, and a real third-party target. Two findings to act on: ARTEX stays `running` after the budget is spent (the scan then lasts until its time limit), and a target that does not serve HTTPS yields nothing, because the task names `https://HOST`. The paragraph below was written before the live check and is kept for what it still leaves open.

**S2 was not verified live when it was built.** Nothing here ran against a real runner, Docker daemon or ARTEX. In particular: that ARTEX's task statuses are what the mapping assumes (only `created`, `running` and `paused` were seen in the spike; `done`, `completed`, `timeout` and anything with `error`, `fail` or `crash` are read as finished or failed, and an unknown word counts as running, so the time limit ends it), that `GET /api/tasks` answers a list (or `{tasks: [...]}`) with the instance's one task first, that a pause leaves the findings readable, the real start-up time with the 180 second ready timeout, the removal of the network with its proxy, and the end-to-end path through the gateway. To check on the VPS or Lima with `SCANS_ENABLED=true`: start a scan of a verified domain, watch `docker ps` for `dsh-sbx-9000000NN` and `dsh-egx-9000000NN`, check the proxy's `EGRESS_ALLOW_HOSTS`, cancel it, and see both containers, the network and the `dsh-data-9000000NN-*` volumes disappear. **Model use counts against the account's llm-proxy quota** until S4 (the spike used 2.1M tokens in 2.6 minutes; the default quota is 500,000 a day), so with the default quotas a scan stops early with a model error: raise `DAILY_TOKEN_QUOTA` and `MONTHLY_TOKEN_QUOTA` first, or wait for S4.

**S4 built (branch `feature/scan-token-budget`):** the llm-proxy gives a scan instance's token its own budgets, so a scan no longer eats the account's `DAILY_TOKEN_QUOTA`. The gateway issues the instance's token with `scan: true`; the proxy stores that on the token row and meters its calls against `SCAN_JOB_TOKEN_BUDGET` (3,000,000 per job, whole life, across days) and `SCAN_DAILY_TOKEN_QUOTA` (6,000,000 per account per UTC day), and **not** against the account's own allowance, which stays free for their own sandboxes (and the other way round). Scans still count toward the shared `GLOBAL_DAILY_TOKEN_BUDGET`, whose default (5,000,000) is below one scan's budget, so an operator running scans raises it. A scan has its own rate and concurrency slots in the proxy. Both budgets are admin policies. The two defaults are my guess from one spike run (2.1M tokens in 2.6 minutes; 7.05M input in the owner's 23-minute run), so **the owner should set them**; `3M` stops a long run early by design. Verified by proxy unit tests (each defence fails when removed, ten deliberate breakages), **not** against a live scan: whether ARTEX handles the `429 budget_exhausted` by pausing and ending the task cleanly was seen once in the spike (cap 2M, paused near 1.9M), and the gateway still ends the scan by its time limit or when ARTEX finishes, it does not read the budget. Not built: showing the budget used on the Scans page (S3).

**S3 built (branch `feature/scan-results`):** results. When a scan ends (done, stopped or failed) the gateway reads the task's findings from ARTEX as JSON (`GET /api/exploration/findings?task_id=`), reduces each one in `gateway/src/scan-findings.js` and stores the result in `scan_findings` **before** the instance is removed. What it keeps, per finding: severity (one of critical, high, medium, low, info), name, class, summary, evidence, status, verification and up to 20 affected assets; every field is plain text of a fixed maximum size (name 200, summary 2,000, evidence 8,000 characters), at most 200 findings, worst first. Control characters, text-direction overrides and zero-width characters are removed; unknown keys and non-text values are dropped; values that look like credentials (passwords, tokens, API keys, `Authorization` and cookie headers, JWTs, private keys) are masked and the name is kept ("DB_PASSWORD=[redacted]"). **ARTEX's Markdown report was not read in S3** (it is a document the gateway would have to render, so the gateway built its own exports from the sanitised fields); it is read since P5 as bounded, masked plain text and shown as text, never rendered, see [design-scan-ui.md](design-scan-ui.md#p5-the-scanner-report-on-every-finished-scan-featurescan-report). The page shows every value as text (no HTML, no links made from it). `GET /gw/api/scans/:id/findings` and `/export?format=md|json` answer only for the account's own scan (another account's id gets the answer for one that does not exist); an export is a download (`attachment`, a fixed file name with the scan id and no domain, `nosniff`, not HTML), and the Markdown export puts every scanned text in a code fence longer than any backtick run inside it, so pasting it elsewhere cannot add headings, links or HTML. Nothing from a finding is ever sent to a model. If the findings cannot be read the scan ends `collect_failed`; if they cannot be stored it ends the same way. **Retest is only "Scan again"** (the same domain, type and time limit as a new scan, with all the usual limits); a retest of one finding is **not built**, on purpose: it would put text the target wrote into the next task's goal, which is the prompt-injection path this design avoids. Checked by tests that each fail when their defence is removed (15 deliberate breakages), and in a real browser with a finding whose name is an `<img onerror>` tag (it shows as characters and runs nothing). **Not verified:** the real shape of ARTEX's findings JSON beyond the fields the spike showed (a list with `name`, `severity`, `vulnclass`, `summary`, `evidence`, `status`, `verification_status`, `assets`; a wrapped `{findings: [...]}` is also accepted, the `assets` shape is a guess and objects are read by `value`, `url`, `host` or `name`); whether the 1 MiB read limit of the backend is enough for a long scan (a longer answer would make collect fail, visibly); the credential masking (patterns, not a guarantee: a secret in another shape is stored and downloadable); findings of a stopped scan (paused task) were not read from a real one; no admin view of findings.

**Not done in S1, on purpose:** the instance (S2), credentials, and a retry or resume for a scan whose backend call failed (it ends `failed` with a reason). **Unverified:** the real timing of `poll`, how a backend reports a time-limit stop, and whether `tick()` every 5 seconds is the right cadence under load.

## Decisions for the owner

1. Option A first, B later if scan volume justifies it?
2. Targets limited to verified domains only, no free-form target (assumed above)?
3. Whether the user's optional "notes for the scanner" are allowed at all in the first release (they are the user's own prompt text, and an easy abuse and injection surface); the safest first release is no free text.
4. Is a scan part of every plan, or a separately budgeted feature (tokens, see above)?

## Spike results

Run on 2026-12-23 and written up in [research-artex.md](research-artex.md#spike-results-a-real-scan-through-our-llm-proxy-2026-12-23); one 2.5 minute scan of a demo app, stopped by a 2M token cap. What it settles for this design:

- **Unknown 7 (0.7.2 builds, a 0.7.1 volume migrates):** yes, and going back does not work (section "Spike results, 0.7.2 and isolation" there).
- **Unknown 2 (start-up):** ready in about 5 s on an empty volume, sign-in bridge unchanged. Removal was not timed.
- **Unknown 1 (unattended):** a goal-mode task with default settings started on creation and asked for nothing in 2.5 minutes. The coverage mode with the target gate on was not run.
- **Unknown 3 (cost):** about 2.1M proxy tokens in 2.6 minutes, 94% of ARTEX's input being cache reads, which the proxy counts. A scan budget must be sized in millions, metered by the proxy (ARTEX's own counter lags and undercounts by about 13%), and a job's token budget needs a margin for the in-flight overshoot (7% here).
- **Unknown 5 (report):** Markdown from `GET /api/report?task_id=`, JSON findings with evidence text, an outcome summary with tokens and wall time. The export formats and credential leakage are open.
- **Unknown 6 (stop):** pause works and keeps the findings; cancel and timeout were not tried.
- **New fact for the job design:** the goal must name the target or the task is refused, so the gateway must write the verified target into the goal.
- **Still open:** unknown 4 (pinning scope), unknown 8, and everything about finished scans.

## Not verified

Most of this document is still design. Run, once, in the spike above: start-up time, a goal-mode task starting unattended, token use through the llm-proxy for 2.5 minutes, pause, and the shape of the report and findings. Not run: a scan to its end, coverage mode, scope pinning, cancel and timeout, the export formats, ARTEX's runner protocol, the egress path, and anything through the gateway. The 7 million token figure is still a single reported run; the spike's own figure is a 2.6 minute window.
