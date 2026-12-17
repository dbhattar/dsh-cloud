# Research: ARTEX as a sandbox kind

Written 2026-12-12; spike results added 2026-12-13. The first sections are **read in source** (nothing was run); the section "Spike results" is **measured**, in the Lima VM (aarch64, 4 CPUs, 6 GB, Docker 29.10, gVisor `runsc`), with a throwaway PostgreSQL, a throwaway ARTEX panel and a throwaway target container, all removed afterwards. Source: a shallow clone of <https://github.com/BaaRai/ARTEX> at commit `ad8d12f` (2026-12-12), read in a throwaway directory outside this repository: `README.md`, `INSTALL.md`, `SECURITY.md`, `docker-compose.yml`, `.env.example`, `LICENSE`, and the titles and openings of `docs/`. Every claim below is "read in source" unless it says otherwise. This is the first row of the spike in [plan-sandbox-kinds-questions.md](plan-sandbox-kinds-questions.md) (section 3), and it changes the answers to several of that document's questions.

## What ARTEX is

A self-hosted, LLM-driven **penetration-testing platform**: its own README calls it "autonomous penetration testing" and "multi-agent offensive security". A planner splits a goal into intents, workers run real scanning tools against a target, and findings are tied to captured HTTP traffic. It is one Go binary with the Next.js UI embedded, a PostgreSQL database, and your own model endpoint (Anthropic- or OpenAI-compatible, or Ollama). Licence: **AGPL-3.0**. Its own `SECURITY.md` says: "ARTEX is an offensive-security tool. Test only against your own deployment in a lab, systems you own, or targets explicitly authorized in writing."

## How it is deployed (docker-compose.yml)

| Service | What it does | Needs from the host |
| --- | --- | --- |
| `postgres` (16) | the database | a volume |
| `artex` (the panel) | web UI on `:8787`, a recording proxy on `:8788`, the API | volumes for `data/`, `keys/`, `skills/`; talks to the runner and the database |
| `artex-runner` | starts and stops the per-task containers | **the host's Docker socket**, `CAP_CHOWN`, its own internal network |
| `artex-worker` (built, not run by compose) | one disposable container per task, where agent commands run | created by the runner on demand |
| `artex-egress-proxy` (built, not run by compose) | one per task, checks each request against the task's scope, then forwards it through the recording proxy | created by the runner on demand |

It also builds `artex-mcp-rea` and a Ghidra image on request. Agent commands run in the workers when `ARTEX_SANDBOX=required` (the default). `ARTEX_SANDBOX=off` is an explicit degraded mode where they run in the panel's own container, with "a loud startup banner". Docker Desktop needs an extra overlay file or the panel "crash-loops on the isolation self-test". Image builds are from source (Go 1.26, Node 22, many tool packages; the repository is 37 MB).

## Answers to the open questions (Q1 to Q5), as far as reading goes

