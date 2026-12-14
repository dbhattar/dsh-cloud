# Several sandboxes per user

Written 2026-12-12. Status: **parts 1 to 3 of 4 built (the data and proxy tokens; the gateway and its API; the web UI).** Part 4 (kinds of sandbox) is planned here and not built.

A user can have more than one sandbox (one per client, for example: [plan-phase-6.md](plan-phase-6.md), "Engagements"), create and delete them from the web UI, and later choose a *kind* of sandbox. This page records what was decided, why, and what each part changes.

## Decisions (the owner's, 2026-12-12)

| Question | Decision | Consequence |
| --- | --- | --- |
| How does the browser say which sandbox it is using? | **One sandbox is active at a time, held on the server** (`users.active_sandbox_id`), not in a cookie, a path or a subdomain | Routing stays session to user to one sandbox; no path rewriting for the harness, no wildcard certificate. Two tabs cannot show two sandboxes at once: switching in one tab moves the other at its next request. |
| How many may a user create, and run? | **Created: no fixed number by design, but `MAX_SANDBOXES_PER_USER` (default 25, 0 = unlimited) is a guard rail; running: an operator setting** (`MAX_RUNNING_PER_USER`, default 1) | The bound that matters is the per-user disk cap, which now adds up all of a user's sandboxes. Stopped sandboxes keep their volumes, so they count. The default of 25 is a deliberate deviation from "unlimited": every sandbox is a Docker network, and an unbounded loop of creates from one account would use up the address pool; set it to 0 to remove the guard. |
| Network | **One internal network per sandbox** | One sandbox cannot reach another, even the same user's. Costs more networks (the default pool allows about 16,000 `/28`s). |

## The id scheme (part 1)

Everything that names a sandbox today (the container `dsh-sbx-N`, volumes `dsh-data-N[-key]` and `dsh-ws-N[-key]`, the network `dsh-net-N`, the runner's `:id`, the proxy's token) derives from one number that was the user id. That number is now the **sandbox id**:

- **A user's original sandbox has the same id as the user.** Nothing existing is renamed or moved: no container, volume or network, and `scripts/backup.sh` (whose pattern is `dsh-(data|ws)-[0-9]+(-[0-9a-f]{16})?`) still matches. The migration (`gateway/src/db.js`, at every start, `INSERT OR IGNORE`) gives every account without a sandbox row its original one, with the account's own volume key, or none for the older accounts that predate keys.
- **Every further sandbox has an id from 1,000,000 up**, from a counter (`sandbox_seq`, an `AUTOINCREMENT` table whose rows are deleted at once so its high-water mark is all that is kept). A number is never handed out twice, so a new sandbox is never given the volumes a deleted one left behind. Each has its own random volume key as well (SEC-09), so two layers have to fail for that to happen.
- **Why ids from 1,000,000 and not "next free":** a new account's original sandbox takes the account's id. If extra sandboxes took small numbers, a later account could need an id that is already some user's extra sandbox. Keeping the ranges apart means that cannot happen until a million accounts exist; then sign-up fails loudly on the table's primary key (tested) instead of two sandboxes sharing a name.
- The runner treats the id as an opaque number (a positive integer up to 16 digits) and needed **no code change**: its network, volume and container names, the usage report (volume names with up to 9 digits) and its labels already work for ids in the new range. Tests now pin that down.

### Rolling back

`scripts/vps/deploy.sh` can put the previous release on the newer database, so the change is additive ([tests/gateway/schema-additive.test.mjs](../tests/gateway/schema-additive.test.mjs)): new tables `sandboxes`, `sandbox_seq` (gateway) and `sandbox_tokens` (proxy), one nullable column `users.active_sandbox_id`. Consequences, from reading the old code and the tests, not from running an old release:

- The previous release keeps working for every account's **original** sandbox, since its id and key are what that release uses. Accounts it creates get a sandbox row at the next start of the new release (tested).
- It does not know the **extra** sandboxes. Their containers carry the label `dsh-cloud.user=<id above 1,000,000>`; the old reaper and capacity count would treat those as users' containers (they count towards `MAX_RUNNING_SANDBOXES` and can be stopped when idle). Nothing breaks, but extra sandboxes do not work under the old release.

## Tokens and metering (part 1)

The proxy used to keep one token per user and a new one replaced the old. A second sandbox would therefore have **revoked the first one's token**, and the gateway cannot re-issue the old one (it sees a token once; only its hash is stored). So:

