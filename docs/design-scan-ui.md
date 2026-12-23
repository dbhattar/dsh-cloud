# Design: a scan-first product UI

Written 2026-12-23. **Status: design approved by the owner; slices P0 and P1 are merged, P2 is split: P2a (customise a scan) is merged, P2b (budget stop and the finished-scan email) is merged; P3 (store test accounts) is merged; P4 (compare with the previous scan, and a trend) is built on `feature/scan-compare`. What remains is the ARTEX credential spike.** Claims are marked **(read)** (read in source, not run), **(live)** (seen in the Lima live check) or **(assumed)**.

Related: [design-scan-service.md](design-scan-service.md) (the scan service this UI sits on), [design-verified-domains.md](design-verified-domains.md) (which targets an account may scan), [research-artex.md](research-artex.md) (the tool, and the live check of 2026-12-23).

## Why

The managed scan service (slices S0 to S4) works end to end but is reached through the old sandbox dashboard as one extra link, with two fixed scan types and a time box. The owner wants the product to be the scan service:

1. Remove the sandbox creation flow, and every sandbox page, from what a person sees. **The sandbox code, API and data are not changed**; the pages are only hidden, and reversibly.
2. Update the login page for the new focus.
3. A UI to **customize a scan** against the person's verified domains.
4. A UI to **manage scans and visualize results**.

Decisions taken with the owner: Scans is home and there is no sandbox UI at all; hiding is a configuration switch, off by default; customization covers presets and focus areas (fixed menus), scope (start paths, paths to skip), an email when a scan finishes, and a test-account login for authenticated scans.

## What the code does today (read)

- Login and sign-up redirect to the sandbox dashboard (`/gw/sandboxes`) in `gateway/src/server.js`, as do `/gw/domains` and `/gw/scans` for accounts that cannot use them. A top-level browser navigation to `/` returns the workspace shell (`appShellPage`); `Domains.tsx` and `Shell.tsx` link back to the dashboard.
- The login card (`gateway/web/src/pages/Login.tsx`) explains "What is a sandbox?" with four facts and a screenshot.
- Scans: `Scans.tsx` is one page (form, cards, expandable findings); the API is under `/gw/api/scans`; `buildTask` takes a host, one of two profiles and a time limit. Findings are sanitised and stored (`scan-findings.js`, `scan_findings`).
- Mail has `taskFinished` for workspaces; there is no scan mail.
- The live check found two things this design uses: ARTEX stays `running` after the job's token budget is spent, so the scan idles until its time limit; and the task names `https://HOST`, so a domain that does not serve HTTPS yields nothing **(live)**.

## Slices

One branch and pull request each, in this order.

### P0. Hide the sandbox UI, a new home, a new login

- **Switch:** `SANDBOX_UI` (`cfg.sandboxUi`), on only when exactly `true`, off by default. Passed through the compose file, `.env.example` and `gateway/README.md`.
- **Off:** sign-in and sign-up land on the Overview (`/gw/overview`, since P1; the scans page before); `GET /gw/sandboxes` and a browser page navigation to the workspace answer `303` to it, before anything about the sandbox is touched; no page links to the dashboard; the domains and scans pages show a plain "not enabled for your account" notice instead of redirecting (the dashboard they used to redirect to is gone). **Not touched:** `/gw/api/sandboxes*`, `SandboxManager`, the runner calls, the proxy of non-page requests, the admin pages.
- **On:** today's behaviour exactly; a test pins it.
- **A UI switch, not a permission:** a script holding a session can still call the sandbox API. Nothing here removes that ability.
- **Login:** `product: 'scans'` when the switch is off. The aside "What is a sandbox?" becomes "How scanning works" with four plain facts (only your own domains; nothing to install, each scan in a throwaway environment deleted afterwards; results you can read and keep; careful by design, the scanner reaches only the chosen domain and site text is treated as untrusted). Sign-in and sign-up subtitles speak of scanning. The screenshot of the dashboard is dropped until P1 has a page worth showing. The wordmark stays; a brand rename is the owner's separate decision.