| Question | What the source says | Confidence |
| --- | --- | --- |
| Q1 how users reach it | A web UI on `:8787` behind a first-visit setup token and its own user accounts. Whether it works behind our path-prefix proxy, sets cookies we would break, or sends `X-Frame-Options` was **not checked** | UI: read. Framing: unknown |
| Q2 who builds the image | The repository's owner is not this project's owner (`BaaRai`; the owner's own account is `dbhattar`). Whether it is a fork or a third-party project the owner trusts is **not known to me**. It builds from source, and its compose file says it avoids third-party image names on purpose | unknown: ask |
| Q3 model API | `ARTEX_LLM_PROVIDER`, `ARTEX_LLM_MODEL`, `ARTEX_LLM_BASE_URL`, `OPENAI_API_KEY`, so an OpenAI-compatible base URL (our llm-proxy) is configurable. Which calls it makes, and whether our token and model catalogue satisfy it, was **not run** | settings: read. Behaviour: untested |
| Q4 state | Files under `data/`, `keys/`, `skills/` **plus a PostgreSQL database**, and one workspace and audit directory per task on the host. That is more than our two volumes: option B or worse | read |
| Q5 network | The opposite of the harness. Its purpose is to reach **arbitrary targets** it scans, through a per-task proxy that enforces a scope. Our egress proxy is a filter; this kind needs a deliberately wide, per-user-scoped policy (the widest case in the questions document, option C) | read |

## Where it does not fit what we have

1. **It is a fleet, not a container.** Our sandbox is one container with no Docker socket, run under gVisor, and the sandbox runner is "the only holder of the Docker socket" ([AGENTS.md](../AGENTS.md), [plan.md](plan.md)). ARTEX's own runner needs that socket to start its workers. Giving a second socket holder to a per-user stack contradicts a security property that has a test. Nested Docker inside a gVisor sandbox was not tried and is not expected to work.
2. **A PostgreSQL per sandbox.** It must be a second container (or an in-sandbox process), with its own volume, backup and delete handling. The registry supports one container per kind today.
3. **Capabilities and the network.** Scanners need raw sockets and similar; our sandboxes drop every capability and sit on an internal network whose only exits are the llm-proxy and the egress filter.
4. **The size of the image and its supply chain.** A large from-source build with many bundled tools, to be pinned by digest like the harness ([build-pinning.md](build-pinning.md)).

## The question that comes before the architecture

Hosting this for other people is not like hosting the harness. The product's purpose is to attack systems, and users would run it **from this service's servers and addresses**. That raises things only the owner can decide, and none of them is solved by engineering:

- **Authorization.** Who may use it, how they show they are allowed to test their targets, and what the terms of use say. ARTEX's own scope and approval gates help a user stay in scope; they do not make the hosting operator safe from a user who points it at someone else.
- **The host's rules.** A VPS or network provider's acceptable-use policy usually forbids scanning and attack traffic from its addresses. This was **not checked** against any provider.
- **Abuse handling.** Per-user rate limits, an audit trail of targets, quick suspension, and a way to receive and act on a complaint.
- **AGPL-3.0.** Running it unmodified for others is allowed. Modifying it and offering it over a network requires offering those users the modified source (section 13). The owner's licence position was not reviewed here, and this is not legal advice.

## Options

| Option | What it is | Verdict |
| --- | --- | --- |
| A. Not a kind: leave it self-hosted | The workspace does not host ARTEX. Users who want it run it themselves, with the instructions in ARTEX's own `INSTALL.md` | Cheapest and safest; no new risk for the service |
| B. Single-container kind, `ARTEX_SANDBOX=off` | Run the panel in our sandbox (our gVisor, read-only root and dropped capabilities are the isolation) with its database as a second process or sidecar, no runner, no Docker socket | The only form that keeps our security properties. Needs a spike for the database, raw-socket tools, egress, and the degraded mode's meaning. Still needs the policy decisions above |
| C. Full stack per user (panel, runner, workers) | Reproduce ARTEX's own compose per user, with a Docker socket per stack | Not recommended: it breaks "the sandbox runner alone holds the socket", multiplies containers and networks per user, and is the highest-risk form |

## Recommendation

*(Written before the spike; see "Spike results" above, which answers its technical question: option B is feasible.)*

Do not start building an ARTEX kind yet. First decide the policy questions in "The question that comes before the architecture". If the answer is to host it, the next step is a **bounded spike of option B** in the Lima VM with a throwaway sandbox and no real user data, against a target the owner controls (a local test target, never a third party), to measure: whether the UI works behind the gateway proxy, whether the database and tools run under gVisor with dropped capabilities, what the egress policy would have to be, and memory and start time. If the answer is to not host it, option A needs no work here.

## Spike results (measured, 2026-12-13)

**Setup.** The published image `ghcr.io/baarai/artex:0.7.1` (digest `sha256:4ff590c3234af26bfcfe0854456c5a99f19d66b81ba3c8853b3282a41f69c436`, arm64, pulled anonymously, **8.78 GB**), run under the same restrictions a sandbox gets from the runner: `runsc`, read-only root, `--cap-drop ALL`, `no-new-privileges`, 2 GB memory and no swap, 2 CPUs, 512 PIDs, an internal network, writable only on tmpfs for `/tmp`, `/app/data` and `/app/keys`. PostgreSQL `postgres:16-alpine` ran next to it as a separate container with the same restrictions. No Docker socket, no real model, no real user data, no third-party target: the only target was a throwaway container on the same internal network. Everything below was run unless it says otherwise.

| Question | Result |
| --- | --- |
| Does it start as the image ships (root)? | **No.** It crash-loops: `prepare the executor home: lchown /app/data/exec-home: operation not permitted`. ARTEX runs agent commands as an unprivileged uid, which needs `CAP_CHOWN` (and the source says setuid and setgid) that our sandboxes drop |
| Does it start as an unprivileged user? | **Not by default.** As uid 10001 it refuses to start: "agent isolation self-test failed ... Startup is fail-closed". It starts only with `ARTEX_ALLOW_UNISOLATED=1`, which ARTEX documents as "DEVELOPMENT ONLY". With it set it logs a warning banner and `/api/health` reports `isolation.mode: degraded` (shown to signed-in users as a banner in its UI). The banner says agent shells "may read the server's keys (JWT signing key, secret key), its config, its database credentials" |
| Does PostgreSQL run in a sandbox-shaped container? | **Yes**, as a non-root user (uid 70) with every capability dropped, read-only root and data on a tmpfs, under gVisor. About 130 MB with an idle database |
| Does it reach the database by name? | **No** under gVisor (Docker's DNS is not available), the same limit our runner already handles with `ExtraHosts`. With `--add-host postgres:<ip>` it connects and migrates |
| Start time and memory | Ready about 2 seconds after the database is. **56 MB** idle, **657 MB** after one Chromium page load (peak not measured under a real task) |
| Can the gateway sign in for the user? | **Yes in principle.** The first run prints a 32-character setup token in its log (like the harness's link). `POST /api/auth/init {password, setup_token}` returned a JWT; `/api/auth/status` went from `initialized:false` to `true`; the JWT worked as `Authorization: Bearer`, and an unauthenticated API call got 401. **Its browser UI keeps the JWT in `localStorage` (`artex_token`) and reads it from there, not from a cookie**, so the page needs the token placed there before it loads. The gateway's shell and the sandbox are the same origin, so the shell page could set it. **That bridge was not built or tried** |
| Can it be framed by our shell? | **Yes.** Responses carry `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self'`; our shell frames the sandbox on the same origin. Not tried through the real gateway proxy |
| Scanning tools under dropped capabilities | Worked: `curl`, `httpx`, `nmap -sT` (connect scan; slow, 13 s for one port), headless Chromium with `--no-sandbox` (page rendered), `nuclei` starts (v3.11.1; templates were not checked). **Failed:** `nmap -sS` ("requires root privileges"), as expected without raw sockets |
| Does the internal network keep it off the internet? | **Yes**: a request to a public site failed (`000`) |
| Is the live stack affected? | No. It stayed up throughout (gateway healthy). The spike's containers, network and the 8.8 GB image were removed |

**What this changes.** Option B is **technically feasible**: ARTEX runs in a locked-down gVisor container with the tools it needs, on a database that also runs unprivileged, and the gateway can complete its first-run setup. Four things must be accepted or built, none of which the spike hid:

1. **Its own agent isolation is off** (`ARTEX_ALLOW_UNISOLATED=1`), and ARTEX's banner says so on every page for the user. Our sandbox becomes the only boundary. That matches the harness (the agent has full run of its own sandbox, and the blast radius is that user's sandbox), but it is a deliberate departure from ARTEX's default, and the owner should read the banner's wording before agreeing.
2. **A database next to the panel.** Done as one derived image with a supervisor, so "one sandbox, one container" holds: see "The ARTEX sandbox image" below.
3. **The size and the memory.** An 8.8 GB image per host (pulled once, not per user) on a VM with 11 GB free is tight today; the default 1 GB limit is below the 657 MB-after-one-page peak plus the database and any real task, so this kind needs its own limits (the registry has `limits()` for this).
4. **The egress policy and the long-scan behaviour** from [the earlier answer](plan-sandbox-kinds-questions.md) are still design, not measurement.

## The ARTEX sandbox image (built and measured, 2026-12-13)

`sandbox-artex/` holds a derived image: the ARTEX image above, **unchanged and pinned by digest**, plus Debian's PostgreSQL and `sandbox-artex/entrypoint.sh`, a supervisor, so one sandbox is still one container (the answer to point 2 above). `scripts/artex-smoke.sh` builds it and checks it the way the runner would run a sandbox; it passed on the Lima VM (`runsc`, read-only root, no capabilities, internal network, named volumes). What it showed:

- **One container, unprivileged.** uid 10001, no effective capabilities. The supervisor starts PostgreSQL (data under `/data/artex/pg`), waits for it, creates the `artex` database once, starts ARTEX against it on `127.0.0.1`, and ends the container when either ends, so the gateway's crash watchdog sees a crash and restarts it. A stop request stops ARTEX first, then the database with `pg_ctl stop -m fast`: **a stop took 1.3 s and exited 0**.
- **State survives a restart.** The database, ARTEX's signing and secret keys (`/data/artex/keys`) and its data (`/app/data`) are on the two volumes. After stop and start: setup still done, the same password signs in (the user name is `ARTEX`), and the database is not created again.
- **PostgreSQL 15, not 16.** ARTEX documents 16; Debian bookworm, which the base image is built on, ships 15. ARTEX's migrations ran with no errors and the API worked, but only the checks in the script were run; nothing was run against 16-specific behaviour, and a real task was not run.
- **Idle size.** About 160 MB of memory in total (ARTEX plus the database), 67 processes, with a 1 GB limit. The image is **9.07 GB**.
- **Passwords.** The database password is made once from `/dev/urandom`, stored mode 600 on the volume, and never printed (checked in the log). An agent running inside the sandbox can read it, as the isolation banner says.
- **The sign-in is the same as before:** a one-time setup token in the log, `POST /api/auth/init`, then a token for `Authorization: Bearer`. The bridge that puts that token into the page is still not built.

**Three things that went wrong on the way, worth keeping:**

1. **A fresh named volume is root-owned**, so the first start failed with `mkdir: cannot create directory '/data/artex/keys': Permission denied`. The image now creates and owns `/data/artex` and `/app/data` (the base image declares `/app/data` as a volume but the directory does not exist in the image).
2. **`kill -INT` to a background job does not work in a non-interactive shell** (such jobs start with SIGINT ignored), so the first version of the shutdown hung. A test caught it; the supervisor now stops the database with `pg_ctl`.
3. **The Lima VM's disk filled to 100%** during the first build: pulling the 8.8 GB base left a failed build's layers in Docker's build cache (12.5 GB in all), with the live stack running on the same disk. It was recovered by pruning the build cache, which the owner approved; nothing but cache was removed and the stack stayed healthy. **Check `docker system df` and the free space before building this image** (the script says so). The VM has a 38 GB disk.

**Tests.** `tests/sandbox/artex-entrypoint.test.mjs` (6 tests, stub programs, no Docker): first start, second start, stop order, either process dying, a database that is never ready, and that the password is never printed. Checked to fail: printing the password and skipping the readiness wait each make it fail; the `kill -INT` version hung. `tests/scripts/artex-smoke.test.mjs` (4 tests, a fake `docker`): the refusals (no docker, no daemon, no gVisor, the container already exists) and that `--clean` touches only `dsh-artex-smoke*`. The real run of `scripts/artex-smoke.sh` is by hand and needs gVisor and about 20 GB; it was run once on the Lima VM, all 18 checks passed, and a wrong image (`alpine:3`) made it fail with "did not become ready" and clean up.

**The kind in the registry (built 2026-12-13, off by default).** `artex` is now an entry in `common/kinds.js` and `runner/src/kinds.js`; it can be created only when `ENABLED_KINDS` on the gateway lists it (the default is the harness only, so nothing changes for anyone until the operator turns it on). What it does:

- **Runner.** Image `ARTEX_SANDBOX_IMAGE` (default `dsh-artex:latest`; the image is about 9 GB and is **not** built by the compose file: `scripts/artex-smoke.sh` builds it), volumes at `/data/artex` and `/app/data`, its own limits (`ARTEX_MEMORY_MB` 2048, `ARTEX_CPUS` 2, `ARTEX_PIDS` 512, against the harness's 1024, 1 and 256), and the same hardening as every kind (tested field by field). Its model is the llm-proxy as an `openai` provider with this sandbox's token (`ARTEX_LLM_BASE_URL`, `OPENAI_API_KEY`, `ARTEX_LLM_MODEL`, and the proxy's address in `ARTEX_LLM_PRIVATE_ENDPOINTS`, which ARTEX requires for a private address), so it needs no key of its own and is metered like the harness. Web traffic goes through the egress proxy like the harness's.
- **Gateway sign-in (`artex-token`).** After the panel is up the gateway asks `/api/auth/status`; on a first run it reads the one-time setup token from the console and sets the account up with a password; later it signs in with that password (user `ARTEX`). The password is `HMAC-SHA256(RUNNER_SECRET, "artex-account|<sandbox id>|<volume key>")` in hex (64 characters; ARTEX accepts 12 to 72 bytes), so the gateway needs to store nothing, and the user and the agent inside the sandbox never see it. **Rotating `RUNNER_SECRET` locks the gateway out of existing ARTEX accounts**, because the password lives on each sandbox's volume. The runner secret is a second use of one key, kept apart by the label in the HMAC input; a dedicated key is cleaner and is listed in the gaps.
- **The proxy** now sends the sandbox's session as `Authorization: Bearer <token>` on every request, including Server-Sent Events and WebSocket upgrades (a browser cannot add a header to those), plus the marker cookie ARTEX's UI route guard needs, and drops any `Authorization` and cookies the browser sent. The token lasts 7 days; the gateway renews the sign-in after 6. The harness kind has no extra headers and behaves as before.
- **A definite refusal** (setup 403, sign-in 401, no session token in the answer) ends the start at once instead of being retried until the timeout, which for ARTEX would count against its login limit. Error messages never carry what ARTEX answered.

**The browser sign-in bridge (built 2026-12-13).** ARTEX's page keeps its session in `localStorage` under `artex_token` (read from its source: `web/src/lib/auth.ts`, `api-fetch.ts`) and its route guard, which runs in the sandbox, wants the marker cookie. The gateway's proxy already supplies the `Authorization` header and the cookie on every request, so the page never needs the real token. It only needs the key to exist, and reads the account name from the payload. The shell therefore writes a **placeholder** (a JWT-shaped string with `{"sub":"ARTEX"}` and a fake signature, `browserState` on the kind in `common/kinds.js`) into `localStorage` before the frame loads, and the real session stays in the gateway, out of reach of any script in the page. The active sandbox's `browserState` comes with `GET /gw/api/sandboxes`; `gateway/web/src/bridge.ts` writes it, removes it again when the active sandbox is of another kind, and reloads the frame once if the list arrived after the frame had already loaded (otherwise the page would stay on ARTEX's own sign-in). Verified in a real browser against a stand-in that plays ARTEX's page and API (`tests/ui/artex-signin.test.mjs`): the server received the real token and the marker cookie, the real token appears nowhere in the page, and the late-list path works. **Not verified:** against the real ARTEX page (its Next.js app may also write or clear the marker cookie, or call APIs that read the token elsewhere; `getCurrentUser` and the 401 handler were read, not run). The `localStorage` is shared by every sandbox on the gateway's origin, which is harmless here: the placeholder is the same for all ARTEX sandboxes, and the proxy adds the session of whichever sandbox the request goes to.

**Publishing the image (built 2026-12-14, never run on GitHub).** A separate manual workflow and a deploy verb release the image by digest without touching the five-image release: [deploy-images.md](deploy-images.md#the-artex-image).

**Egress policy (built 2026-12-14; unit-tested, not run against the real image or a real scan).** Before this change an ARTEX sandbox shared the harness's open egress proxy: any public host on ports 80 and 443 was reachable unless the operator had set `EGRESS_ALLOW_HOSTS`, so a user could point ARTEX at anyone's site. Now:

- **Default deny.** A second instance of the same egress-proxy image, `egress-proxy-artex`, runs in **strict scope** (`EGRESS_SCOPE_STRICT=1`): with `ARTEX_EGRESS_ALLOW_HOSTS` empty it reaches only the base list (git, package registries, vulnerability sources) and **no scan target**. The operator names the targets ARTEX sandboxes may reach (`scripts/egress-scope.sh --artex --set a.example.org,*.lab.example.net`, or `ARTEX_EGRESS_ALLOWED_PORTS` for ports besides 80 and 443). The proxy still refuses private, loopback, link-local and metadata addresses, so **a target on a private address cannot be scanned** (deliberate: that filter protects the host and the other networks).
- **The network is the boundary.** ARTEX runs autonomous tools that can set any proxy variable, so pointing its environment at the strict proxy is not enough. The runner attaches the ARTEX proxy to the networks of ARTEX sandboxes and **never attaches the open `egress-proxy` to them** (`ROLES_WITHOUT` in `runner/src/network.js`; a network that already has it loses it at the next start). An ARTEX sandbox is not even given the open proxy's address. The ARTEX proxy is attached to no other kind's network. With `ARTEX_EGRESS_PROXY_URL` empty an ARTEX sandbox has no web access at all.
- **Scope is per kind, not per person.** Every ARTEX sandbox on the server can reach the same operator-named targets. Letting each person declare their own targets, with proof of ownership (DNS record or a file on the site), an authorisation record and an acceptable-use acceptance, is phase 6 (S6-14 to S6-16, [plan-phase-6.md](plan-phase-6.md)) and needs the owner's decisions on terms and verification first. Until then the operator is the only party who can authorise a target, which is the safe place to start.
- **ARTEX's own scope is advisory here.** In its normal deployment ARTEX runs a per-task egress proxy that enforces the scope a user types into it. With its isolation off (our option B) that proxy does not run, so what the user types into ARTEX narrows nothing; **only our proxy limits where it can connect**.
- **Checked:** the proxy's strict mode, including through the real proxy server with a local target (`tests/egress-proxy/scope-limits.test.mjs`); which environment and which hosts an ARTEX sandbox is given, which networks get which proxy, the removal of the open proxy from an existing ARTEX network, and the config rules (`tests/runner/kinds.test.mjs`, `tests/runner/kind-networks.test.mjs`); the compose service's shape (`tests/sandbox/pins.test.mjs`); the operator script (`tests/scripts/egress-scope.test.mjs`).
- **Not checked:** the Docker suites (the live isolation of an ARTEX network, that the sandbox really cannot reach the open proxy, the strict proxy over a real network); whether ARTEX's tools honour `HTTP(S)_PROXY` (nuclei, httpx and curl do; a tool that ignores it has no network at all, which fails closed); that ARTEX's own model and update calls need nothing beyond the llm-proxy (the update check is off); any scan against a real target.
- **Known gap:** only HTTP and HTTPS can be proxied, so port scans and other raw protocols do not work (they did not under gVisor anyway, see the spike results above).

**Still to do for a working kind**: run the real image through the connector and this bridge (needs VM disk space), a dedicated key for the account password, how the running cap and the busy signal treat a long scan, per-person targets with verification (phase 6), and the policy decisions.

## Driving ARTEX from a phone (read in source, 2026-12-16; nothing run)

ARTEX has its own chat bridge (`docs/chat-bridge.md`, `chatbridge/`, `server/chatbridge*.go`): **Telegram only**, configured by an administrator in its UI, polling outward. It is not usable in our sandbox as it is (the strict egress proxy refuses the Telegram API, the bot token would sit on the user's volume, one bot per sandbox), and it has no SMS. The REST routes it uses are open to a client with the gateway's session token: list and create tasks, pause and resume (`/api/tasks/{id}/control`), the main-agent chat (`POST /api/chat`), pending approvals and their decision (`/api/intercept/pending`). The plan for using them from the gateway, and the risks of starting a scan by text, are in [design-chat-channels.md](design-chat-channels.md#4-artex-over-sms-what-is-different-and-dangerous).

## Not verified (after the spike)

Behind the real gateway proxy (headers kept, Server-Sent Events and any WebSocket), a real task end to end (needs a model endpoint: our llm-proxy through `ARTEX_LLM_BASE_URL` was not run), memory and CPU under a real scan, nuclei templates and whether the tools need the internet, `nmap` and other raw-socket tools (do not work), whether the project is the owner's own or a third party's, the policy questions in "The question that comes before the architecture", and the 8.8 GB image's own contents and supply chain.

## Not verified (before the spike)

What the first sections claim without running: whether the panel works in a frame or behind a path prefix, its WebSocket needs, whether it runs under gVisor, whether `ARTEX_SANDBOX=off` is workable with a sidecar database, how large the images are, and whether the project is the owner's own or a third party's.
