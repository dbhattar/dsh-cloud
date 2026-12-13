# Several sandboxes per user

Written 2026-12-12. Status: **part 1 of 4 built (the data, the runner's tests, the proxy tokens); nothing a user can see has changed yet.** Parts 2 to 4 are planned here and not built.

A user can have more than one sandbox (one per client, for example: [plan-phase-6.md](plan-phase-6.md), "Engagements"), create and delete them from the web UI, and later choose a *kind* of sandbox. This page records what was decided, why, and what each part changes.

## Decisions (the owner's, 2026-12-12)

| Question | Decision | Consequence |
| --- | --- | --- |
| How does the browser say which sandbox it is using? | **One sandbox is active at a time, held on the server** (`users.active_sandbox_id`), not in a cookie, a path or a subdomain | Routing stays session to user to one sandbox; no path rewriting for the harness, no wildcard certificate. Two tabs cannot show two sandboxes at once: switching in one tab moves the other at its next request. |
| How many may a user create, and run? | **Unlimited created; the number running is an operator setting** (`MAX_RUNNING_PER_USER`, planned default 1) | The bound on creating is the per-user disk cap, which has to add up all of a user's sandboxes (part 2). Stopped sandboxes keep their volumes, so they count. |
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
4. **Kinds of sandbox.** `sandboxes.kind` exists (default `dsh`) and is carried through; part 4 gives it meaning (a different image or spec per kind, for example an ARTEX-style tool). Each kind's spec stays a fixed one built by the runner.

## Known gaps and open questions

- **Busy detection is per user.** The proxy reports model activity by user id, so with several sandboxes the gateway cannot tell which one is busy. Part 2 either keeps all of a user's running sandboxes up while any is busy, or the proxy reports activity by sandbox.
- **Egress limits are per source address**, and each sandbox now has its own network and address, so a user with several running sandboxes gets several egress budgets. The running cap bounds that; keying those limits by user would be a change in the egress proxy.
- **Capacity.** `MAX_RUNNING_SANDBOXES` and the waiting room assume the requester is not already counted ("running containers other than this user's"); with several sandboxes per user that needs rethinking (part 2).
- **Account deletion** does not exist yet; it will have to remove every sandbox of the account.
- **Backups** back up volumes by name pattern, which already covers the new ids; restoring one sandbox's volumes into a database that lacks its row is not handled ([backup.md](backup.md)).
- **Admin overview and user pages** count and show one workspace per account (part 2).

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