### P1. App shell, overview, scan list, scan detail with visualisation

```mermaid
flowchart LR
  L[Login] --> O[Overview]
  O --> D[Domains<br/>add, verify]
  O --> N[New scan]
  O --> S[Scans list]
  S --> X[Scan detail<br/>progress, results]
  N --> X
  X --> N
```

One shared app shell: a top bar with **Overview, Domains, Scans**, the account menu on the right (email, sign out), collapsing to a menu on a phone.

- **Overview** (`/gw/overview`): a card per domain (verified or pending, last scan date, a severity bar of the latest scan, a **Scan** button); recent scans; an empty state that walks the three steps (add a domain, verify it, run a scan) with the first undone step highlighted. An account without the ARTEX grant gets a plain notice.
- **Scans** (`/gw/scans`): a table (domain, depth, status, started, duration, severity bar, actions) with domain and status filters and a **New scan** button; rows refresh every 5 seconds while a scan is active.
- **Scan detail** (`/gw/scans/:id`) is the dedicated results page. A scan in the list or on the overview is a row with its counts and a **View results** link to it; the expandable findings list inside a scan card (built in S3) is removed, so results are never squeezed into a card:
  - a header with domain, depth, status and a five-step timeline (queued, starting, running, collecting, done); **Cancel** (two clicks) while active; **Scan again** and **Download** when over;
  - progress while active: elapsed against the time limit, and tokens against the scan budget (supplied by P2b: the "Work used" bar);
  - results: a **risk summary** (one stacked severity bar and counts), a **by-class** bar chart, and a **findings table** with severity chips as filters, a class filter, search and sort; selecting a row opens a side panel (summary, evidence with a copy button, masked values shown as `[redacted]`, affected assets, status and verification) under the standing notice that the text is unverified and was written by the site and a model;
  - charts are hand-built SVG and CSS, no library; colour and accessibility follow the `dataviz` guidance (never colour alone: every mark carries the severity word; every chart has a table equivalent; dark mode through the existing `dsw` tokens);
  - plain empty and failure states: no findings ("Nothing was found. That is not proof there is nothing to find"), stopped by time, budget or cancel (partial results kept), failed with the existing reason text.
