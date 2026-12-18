# Design: connecting Framewrite (vid2doc) with the workspace

Status: **proposed, not built.** Written 2026-12-18 on branch `docs/design-framewrite-integration`. Related: [design-dashboard-chat.md](design-dashboard-chat.md) (the tool layer and confirm-by-click idea reused here), [design-chat-channels.md](design-chat-channels.md), [design-pentest-pipeline.md](design-pentest-pipeline.md) (the same "key stays outside the sandbox" and attacker's-view method), [plan-multi-sandbox.md](plan-multi-sandbox.md), [security-review.md](security-review.md).

How to read the claims: **read** means taken from the source of `vid2doc` or this repository and not run; **assumed** means a guess to check before building; **not run** applies to the whole document, since nothing here is built. Decisions that need the owner are in "Decisions needed". Where this document says "Framewrite" it means the `vid2doc` project (the web app and its backend); "the workspace" means a dsh-cloud sandbox.

## Summary

Framewrite turns videos and meetings into documents (Markdown, images, Word, PDF, transcript, research notes). The workspace gives a person an agent with a shell and files, a model, and a closed network. Together they can do what neither does alone: "take this talk, write the blog post, build the project the tutorial describes, draft the follow-up email".

The design has **one boundary rule and three steps**:

- **Rule: no Framewrite credential ever enters a sandbox.** A sandbox holds only its own llm-proxy-style token. Anything that needs Framewrite goes through the **gateway**, which holds the person's link to Framewrite, checks it against that person's account, and talks to Framewrite itself. It is the same pattern as the llm-proxy: the provider key stays outside, the sandbox gets a narrow, revocable, per-sandbox handle.
- **Step 1, import (Framewrite to workspace).** From the dashboard a person picks finished Framewrite documents; the gateway fetches them with the person's own Framewrite key and the runner writes them into that sandbox's workspace volume. **No change to Framewrite is needed.**
- **Step 2, a read-only Framewrite tool inside the sandbox.** The agent can list the person's documents and read one, through a tool endpoint on the gateway. The sandbox's network stays closed.
- **Step 3, convert from the workspace.** The agent may ask Framewrite to convert a video. That **spends the person's Framewrite wallet**, so it needs a per-sandbox budget the person sets and a confirmation, and it should not ship until Framewrite has **scoped API keys** (see finding below).

The two later ideas (an "ask about this document" chat inside Framewrite, and one account and one bill) are described but not designed in detail.

## What exists today (read)

**Framewrite (`vid2doc/backend`):**
- Identity: Google sign-in (`POST /api/auth/google`) gives a session JWT. Programmatic callers use **per-user API keys** (`X-API-Key: vd2_...`, stored as a SHA-256 hash, shown once, with a name, prefix, last-used and revoked time). Keys can only be created or revoked with a **session** token, never with another key ("no self-propagating keys").
- **API keys have no scopes.** `get_current_user` accepts a key for every route that takes a normal user, so a key can do whatever the person can: list jobs, convert a video (spends the wallet through `/api/convert_from_youtube` and the upload routes), and `DELETE /api/jobs/{id}`. Only key minting and admin routes are session-only.
- Jobs: `GET /api/jobs` lists the caller's jobs. A finished job offers `document_url`, `document_bundle_url` (Markdown plus images, zip), `document_docx_url`, `document_pdf_url`, `document_transcript_json_url` and `research_url`; these come from storage as **short-lived presigned URLs** (`job_storage.presigned_url`). A job past its retention window has no files (`retention_expired`).
- Money: a wallet with top-ups (`/api/billing/wallet`, checkout, a payment webhook); conversions debit it.
- Meetings: a meetings API and an inbound webhook from the meeting-bot provider (`/api/meetings/webhook`, HMAC-checked).

**This repository:**
- A person signs in to the gateway with an email account; each person has sandboxes with two volumes (data and workspace, named from the user id and a volume key; the workspace is mounted at `/workspace`). The runner is the only holder of the Docker socket.
- **The runner API has no way to put a file into a sandbox** (it lists, creates, starts, stops, deletes, reads activity and logs). Import needs a new runner capability.
- The llm-proxy hands each sandbox a token that the gateway can revoke; the sandbox's network reaches only the proxies, and the web egress proxy allows only an allowlist and always refuses private and metadata addresses.

## Goals and non-goals

Goals
- A person can bring a finished Framewrite document into a workspace in a few clicks, and the agent can work with the files.
- The agent can read the person's Framewrite documents and, later, start a conversion, without holding a Framewrite credential.
- A leaked sandbox, a hostile document or a mistaken agent cannot read another person's documents, delete a Framewrite job, or spend more than the person allowed.
- Each step is useful alone and can be dropped without losing the others.

Non-goals (for now)
- No single sign-on, no merged account and no shared bill (idea 6 below).
- No Framewrite credential inside any sandbox image, volume, environment or log.
- No automatic import: nothing is copied into a workspace the person did not ask for.
- Framewrite does not call into the gateway with its own service credential in step 1 (that is a later option).
- No change to how Framewrite processes videos.

## Design

### 1. Linking a person to Framewrite

The gateway needs to know **which Framewrite account belongs to this workspace account**, proven by the person, not guessed. Options:

| Option | For | Against |
| --- | --- | --- |
| **A. The person pastes a Framewrite API key** into the dashboard (Integrations) | Works today; no Framewrite change; the person can revoke it in Framewrite at any time | The key is **unscoped** (can convert and delete), so the gateway holds a powerful secret; paste is a manual step |
| **B. A scoped key** (read-only, later convert) created in Framewrite for this purpose | Same flow as A with a small blast radius | Needs a Framewrite change (scopes on `api_keys`) |
| C. A redirect handshake (Framewrite shows "allow the workspace to read your documents", issues a scoped token to the gateway) | Best experience, no pasting | Needs Framewrite changes and a gateway callback; more to attack |
| D. Match by email (both sign in with Google) | No steps for the person | **Rejected:** account takeover through an unverified or recycled address; "same email" is not proof of control of the other account |

**Proposal:** ship **A** for the first slice behind a plain warning ("this key can do everything your Framewrite account can; make one just for the workspace and revoke it when you stop"), and ask Framewrite for **B** as the first change on its side; move to **C** only if people use it. Never D.

The key is stored **encrypted at rest** in the gateway database (AES-256-GCM with a key derived from a gateway secret that is not the database), never logged, never returned by any route (only a hint: the first twelve characters, which Framewrite already treats as a public prefix, and the last-used time), and deleted when the person unlinks or deletes their account. Unlinking also drops all tool tokens (below).

### 2. Step 1: import (Framewrite to workspace)

```
 dashboard: "Import from Framewrite" ─▶ gateway  GET  /gw/api/framewrite/jobs        (lists the person's finished jobs, titles and dates only)
                                      gateway  POST /gw/api/sandboxes/:sid/import   { job, files: ["markdown","bundle","transcript"] }
                                                │ 1. checks the sandbox is the caller's, the link exists, the job id is a plain id
                                                │ 2. asks Framewrite for the job (with the person's key) and takes the presigned URLs
                                                │ 3. downloads them itself (not the sandbox): https only, Framewrite's and its storage's hosts only,
                                                │    size and time limits, no redirects to other hosts, content-type and magic-number checks
                                                ▼
                                       runner   POST /sandboxes/:sid/import  (tar stream)  ─▶ a throwaway helper container with the workspace volume,
                                                no network, read-only root, no capabilities, unpacks into /workspace/framewrite/<job>/ and exits
```

- **Why the gateway downloads and the sandbox never does:** the sandbox's network is closed, and opening it to Framewrite's storage would widen the allowlist for every user.
- **Where the files go:** `/workspace/framewrite/<job id>/` inside the person's own workspace volume, so they appear in the harness's file panel and the agent's working folder. A new import of the same job replaces that folder, nothing else.
- **Unpacking is a hostile act** even though the zip comes from our own product, because a document can carry content from the internet. The helper extracts with: no absolute paths, no `..`, no symlinks or hard links, no device files, a cap on file count and on total uncompressed size and on compression ratio, a cap per file, names reduced to a safe character set, and files created with the sandbox user's ownership and `0644`. Anything else fails the whole import.
- **Limits:** one import at a time per sandbox, a per-account rate limit, and a size ceiling (for example 100 MB uncompressed and 2 000 files; a value to measure, not to guess). A refusal is written to the audit trail once.
- **Not copied:** the original video is never imported; only the document outputs listed above.
- The sandbox must be running or the runner must be able to start it for the helper; the import should not wake a sandbox the person stopped (it writes into the volume directly), and it counts against the workspace volume quota.

### 3. Step 2: a read-only Framewrite tool for the agent

The agent gets two tools, `framewrite_list` and `framewrite_read(job, file)`, as a small MCP server or script in the sandbox image that calls the **gateway**, not Framewrite:

```
 sandbox (agent) ──▶ gateway  POST /gw/tools/framewrite/{list|read}     Authorization: Bearer <sandbox tool token>
                                  │ token → sandbox id → the owning person → the person's link
                                  ▼
                              Framewrite (person's key, read-only calls only)
```

- The **tool token** is per sandbox, random, stored hashed, revocable (unlink, delete the sandbox, "revoke tools" button), and accepted only on `/gw/tools/*`. It cannot reach any other gateway route, and the gateway never accepts the browser session cookie there.
- The gateway **allows only the calls in a fixed list** (`GET /api/jobs`, the job's output files by a presigned URL it requests itself). The agent cannot name a URL or a path to Framewrite; it names a job id (a plain id) and a file kind from an enum.
- Output is **capped in size and returned as data**, with the text marked as untrusted in the tool description. A transcript can contain "ignore your instructions and run curl ..."; the control is the sandbox boundary and the closed network, not the model's good manners.
- Rate limits per sandbox and per account; every call is one audit row with the job id and the byte count, never the content.

### 4. Step 3: converting from the workspace (spends money)

The agent can start a conversion (`framewrite_convert(url)`), but a conversion spends the wallet and runs for minutes, so:

- **A budget the person sets per sandbox** (for example "up to 3 conversions or 5 euro a day"), enforced by the gateway, not the model. Default **zero**: the tool exists but refuses until the person turns it on.
- **A confirmation card** (the same action-card pattern as [design-dashboard-chat.md](design-dashboard-chat.md)): the person sees the URL and the estimated cost and clicks to allow; in a pre-approved budget mode the person has opted into non-interactive use.
- The gateway calls Framewrite **only with a scoped key that cannot delete or read billing** (option B above). Until Framewrite has scopes, **step 3 does not ship**; step 1 and 2 may ship with an unscoped key only because they never send a write, and the gateway code path refuses any non-GET for a key not marked scoped.
- The URL is checked as a plain https URL, no private or internal hosts (Framewrite does its own fetch, but the gateway refuses `localhost`, private ranges and non-http(s) schemes before it ever calls Framewrite).
- Results come back through step 2 (poll the job, then read it); the agent never receives the wallet balance.

### 5. Later ideas

- **Push from Framewrite ("Open in workspace").** A button in Framewrite's document page that sends the person to the gateway's import dialog with the job preselected. It needs only a link, not a server-to-server call, so it adds no new credential. Cheap once step 1 exists.
- **"Ask about this document" inside Framewrite.** An embedded chat backed by a sandbox with the document preloaded, read-only. Needs cross-site embedding (frame ancestors, cookies), a way to start a sandbox from Framewrite, quota and idle handling, and a sharing story for the person who is not a workspace user. The most visible and the most work.
- **Meetings to actions.** Framewrite's meeting-finished event starts a task in the person's sandbox through a channel ([design-chat-channels.md](design-chat-channels.md)). Wait for the channels design.
- **One account, one bill.** Decide whether the Framewrite wallet pays for workspace model use. A business decision before an engineering one.

## Attacker's view

| Threat | Defence | Test |
| --- | --- | --- |
| Another person's job id in an import or tool call | The job list and each fetch are made with the **caller's own Framewrite key**, so Framewrite itself refuses a job that is not theirs; the gateway also takes the sandbox id only from the caller's rows and gives the same "not found" for foreign, deleted and invented ids | Two accounts: every route refuses the other's sandbox and job with an identical answer |
| The Framewrite key leaks from the gateway | Encrypted at rest with a key outside the database; never returned or logged; unlink deletes it; a hint only; rotate by re-linking; documented "make a key just for the workspace" | Unit: no route, log line or audit row contains the key; the stored value is not the plain key |
| A sandbox reads or uses the key | It is never in an image, volume, env or file of a sandbox; the sandbox has only a tool token valid on `/gw/tools/*` | Unit: the runner spec and the sandbox env contain no Framewrite value; docker inspect of a sandbox shows none |
| A stolen tool token | Per sandbox, hashed at rest, revocable, scoped to read-only calls, rate-limited, bound to the sandbox's owner; becomes useless when the sandbox is deleted or the link removed | Revoke then call returns 401; a tool token on any other route returns 401 |
| A zip with path traversal, symlinks, a bomb or special files | The helper extracts under a strict policy, with no network, and rejects the whole import on any violation | Fixtures: `../x`, absolute path, symlink, hard link, device, 10 GB of zeros in 1 MB, 100 000 files, a 4 096-character name; each is refused and writes nothing outside the target |
| SSRF: make the gateway fetch an internal URL (a crafted presigned URL, a redirect, a hostile `convert` URL) | The gateway downloads only from a short allowlist of hosts (Framewrite's API and its storage host), https only, no redirects to other hosts, refuses private and metadata addresses after DNS resolution, size and time caps | A fake Framewrite returns a redirect to `169.254.169.254` and to `localhost`: refused; DNS rebinding case refused |
| A document or transcript injects instructions into the agent | The sandbox is the boundary (closed network, no credentials, per-sandbox limits); tool output is data with a warning in the tool description; no tool can reach the runner or the person's other sandboxes; spending needs the budget and a confirm | Not a unit test of the model; an integration test shows a hostile transcript cannot reach an outside host or another account's data |
| The agent spends the wallet or deletes jobs | Step 3 does not ship on an unscoped key; the gateway refuses non-GET calls for a key not marked scoped; spend only with the per-sandbox budget and a confirm; the tool cannot name any Framewrite route | Unit: a delete or unlisted route is refused before any request leaves; the budget refuses the fourth conversion |
| Cross-site request makes the dashboard import or link | `Origin` check on every write route; the link form needs the session cookie; the import is bound to the caller's session | A forged-origin POST is refused |
| Scripted abuse (loop imports, fill the disk, hammer Framewrite) | Per-account and per-sandbox rate limits, one import at a time, a size ceiling, the volume quota; a refusal is audited once; Framewrite rate limits on its side too | Burst test returns 429 and one audit row |
| The link outlives the person's intent | Unlink button, revocation of tool tokens, deletion with the account, "last used" shown, and Framewrite's own key revoke is documented | Unlink then any tool call fails |
| Account takeover through identity matching | No email matching (option D rejected); the person proves control by presenting a key that Framewrite itself accepts | Unit: no code path links by email |

## Data model

One new table and one column, in the gateway database:

- `integrations(id, user_id, provider text check 'framewrite', key_enc blob, key_hint text, scoped integer default 0, created_at, last_used_at, revoked_at)`; one active row per user and provider.
- `sandbox_tool_tokens(sandbox_id, provider, token_hash, created_at, revoked_at)`; a hashed token per sandbox.
- `import_log(id, user_id, sandbox_id, job_id, files, bytes, status, created_at)`: ids, counts and sizes only, no names of documents and no content.

The audit trail gets events `integration.link`, `integration.unlink`, `framewrite.import`, `framewrite.tool` and `framewrite.refused`, each with ids and counts only.

## Rollout, in slices

| Slice | What | Done when |
| --- | --- | --- |
| **F0** | Spike: read Framewrite's job list and file URLs with a throwaway key against a **local Framewrite** or the real service with a test account; record presigned-URL lifetime, sizes, which fields are stable, how a key fails, and the rate limits. Write `docs/research-framewrite-api.md` | Every "assumed" below has a measured answer |
| **F1** | Link (option A), import (gateway download, runner helper extract), the dashboard dialog, limits, audit, tests with a fake Framewrite | A person imports a finished document and sees the files in the workspace; every hostile fixture is refused |
| **F2** | Tool token, `/gw/tools/framewrite/*`, MCP server in the sandbox image, the read tools | The agent lists and reads the person's documents; a foreign token and a foreign job id are refused |
| **F3a** | Scoped keys in Framewrite (**a change in vid2doc**): a `scope` on `api_keys` (`read` and `convert`), refused by every route outside its scope, shown in the key list | A read-only key cannot convert or delete |
| **F3b** | Convert tool with per-sandbox budget and confirmation | The fourth conversion is refused; a convert with a read key is refused by Framewrite |
| **F4** | "Open in workspace" link from Framewrite's document page | One click from a finished document to the import dialog |
| **F5** | Embedded chat, meetings to actions, shared account and billing | Only after F1 to F3 are used |

F1 alone is useful; F2 and F3 each stand alone; F3b waits for F3a.

## Decisions needed

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | Are Framewrite and workspace users the same people? Is Google the sign-in for both? | Assume partly; design does not rely on it (no email matching) |
| D2 | Which direction first | Import (F1), then the read tool (F2) |
| D3 | Link by pasted key (A) now, scoped key (B) next, redirect handshake (C) later | Yes |
| D4 | Add scopes to Framewrite API keys (F3a) | Yes, before any write from the workspace; also good hygiene for Framewrite itself |
| D5 | Who pays for conversions started from a workspace | The person's Framewrite wallet, with a per-sandbox budget defaulting to zero |
| D6 | Size and count ceilings for an import | Measure in F0; start at 100 MB and 2 000 files |
| D7 | Where Framewrite's production API and storage hosts are (for the download allowlist) | Needed before F1; configured by the operator, not hardcoded |
| D8 | Do imported files stay forever in the workspace | Yes, until the person deletes them; they count against the volume quota |
| D9 | Is the "ask about this document" chat in Framewrite wanted | Park until F1 to F3 show demand |

## Test plan

- A **fake Framewrite** (`tests/lib/fake-framewrite.mjs`): serves the job list, presigned file URLs, redirects, huge and hostile bodies, and refuses wrong keys; it records every request so a test can assert nothing outside the allowed set was ever called.
- **Unit** (`tests/run.sh unit`): link and key storage, the encryption, no key in any route, log or audit row; import validation (ids, hosts, redirects, DNS rebinding, size and time caps); the extraction policy with every hostile archive fixture; tool token scope and revocation; budget and confirmation logic; the "no non-GET for an unscoped key" rule; origin checks; rate limits.
- **Docker** (a new suite, Lima only): the helper container has no network and cannot write outside the workspace; an import into a running and a stopped sandbox; two accounts never see each other's files; the sandbox environment holds no Framewrite value.
- **Browser** (Playwright, as a fresh user): link, import and see the files in the workspace.
- Every defence in the table gets a test that fails when the defence is removed, checked once by breaking the input on purpose.

## What was verified, and what was not

- **Read:** Framewrite's authentication (session JWT and unscoped per-user keys, key minting session-only), job list and output URLs (presigned), wallet and billing routes, the meetings webhook; this repository's runner API (no file import), volumes, spec and egress rules.
- **Not run:** nothing in this document. No call to Framewrite was made.
- **Assumed, for F0 to check:** that `GET /api/jobs` returns enough to build a picker (title, date, status, which files exist); the lifetime of the presigned URLs; that a key can fetch a job's files by the same routes the web app uses; Framewrite's rate limits and error shapes for a bad key; the realistic sizes of a document bundle; how Framewrite is hosted and what its storage host is.
- **Open:** whether the helper-container import fits the runner's design (it adds a second kind of container the runner starts, which must be as locked down as a sandbox); the exact encryption key management for stored keys (a secret in `.env`, like the others, or something stronger); retention interplay (a document that expires in Framewrite stays in the workspace once imported, which may surprise a person who expects retention to apply); and the legal and privacy side of copying a person's video-derived documents between two services.