- A token belongs to a sandbox. The original sandbox (id = user id) keeps the existing `tokens` table; every further sandbox has a row in `sandbox_tokens` (`sandbox_id` primary key, `user_id`, `token_hash`). Issuing a token replaces that sandbox's token and no other.
- **Usage, quotas, rate limits and concurrency stay per user**, whichever sandbox made the call: a user with three sandboxes shares one daily and monthly quota. Tested through the real proxy server: two sandboxes' tokens both work, the second call over the limit is refused for either, and revoking one sandbox leaves the other.
- Admin API (unix socket): `POST /admin/tokens {userId, sandboxId?}`; `DELETE /admin/tokens/:userId` revokes **all** the user's sandboxes (suspension); `DELETE /admin/tokens/:userId/:sandboxId` revokes one (deleting it). [../llm-proxy/README.md](../llm-proxy/README.md).

## What each part changes

1. **Data and plumbing (this change).** The `sandboxes` table and migration, the `Store` methods (`sandboxesOf`, `createSandbox`, `renameSandbox`, `deleteSandbox`, `activeSandboxId`, `setActiveSandbox`, names 1 to 60 characters and unique per user without regard to case, the last sandbox cannot be deleted), per-sandbox proxy tokens and the gateway's client for them, and tests for the runner and the proxy. **No route and no manager calls any of it yet**, so behaviour is unchanged: one sandbox per user.
2. **Gateway.** `SandboxManager` keyed by sandbox id instead of user id (about 17 in-memory maps: cache, progress, last seen, sockets, held, crash counters, CPU and busy samples, disk, the waiting-room queue), routing by the active sandbox, `/gw/api/sandboxes` (list, create, rename, activate, start, stop, delete), `MAX_RUNNING_PER_USER`, a disk cap that adds up a user's sandboxes, the sandbox id in audit records (in `detail`, so the table's columns do not change), and the admin pages and counts that assume one sandbox per account. Deleting removes the container, both volumes, the network and the token, and cannot be undone.
3. **UI.** A sandbox switcher in the shell's account bar, a create dialog, a status per sandbox, delete with a typed-name confirmation, in a real browser as `AGENTS.md` requires.
4. **Kinds of sandbox.** `sandboxes.kind` exists (default `dsh`) and is carried through; part 4 gives it meaning (a different image or spec per kind, for example an ARTEX-style tool). Each kind's spec stays a fixed one built by the runner. The open questions and options are in [plan-sandbox-kinds-questions.md](plan-sandbox-kinds-questions.md). Decisions so far: ARTEX is a web UI built from the owner's checkout through the llm-proxy; kinds are gated per account; limits are per kind; and the owner wants a fuller dashboard with sandbox management, which is planned as its own part.

## The gateway (part 2)

`SandboxManager` is keyed by **sandbox id** now. To keep the change small the parameters in `gateway/src/sandbox.js` are still named `userId`; a comment at the top of the class says they are sandbox ids, and for a user's first sandbox the two are equal, so the single-sandbox world is a special case and the existing tests pass unchanged. The manager is given `ownerOf(id)` and `sandboxIdsOf(userId)` (from the store; the defaults are the identity and a one-element list), and `volumeKeyOf` takes a sandbox id.

What changed, and the rule behind each:

- **Routing.** The browser is routed to its **active** sandbox (`store.activeSandboxId`) for the shell, the proxied requests, the websocket, `/gw/api/status|limits|start|stop|restart` and the channel spike. A websocket remembers the sandbox it was opened to, so switching does not mix up the open-socket counts.
- **API.** `GET /gw/api/sandboxes` (list with `active`, state, storage, `maxSandboxes`, `maxRunning`; the volume key is never sent), `POST` (create; `{name, activate?}`; `kind` other than `dsh` is refused until part 4; creating neither starts nor switches), `PATCH /:id` (rename), `POST /:id/activate`, `DELETE /:id`. Another account's id is "not found". The same-origin check now covers `PATCH` and `DELETE` as well as `POST`.
- **Running cap.** `MAX_RUNNING_PER_USER` (default 1; 0 = no cap). Starting a sandbox while the person is at the cap stops their least recently used other running sandbox(es) (audited as `sandbox.stop` with `by: switched`) so that switching "just works". A sandbox whose agent is busy, or still starting, is never stopped under them: that start is refused with the designed state `running_limit` ("Another workspace of yours is still working"). The check does not call the runner for an account with one sandbox.
- **Storage.** The limit is per person: `MAX_DISK_MB` is compared with the sum over all their sandboxes, and past it **every** running sandbox of theirs is stopped as `stopped_disk`. A volume whose sandbox no longer has a row (deleted) is charged to nobody; the host-wide total still includes it.
- **Delete.** `manager.destroy(id)` revokes the sandbox's proxy token and has the runner remove its container, its network **and both volumes** (new: `DELETE /v1/sandboxes/:id?network=1&volumes=1&volumeKey=<16 hex>`, the key validated before anything is removed), then the gateway deletes the row. In that order, so that a runner failure leaves the sandbox listed and the delete can be repeated; the other order would leave volumes nobody owns. The files are gone for good; part 3 makes the UI say so and ask for the sandbox's name.
- **Suspend / unsuspend / admin stop** act on all of an account's sandboxes (one proxy revoke covers every token). The admin "restart" restarts the one the user is working in. The admin user list and detail show one state for the account (running if any is) and how many sandboxes it has.
- **Audit.** Events carry the user id as before, plus `sandboxId` when it is not the user's first sandbox; new events `sandbox.created`, `sandbox.activated`, `sandbox.deleted`, `sandbox.destroy`. The "task finished" mail is about the person.
- **A bug in part 1, found here:** the start-up backfill that gives every account its original sandbox row ran for every account at every start, so deleting an account's *original* sandbox (allowed once it has another) would have brought it back at the next gateway restart. It now only fills in accounts that have no sandbox at all. Test: `tests/gateway/sandboxes-store.test.mjs`, fails against the old statement.

Decided here: switching is not blocked by a running sandbox, it moves the cap (above); a sandbox cannot be started "in the background" while another is active, because every browser request goes to the active one.

## The all-sandboxes page (first piece of the Q6 dashboard)