- **API:** `byClass` (counts by class, most common first, `unclassified` for none) added to `/findings` next to the existing `summary`. **Changed from the plan:** there is no `GET /gw/api/overview`; the Overview makes two existing calls (`/gw/api/domains`, `/gw/api/scans`), so there is no new route to defend. The scan page reads `/gw/api/scans` and finds its scan in the list, so another account's id, like an unknown id, shows "That scan was not found." and no findings are requested.
- **Pages:** `/gw/overview`, `/gw/scans` and `/gw/scans/:id` (id of 1 to 16 digits, nothing else matches) serve the same React shell, signed in only; an account without ARTEX gets a page with a notice, not a redirect. `/gw/scans/new` moves to P2 (the start form stays on `/gw/scans`, and `?domain=ID` preselects a domain; the Overview's **Scan** button uses it). Starting or repeating a scan opens the new scan's page.

**P1 as built, and how it was checked.**
- Pure logic (filter, search, sort, counts, timeline steps, progress, durations) is in `gateway/web/src/findings-view.ts`, tested without a browser in `tests/gateway/findings-view.test.mjs`. The charts are CSS bars with their numbers written out beside them; the stacked severity bar also has a text legend and an `aria-label`.
- **Verified (run):** `tests/ui/scans.test.mjs` in headless Chromium over an in-process gateway and a fake backend: start, watch, cancel with two clicks, the results page (summary, by class, filters by severity, class and text, sort, panel by mouse and keyboard, markup in a name shown as text, secret masked), downloads, the list filter, the Overview card, another account's scan as not found, scan again, dark mode, 390 px wide without sideways scroll. `tests/ui/scan-first.test.mjs` and `tests/ui/domains.test.mjs` pass on the new shell. Eleven deliberate breakages (route id pattern, missing session check, `byClass`, four filter and sort rules, the not-found state, the two-click cancel, the severity chip) each failed a test.
- **Not verified:** a real scan's findings (the browser test uses seeded ones; the shape of `assets` from the real ARTEX is still unchecked live); screen-reader behaviour (labels and roles are in place, never heard); browsers other than Chromium; the page at real scale (up to 200 findings, only 6 seeded).
- **Known gaps:** the panel is not a modal and does not trap focus (it sits beside the table, and on a phone below it); the "Work used" bar exists since P2b.

### P2. Customize a scan

**Split.** P2a (this branch) is the New scan page and the backend that carries its choices. P2b is the budget stop and the finished-scan email, which are separate features with their own tests; the **Notify** option was therefore left off the form until P2b existed (a checkbox that does nothing would be a false promise). P2b now reads it.

**P2a as built.** Code: `gateway/src/scan-options.js` (presets, focus areas, the path validator, the parser), `scans.js` (`buildTask` with options, `submit`), `db.js` (`options` and `notify` columns, added in place), `web/src/pages/NewScan.tsx`, `web/src/scan-form.ts`. Changes from the plan: paths are at most 100 characters (30 paths must fit the 4 KB body cap), and the character set excludes `'` and backticks so a path is data inside double quotes; a request may send `preset` (new) or `profile` (older shape, still accepted, no options stored), not both; `focus` is left out of the request when every available area is chosen. The page is `/gw/scans/new`; the list page now has a **New scan** link instead of a form; the Overview's **Scan** button opens it with the domain chosen; **Scan again** repeats the choices; a scan's page has a collapsed **Scan settings** section.

**Verified (run), P2a:** the validator and parser against a table of hostile paths and bodies; the exact goal sent to the backend; that the audit trail holds counts and not paths; an old database gaining the columns; the API refusals (all 400, nothing queued); another account seeing no choices; the form in headless Chromium (a host in a path is refused in place, an empty menu disables Start, authentication is disabled, a second scan is refused in place, the choices reach the stored row and the task, Scan again, a phone). Seventeen deliberate breakages each failed a test; one mutation (the explicit stray-percent check) survived because `decodeURIComponent` already refuses the same input, so the redundant check was removed.

**Not verified:** that the focus sentences and the start and avoid paths change what ARTEX tests (needs a live scan; a Lima run with `spikes/scan-live/` can measure it with the owner's go-ahead); that a path longer than ARTEX's own limits is accepted by it; screen-reader use of the form.

`/gw/scans/new` is one page with sections and a summary rail that stays in view, not a multi-page wizard.

1. **Target:** a domain select, a link to add one, and a note that the domain must serve HTTPS **(live)**.
2. **Depth:** three preset cards, **Quick** (10 min, surface check), **Standard** (30 min, the default) and **Deep** (60 min); the time can be tuned under "Advanced". A preset sets the time limit and the coverage profile.
3. **What to look at:** checkboxes, all on except authentication: injection and input handling; access control; exposed files and configuration; security headers and TLS; authentication and sessions (needs a test account). Each maps to a fixed sentence owned by the gateway (`FOCUS_AREAS`, beside `SCAN_PROFILES`). Nothing the person types is involved.
4. **Scope:** "Start from" paths (up to 10) and "Do not touch" paths (up to 20), validated as plain URL paths on the chosen host (`/^\/[A-Za-z0-9._~!$&'()*+,;=:@%\/-]{0,200}$/`, no `..`, no scheme, no host, no control characters), normalised and de-duplicated, written into the goal as a quoted list. **The page says what this is:** "The scanner is asked to avoid these paths. It is not a hard block: only the domain itself is enforced." The single-host egress rule is the real boundary; skipping a path is advisory.
5. **Access (optional):** "Scan while signed in", with a test account from P3; disabled with "coming soon" until the ARTEX side is verified.
6. **Notify:** "Email me when it finishes", on by default.

The rail shows the choices, the time, "2 of 3 scans left today" and **Start scan**; refusals (busy, daily limit, queue full) appear in place.

**Backend:** `scans.options` (JSON text, validated, size-capped, unknown keys refused) and `notify`, added to old databases in place; `buildTask(host, profile, timeout, options)`; `submit` validates and audits once (counts, not the paths); the `profile` column stays, derived from preset and focus, so a rollback still reads old rows.

**Budget stop** (from the live check): an llm-proxy admin call `GET /admin/scans/:sandboxId` returns a job's tokens and budget; `ScanManager.tick` reads it for running scans and, when the budget is spent, ends the scan as `stopped` with a new reason `budget`, collecting the partial findings. The same numbers feed the detail page's progress bar.

**Email:** `mail.scanFinished(userId, scan)` with a new template (counts and a link), sent once per scan from the single place that ends it, honouring the account's mail opt-out and the mailer's on/off; the manager gets an `onFinished` hook as `SandboxManager.onAgentFinished` does.

**Attack review.** This is the first time person-written text reaches the scanner. Each path is validated, capped, never holds a scheme or host, and sits in the goal inside a fixed sentence as data; a hostile path cannot name another host because the egress proxy still allows one; counts and sizes are capped; the write rate limit and the daily limit apply unchanged; refusals are audited once. Still open after it is built: that the focus sentences and paths actually change what ARTEX tests **(assumed; measure on Lima with the owner's go-ahead)**.

**P2b as built.** Budget stop: the llm-proxy has a new admin route `GET /admin/scans/:sandboxId` returning `{used, budget, exhausted}` for one scan job (`exhausted` is false when the budget is 0, meaning unlimited). `LlmProxyClient.scanUsage` and the backend's `usage(scanId)` call it; on each tick `ScanManager` asks for a running scan, and when `exhausted` is true it moves the scan to `collecting` with reason `budget` and stops the instance, so partial findings are kept and the scan ends as `stopped`. A usage call that fails, or numbers that are not finite, are treated as "not spent" (the time limit still ends the scan), and the failure is logged without detail. The same numbers give the detail page a second bar, **Work used** (fraction, capped at 1, in memory only). Email: `ScanManager.onFinished` (set in `index.js` to `mail.scanFinished`) runs once, from `#end`, after the final state is stored; a throwing listener is logged and cannot break the tick. A scan cancelled while still queued sends nothing. `scanFinished` sends only when the scan has `notify`, the mailer is on and the account has not opted out of notices or been suspended; the mail holds the domain, the outcome, the counts per severity, a link to the scan and the signed opt-out link, and no finding text. The New scan page shows **Email me when it finishes** (on by default) only when the mailer is on (`canNotify`).

**Attack review, P2b.** The new proxy route is on the unix-socket admin API only (a sandbox gets 404 for `/admin/*`), takes a positive integer id and nothing else, and answers GET only; it returns numbers, no content. The mail carries counts and links, never text written by the scanned site or the model. The opt-out link is the existing signed one. `notify` is a boolean the person sets for their own scan.

**Verified (run), P2b:** the route against the real proxy server in tests (values, wrong secret, hostile ids, other verbs, budget 0); the stop, the tolerance of failing or nonsense usage, the once-only hook; the mail rules (notify, opt-out, suspended, mailer off); the form in headless Chromium (checkbox default on, stored `notify` true or false, the Work bar at 50%). Nineteen deliberate breakages each failed a test. **Not verified:** the route over the real unix socket in the Docker stack (the Docker suites were not run), delivery of the real email (tests use a capture provider), and a live scan ending by budget through the real backend.

**P2c: a budget per depth, set by the admin.** Until now every scan had the same job budget (`SCAN_JOB_TOKEN_BUDGET`, default 3M), so a 10-minute Quick scan could use as much as a 60-minute Deep one. Each depth now has its own budget, three admin settings in the llm-proxy (group "Scans", editable on the admin page like the other policies, applied at once, kept across restarts, `0` = unlimited with a confirmation): **Tokens per Quick scan** (`SCAN_JOB_TOKEN_BUDGET_QUICK`, default 1,050,000), **Tokens per Standard scan** (the existing `SCAN_JOB_TOKEN_BUDGET`, default 3,000,000, which is also what a scan made with the older request shape gets) and **Tokens per Deep scan** (`SCAN_JOB_TOKEN_BUDGET_DEEP`, default 6,000,000). The gateway sends the scan's depth when it issues its model token (`POST /admin/tokens {scan: true, depth}`; `depth` is `quick`, `standard` or `deep` and is refused for anything else or without `scan`; `standard` is the proxy's default and is not sent); the proxy stores it with the token and looks the budget up live, so an admin change applies to scans already running, and both the refusal in the model path and `GET /admin/scans/:id` use the same number. The settings check each other: the daily scan allowance may not be below the largest of the three. The New scan page says how much work each depth allows in words (Light, Standard, Extended), never in tokens, and a finished scan's page says how much of its allowance it used (kept in a new `scans.work_used` column, added in place; null when the proxy was not asked, for example a scan that ended before its first tick).

The defaults are **guesses**: about a third and twice the Standard budget, from the spike (about 2.1M tokens in 2.6 minutes, 94% of it cache reads); they have not been checked against scans of each depth, which is what the admin settings are for. **Interaction to decide:** `SCAN_DAILY_TOKEN_QUOTA` defaults to 6M for all of an account's scans in a UTC day, which is one Deep scan; the per-day count limit (3 scans) can therefore not all be Deep. Raise the daily quota if deep scans should be routine. The cost of a scan is not capped by its budget alone: a call in flight when the budget is reached still finishes (3 to 7% over in the live check).

**Not built:** a cap on the tokens all accounts' scans may use together per day. The existing shared daily budget (`GLOBAL_DAILY_TOKEN_BUDGET`) covers scans and sandboxes together; a scan-only total was offered and not chosen.

**Verified (run), P2c:** the proxy against the real server in tests (each depth's budget, the refusal at it, the report, each setting changing only its own depth and applying to a running scan, `0` needing confirmation, nonsense depths, a depth without `scan`, the depth in the audit trail and not the token, the store not trusting a stored depth); the cross-check of the daily allowance; the depth chosen by preset, by the older shape and by hostile preset names; the figure kept at the end and null when never measured; the page in headless Chromium. Twenty deliberate breakages each failed a test (two first survived: a redundant check was removed, and an equivalent-looking store fallback got its own test; one UI breakage first broke the build, so it was redone). **Not verified:** a live scan of each depth on Lima. The harness (`spikes/scan-live/`) needs `UPSTREAM_API_KEY` and `SCAN_MODEL` in the environment, which were not available, so nothing in this slice has run against the real ARTEX or a real model; the admin page was not looked at in a browser with the new rows (they come from the same list as the other settings); the Docker suites were not run.

### P3. Credentials for authenticated scans: storage and form

- Table `scan_credentials` (account, domain, label, username, encrypted secret, created). AES-256-GCM, key derived from the runner secret family with its own label, as the instance password is. The secret is **write-only**: no route returns it, it shows masked, can be replaced and deleted; ownership by account and domain; a per-account cap; audit events without values; never in logs, exports or errors.
- UI: "Test accounts" on the domain card and in the New scan "Access" section (add, list masked, delete with a confirm).
- **Scanning with them stays off in this slice.** How ARTEX takes a login (its credential handling, the `auth_access` coverage profile) is not known and needs a spike like the earlier ones (Lima, throwaway `spk-*` objects, with the owner's go-ahead). Until it is written up, "Scan while signed in" shows "coming soon".

**P3 as built.** Code: `gateway/src/scan-credentials.js` (the validator `cleanCredential`, the vault, `CredentialError`), `db.js` (table `scan_credentials`, created in place; `credentialsOf`, `addCredential`, `replaceCredential`, `removeCredential`, `sealedCredential`), `server.js` (routes), `web/src/pages/TestAccounts.tsx` (shown inside each **verified** domain card on `/gw/domains`). Routes, all for accounts with the `artex` grant: `GET|POST /gw/api/domains/:id/accounts` and `PUT|DELETE /gw/api/domains/:id/accounts/:cid`. A name (at most 40 characters), a username (120) and a password (200, kept exactly as typed) are the only fields; control and invisible characters and unknown keys are refused. Limits: 3 per domain, 15 per account, one name per domain, 10 writes a minute per account (refusals counted, written to the audit trail once). Removing a domain removes its logins.

Differences from the plan: the form lives on the Domains card only. The New scan page's "Access" section was not added, because nothing can use a login yet and a control that does nothing would be a false promise (the Authentication focus area still reads "Coming soon"). Only verified domains accept a login, since a login for a domain nobody proved they control is not something to hold.

**The secret.** AES-256-GCM with a key derived from the runner secret (`HMAC-SHA256(runnerSecret, "scan-credential-key|v1")`, so not the secret itself and not the instance password's derivation). A fresh 12-byte nonce each time; the account id and domain id are bound in as additional data, so a sealed value copied to another row does not open. The stored form is `v1.IV.TAG.BODY`. No route returns the secret, sealed or plain; `credentialsOf` selects named columns, and `sealedCredential` is only for the future step that hands a login to the scanner. The username is shown to its owner (it is how a person recognises the login) but is not written to the audit trail, the log or an error. **Rotating the runner secret makes every stored login unreadable** (`open` returns null); they would have to be saved again. That is a deliberate trade-off against storing a second key, and is not yet mentioned in the operations docs beyond here.

**Attack review, P3.** Who can call: no session gets 401; an account without the grant, another account's domain, an unverified domain, and another account's login id (also through one of my own domains) all get the same 404; a write from another site gets 403 (`PUT` was missing from the gateway-wide `Origin` check, which covered POST, PATCH and DELETE only: it is now included for every route). Hostile input: ids are matched by a strict number pattern, bodies are capped at 4 KB and must be objects, text has a length and a character set, unknown keys are refused. Script use: the write limiter above. Leaks: nothing sensitive in answers, audit (ids only), log or errors. Least privilege: nothing reads a secret back, and the scanner does not receive one yet.

**Verified (run), P3:** the validator against a table of hostile bodies; the vault (round trip, altered value, other row, other key); the API end to end with the stored row, every answer, the audit trail and the log searched for the password; ownership and every refusal listed above; the caps and the rate limit; the form in headless Chromium (offered only on the verified domain, masked field, name and username shown without the password, replace, two-step remove, no script errors). Sixteen deliberate breakages each failed a test (two survivors showed missing cases: a login reached through the wrong domain, and a mutation that did not change behaviour; the first got a test, the second was rewritten). **Found on the way:** the gateway gave a built script or stylesheet its year-long cache header only when the hash in its name had no hyphen (`-[\w]{8}`), but Vite hashes use `-` as well, so about one build in five was served with a one-hour cache and `tests/gateway/branding.test.mjs` failed for that build. The pattern now allows a hyphen. This was a cache-header problem only, not a security one. **Not verified:** that a stored login works with ARTEX at all (the spike), the form in browsers other than Chromium, screen-reader behaviour, and backup and restore of the table (it is in the gateway database, so the existing backup covers it, but a restore was not tried with it).

### P4. Trends and comparison (optional)

A stable fingerprint per finding (hash of class, normalised title and first asset), stored with it; the detail page marks **New, Still present, Not seen this time** against the previous scan of the same domain, and the domain card shows a small trend of high plus critical findings over its last scans. The wording says scans are not deterministic, so "not seen" is not "fixed". A retest of one finding stays out: it would put text written by the site into the next goal.

**P4 as built.** Code: `fingerprint` and `compareFindings` in `gateway/src/scan-findings.js`, `Store.previousScan` in `db.js`, the `compare` part of `GET /gw/api/scans/:id/findings` in `server.js`, `trendOf` and `trendWords` and the `onlyNew` filter in `web/src/findings-view.ts`, the "Since the previous scan" card in `ScanDetail.tsx` and the trend in the Overview domain card.

- **Fingerprint:** SHA-256 (first 16 hex digits) of the finding's class, title and first asset, each lower-cased and reduced to letters and digits; an asset also loses its scheme, query, fragment and trailing slash. **Computed when needed, not stored** (the plan said stored): it works for every scan already in the database with no migration, and nothing else needs it. Revisit if comparison ever needs to be fast across many scans.
- **Previous scan:** the latest earlier scan of the same domain, of the same account, with status `done`. A stopped or failed scan is never the baseline, because its findings are partial. The current scan is compared when it is `done` or `stopped`; if it stopped early the response says `partial: true` and the page says it may simply not have reached those places.
- **Response:** each finding gets `change: "new" | "still"`; `compare` holds `previousId`, `previousAt`, `partial`, `counts {new, still, gone}` and `gone`, up to 50 earlier findings with only severity, name and class (no evidence or summary). `compare` is `null` for a first scan, a failed scan, or when nothing finished before. Matching is one for one, so three copies of a finding now against two before gives two "still" and one "new".
- **Trend:** the Overview card shows the serious (critical plus high) counts of the domain's last six `done` scans, oldest first, as bars with the numbers and a sentence. It needs two or more points. It comes from the scans list the page already loads, so there is no new route.
- **Wording:** "not seen this time" never says "fixed". The page states that scans are not repeatable to the letter and that matching is by class, title and place. A reworded finding therefore shows as one new and one not seen; that is a known limit, not a bug to chase with fuzzier matching (a looser match would hide real new findings).
- **Left out, as planned:** retesting one finding, because it would put text written by the scanned site into the next goal.

**Attack review, P4.** No new route and no new input: the same owner-scoped findings route, with a lookup that is scoped by account and domain, so another account's scan is never a baseline (a test seeds a foreign scan of the same domain name). Output is the account's own stored text, shown as text, as before. The cost is two reads of stored findings, bounded by the existing 200-finding cap.

**Verified (run), P4:** the fingerprint against reworded, re-cased, re-queried and genuinely different findings; the matching (duplicates, caps, empty sides); which scan counts as previous (failed, stopped, other domain, other account, later scan); the route (states, counts, `partial`, `null` cases, foreign id); the trend rules; and headless Chromium (New tag only on the new finding, the not-seen list with its caution, only-new filter and clearing it, no comparison card on a first scan, the trend sentence on the Overview, no script errors). Twenty-two deliberate breakages each failed a test (two UI ones had first been written so that the build failed and the old build ran; they were redone so the build succeeds). **Not verified:** how often a real model rewords the same finding between runs (so the real share of false "new" and "not seen" is unknown; it needs several real scans of one target), other browsers, and screen readers.

## Reused

`SCAN_PROFILES`, `buildTask`, `ScanManager` and its audit and rate-limit patterns; `scanItem`, `scanView` and the route block in `server.js`; `scan-findings.js`; the React controls and the `dsw` tokens; the polling pattern in `Scans.tsx`; `mail-flows.js`, `mail-templates.js`; `tests/ui/browser.mjs`; `LlmProxyClient` and the llm-proxy admin routes.

## Verification (per slice)

`tests/run.sh unit` and mutation checks (each defence fails its test when removed); Playwright as a fresh user with the screenshots looked at, in light and dark and at phone width; keyboard-only use for the forms. The Docker phase suites are needed only where compose files or the llm-proxy admin API change (P2): run the proxy unit tests and `sh -n`, and say so if the Docker suites are skipped.

## Open points for the owner

- **Brand:** the wordmark says "Framewrite Workspace", and titles and mails say workspace; a rename is separate.
- **Access:** whether the ARTEX grant (`scripts/kinds.sh grant`) stays how accounts get scanning, or becomes a default for every account.
- **Presets:** the default depths (10, 30 and 60 minutes) are the proposal of the P2c slice, not something the owner has tuned; the token budgets per depth below are first guesses, to be set from real scans (the admin can change them).