`/gw/sandboxes` (`gateway/web/src/pages/SandboxGrid.tsx`, linked from the account bar as "All sandboxes"): every sandbox of the account as a card in a responsive grid, with its name, kind in words (`kindLabel`, sent by the API also for a kind the account may no longer create), state (refreshed every 10 seconds while the tab is visible), storage and creation date, and "In use" on the active one. **Clicking a card makes that sandbox active (`POST /gw/api/sandboxes/:id/activate`) and opens the workspace on it**; the one already in use just opens. Signed out, the page redirects to sign-in and back. It is a first slice: **create, rename and delete are still only in the switcher panel**, and there are no stats or billing (still open in [plan-sandbox-kinds-questions.md](plan-sandbox-kinds-questions.md#what-q6-changes)). Checked in a real browser, including a screenshot: [../tests/ui/sandbox-grid.test.mjs](../tests/ui/sandbox-grid.test.mjs). Not checked: many sandboxes (the grid wraps; paging and search are not built), narrow phone widths, and dark mode.

## The web UI (part 3)

`gateway/web/src/pages/Sandboxes.tsx`, in the shell's account bar next to the wordmark: a button with the name of the sandbox in use (a dot shows its state) that opens a panel.

- **List:** every sandbox with its state and storage, "In use" on the active one; clicking one makes it active and reloads the workspace frame at `/` (not at the old sandbox's page address, which means nothing in another sandbox). Choosing a sandbox the user had stopped releases that stop (server side), so they do not land on "You stopped your workspace".
- **New sandbox:** asks for a name (up to 60 characters; the server's refusals, such as a name already in use, are shown as written), creates it empty and opens it. The button is disabled, with a sentence saying why, at `MAX_SANDBOXES_PER_USER`.
- **Rename** inline. **Delete** needs the sandbox's exact name typed (case matters) before the red button is enabled, and says the files are removed for good. Not offered for the only sandbox. Deleting the one in use moves the frame to the one the gateway falls back to.
- When `MAX_RUNNING_PER_USER` is 1 and there is more than one sandbox the panel says that switching stops the one you leave.
- The usage panel and the banner keep showing the active sandbox (they call `/gw/api/limits`, which follows it); the token numbers are the account's.

Checked in a real browser (Chrome for Testing 1234 via Playwright, an in-process gateway, stand-in web servers for the sandboxes): [../tests/ui/sandboxes.test.mjs](../tests/ui/sandboxes.test.mjs), and by looking at screenshots of the list and the delete step (`SHOT_DIR=<dir>` saves them). The test fails when the typed-name check is removed. **Not checked:** a real harness inside the frame after a switch (the stand-ins are plain pages), a narrow or touch screen (the panel is `min(400px, 100vw - 24px)` wide and was not looked at below 1100 px), keyboard-only use beyond Escape and tab order of the form, screen readers (the trigger has an accessible name and the panel is a labelled dialog; nothing more was tried), and the live stack.

## The kinds registry (part 4, step 1)

Written 2026-12-12. **Built, with no change to what a user gets**: the harness is now the one entry of a registry, so a second kind (ARTEX, OpenClaw) can be added as an entry plus an image, not by editing the runner and manager. The questions that decide the other kinds are in [plan-sandbox-kinds-questions.md](plan-sandbox-kinds-questions.md).

- **Where it lives.** `common/kinds.js` is what the gateway and runner agree on: `DEFAULT_KIND` (`dsh`), `KINDS` (id, label, description, how the gateway signs in to it, and optionally its web port) and `isKind()`. `runner/src/kinds.js` (`SPEC_KINDS`) is what the runner builds for a kind: image, environment, where its two volumes mount, resource limits. A kind supplies only those; read-only root, dropped capabilities, no-new-privileges, the runtime, the internal network, the log cap and the volume names stay in `buildSpec` for every kind, and fields a kind adds beyond the four are ignored (a test gives a kind `Privileged`, `CapAdd`, a host path and host networking and checks none reaches the container).
- **The runner.** `POST /v1/sandboxes/:id` takes `kind` (default `dsh`; anything not in the runner's registry is a 400 before anything is created). Info and list report it. A container carries a `dsh-cloud.kind` label **only when it is not the default kind**, so containers that already exist match without being recreated and the harness spec is byte-for-byte what it was (a recorded fixture, `tests/runner/fixtures/dsh-spec.json`, made from the code before the change).
- **The gateway.** The manager takes `kindOf(id)` and a registry. It passes the kind to the runner, reaches the sandbox on the kind's port (the harness kind has none and keeps using `sandboxPort`), and signs in through the kind's `connect` method (the harness's one-time link from the console is the `harness-token` connector). A container whose kind differs from its sandbox's is removed and recreated, as for a foreign volume key; an unlabelled container is the harness. A sandbox whose kind is not in the registry fails to start with a clear message.
- **The API.** `POST /gw/api/sandboxes` accepts `kind` only if it is registered **and** in `ENABLED_KINDS` (comma-separated; `dsh` is always on; unknown names stop the gateway at start). `GET /gw/api/sandboxes` now includes `kinds`, the ones this account may create. With only the harness registered, the default behaviour is as before: anything but `dsh` is refused. **Per-account gating (Q7, option B) is built:** a kind other than `dsh` is offered and created only when the operator enabled it **and** granted it to the account (`users.kinds`, a nullable-by-default text column added additively; empty means none, so every account starts with the harness only). The grant is made only from the command line (`scripts/kinds.sh grant|revoke EMAIL KIND`, audited as `kinds.grant` / `kinds.revoke`), like the admin role: no request can give it. A kind that is off for the account is refused with the same answer as one that does not exist. Revoking stops new sandboxes of the kind; **sandboxes already made keep working** until deleted (decision: a revoke is not a removal, and deleting someone's files is a separate, deliberate act). There is no admin-panel control yet. The Create dialog shows a **Type** picker (a radio card per kind, the harness preselected) only when the account has more than one kind, and the list names a sandbox's kind when it is not the harness. Checked in a real browser with a test-only second kind (`tests/ui/sandbox-kinds.test.mjs`); not yet with the real ARTEX kind, which has no page-side sign-in.
- **Found while testing.** `buildSpec` looked the kind up with a plain property read, so the kind `__proto__` found `Object.prototype` and failed later with an unhelpful error; lookups are now own-property only (runner and manager).
- **A second kind exists:** `artex` ([research-artex.md](research-artex.md)); off unless `ENABLED_KINDS` lists it, with the Create dialog, the per-account grant and the page-side sign-in (`browserState`, a placeholder in the browser's `localStorage`; see [research-artex.md](research-artex.md)) built and tested against a stand-in, not yet against the real image.
- **Not changed, on purpose.** `channel.js` (the chat-delivery spike) still talks to the harness's own ports and protocol; it is harness-specific and has nothing to do with other kinds. The llm-proxy, egress proxy and storage accounting are per sandbox already and do not know kinds. Limits per kind beyond the four in the registry (Q8) are only possible through `limits()`; the settings for a new kind's numbers come with that kind.

## Known gaps and open questions

- **Busy detection is per user.** The proxy reports model activity by user id, so the gateway cannot tell which sandbox made a call. Part 2 chose the conservative reading: the model signal marks every detached sandbox of that user as busy (it is kept up until `MAX_BUSY_SECONDS`); the CPU signal is per container and exact. With the running cap at 1 this cannot matter, because only one runs.
- **Egress limits are per source address**, and each sandbox now has its own network and address, so a user with several running sandboxes gets several egress budgets. The running cap bounds that; keying those limits by user would be a change in the egress proxy.
- **Capacity.** `MAX_RUNNING_SANDBOXES` and the waiting room count running *containers* (the requester's own sandbox excluded), which is the right unit; the person's own other running sandboxes are made room for first (running cap), before the capacity check. Not tested together with a cap above 1.
- **Account deletion** does not exist yet; it will have to remove every sandbox of the account.
- **Backups** back up volumes by name pattern, which already covers the new ids; restoring one sandbox's volumes into a database that lacks its row is not handled ([backup.md](backup.md)).
- **Admin overview** counts containers (running / total), not accounts; the per-account pages show an aggregate state. There is no admin view of one account's individual sandboxes yet.
- **Deleting needs the runner:** if the runner is down the delete fails with a 500 and the sandbox stays; there is no "delete when it comes back" queue.
- **Orphans:** a gateway that dies between the runner's removal and the row delete leaves a row for a sandbox with nothing behind it; starting it just creates a new empty one. A volume left by a failed removal is charged to nobody and only shows in the host total.

## What is verified, and what is not (part 2)

Verified (Mac, Node 24.2, in-memory fakes for the runner, proxy and sandbox; no Docker):

- `tests/gateway/multi-sandbox.test.mjs` (18 tests): the running cap (switching, busy refusal, 0 = off, other people not counted), a token per sandbox, per-person storage and attribution, `destroy`, suspend/unsuspend over all sandboxes, `limits()`, the agent-finished hook, and over HTTP: list, create (limits, names, kind), rename, activate, that status/start/stop follow the active sandbox, delete (order, fall-back of the active one, last one refused, runner failure), cross-site refusal and other accounts' ids. Mutation checks: with the cap check removed three of these fail; with `/gw/api/status` back on the user id the routing test fails.
- `tests/runner/runner.test.mjs`: the volume deletion (names, plain DELETE keeps them, bad keys refused before anything is removed).
- `tests/gateway/sandboxes-store.test.mjs`: the backfill fix.

**Not verified:** the live stack (the Docker suites were not run, as in part 1), Docker's real volume removal (`DELETE /volumes/:name` is exercised only against a fake; Docker refuses with 409 for a volume still mounted, which `destroy` avoids by removing the container first), and any browser behaviour: there is no UI until part 3.

## What is verified, and what is not (part 1)

Verified, on a Mac (Node 24.2, no Docker, no real server):

- `tests/gateway/sandboxes-store.test.mjs` (9 tests): the original sandbox's id and key, the migration from a database without the table (an account with a key and one without; a second start changes nothing), rollback compatibility, a failed insert leaves no half-made account (also inside an invite sign-up), ids from 1,000,000 that only go up and are not reused after a delete, names, ownership, the active sandbox, deleting. **Four deliberate breakages each failed it** (no migration, reused ids, ownership not checked on delete, an account made without its sandbox).
- `tests/llm-proxy/unit.test.mjs`, four new tests: tokens per sandbox, quota per user, one-sandbox and all-sandbox revoke, bad ids refused; **all four fail against the previous proxy code.**
- `tests/runner/runner.test.mjs`, two new tests: ids 1 and 1,000,001 get separate networks and volumes, both reachable by the shared services; the usage report keeps them apart. **Each fails when the runner's id or usage pattern is narrowed** (the runner's code is unchanged).
- `tests/gateway/llm-integration.test.mjs`: the gateway's client sends `sandboxId` only when it differs from the user id; fails against the previous client.
- The additive-schema test passes with the new tables and column.

**Not verified:**

- **The live stack.** The Docker suites (`tests/run.sh phase2` to `phase4`) were **not run**: the Lima VM holds a running stack with accounts' volumes, and those suites delete data (see [../AGENTS.md](../AGENTS.md)). Nothing here has run against a real runner, gVisor or a real proxy process over its socket beyond the in-process tests.
- **An upgrade on a real database.** The migration was run on databases built by the tests, not on the live `gateway.db`.
- **A rollback to the previous release** with extra sandboxes present: read from the code, not run.
- **A unit-suite failure unrelated to this change:** `tests/scripts/backup-security.test.mjs` ("asking for encryption without age installed") fails on any machine with a Homebrew `age`, with or without this change; its guard only checks `/usr/bin:/bin`.
