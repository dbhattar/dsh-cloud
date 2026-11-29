# Design: chat channels (talking to your agent from a phone)

Status: **proposed, not built.** Written 2026-11-28 on branch `phase6/chat-delivery-spike`, after the delivery spike. Related: [ideas-chat-channels.md](ideas-chat-channels.md) (the original idea and the provider facts), [research-chat-delivery.md](research-chat-delivery.md) (what was tried and measured; read it first), [plan-phase-5.md](plan-phase-5.md) (idea 35), [email.md](email.md) (the provider pattern this copies), [security-review.md](security-review.md).

How to read the claims: **verified** means run in the Lima VM and recorded in the research document; **read** means taken from the harness or provider documentation and not run; **assumed** means a guess to check before building. Decisions that need the owner are collected in "Decisions needed".

## Summary

A signed-in user links a phone number or chat account to their dsh-cloud account once. After that they can text their agent: the gateway matches the sender to the account, wakes the user's sandbox if it is stopped, hands the text to the same session the browser uses, and sends the answer back through the channel. Approval questions ("may I run this?") come back as short messages with a one-time code; the user answers `YES 4821` or `NO`.

The mechanism is settled by the spike: the gateway acts as a second client of the web process's own API in the sandbox (`/connect`, `session/prompt`, `session/observeEvent`, `$events`), not through ACP or the headless profile. What is new in this document is everything around it: linking and identity, a channel-neutral adapter, a queue, approvals over an unencrypted channel, limits and cost, audit, failure behaviour and a rollout order.

## Goals and non-goals

Goals:
- Start a task, check on a long run, answer an approval and get a result from a phone, with no browser.
- Work after the sandbox has been stopped for idleness (wake it), and never lose an accepted message.
- The same security properties as the browser: the user's own sandbox, the same model token and quotas, an audit row per message, no content in logs.
- Channel-neutral: a fake channel for development, then one real chat channel, then SMS, behind one interface.

Non-goals (for the first version):
- Sending files, images or long transcripts over a channel (a link to the signed-in web app instead).
- Group chats, several people sharing one agent, or a channel owned by a team.
- Voice, WhatsApp, Slack apps and email-in as channels (the interface should allow them later).
- Letting a channel start work for a person who has never signed in to the web app.
- Changing the harness. Everything uses interfaces it already has, and its own configuration patches where needed.

## What is already settled (from the spike)

| Question | Answer | Evidence |
| --- | --- | --- |
| How does a message reach the agent without a browser? | A client of the web process's API: `GET /connect?token=…&interactions=…` gives its own API peer; `POST /api/<ns>/<method>` for calls; the mux WebSocket for streams. | verified |
| Does it share the browser's session? | Yes: prompting the session the browser has open works, the open tab updates live, and it works with no tab. ACP and headless cannot join that session. | verified |
| Wake a stopped sandbox? | Yes, through the existing `ensure()`; about 6.5 s from stopped to reply (warm images, fake model). | verified, one run |
| Idle timer vs a long turn? | The channel's connection counts as an open socket (`wsOpen`/`wsClose`), so a 22 s turn survives a 10 s idle limit; without it the sandbox is stopped mid-turn. | verified, with a mutation |
| Approvals? | `approval/request` arrives on the `$events` stream, the client answers `allowed-once` or `rejected` through `$events/result`; a client that connects late is shown pending requests. | verified |
| Audit without content? | One row per message with counts only. | verified |
| Provider side (Twilio signatures, trial limits, A2P registration, Telegram polling vs webhook, tunnels) | See [ideas-chat-channels.md](ideas-chat-channels.md). | read, not tried |

Open from the spike (to settle in slice 1, see "Rollout"): whether sessions the channel creates appear in the browser's sidebar; the browser and the channel both answering the same approval; reconnect without missing events; `session/cancel`; a real model; the 5 to 10 s proxy window after a sandbox start.

## Design

### Components

```
 provider (Twilio / Telegram / fake)
        │  webhook (public path, signed)            ▲  send(text)
        ▼                                           │
 ┌── channel adapter ──┐   ┌──────────────── ChannelService (gateway) ───────────────┐
 │ verify + parse      │──▶│ dedupe → limits → identity → inbox (SQLite) → per-user   │
 │ send + segment size │   │ worker: ensure sandbox → ChannelClient → reply formatter │──▶ adapter.send
 └─────────────────────┘   └───────────────┬──────────────────────────────────────────┘
                                           │ /connect, session/prompt, observeEvent, $events (spike code)
                                           ▼
                              user's sandbox: web process, the browser's session
```

- **Adapter** (one per provider, like the mail providers): `verifyAndParse(rawRequest) → { messages: [{ id, from, text }] }` (throws on a bad signature), `send({ to, text }) → { id }`, and static facts (`maxSegment`, `real`, whether it can show buttons). Providers: `fake` (a CLI and a small page, for development and tests), `telegram`, `twilio`. Secrets only from the environment and never logged.
- **ChannelService** owns linking, the inbox, per-user ordering, limits, approvals and reply formatting. It lives in the gateway process (it needs `SandboxManager.ensure`, the idle counters and the audit log) and is off unless `CHANNELS=on`.
- **ChannelClient** is the spike's `channel.js`, hardened (see "Delivery to the sandbox").
- **Settings and admin UI** in the existing React app: connect, verify and unlink a channel; admins switch channels and channel approvals on and off and can revoke a link.

### Linking a sender to an account

Never trust a bare "From" number. Linking happens from the signed-in app:

1. The user opens **Settings → Channels**, picks a channel and enters the address (an E.164 phone number, or nothing for Telegram).
2. The gateway sends a six-digit code to that address (SMS), or shows a one-time deep link (`https://t.me/<bot>?start=<token>`). Codes and tokens are stored hashed, expire in 10 minutes, allow 5 attempts, and are rate limited per account, per address and per IP (the existing `RateLimiter`).
3. The user enters the code in the app (or opens the link). The link row becomes verified. One address belongs to one account at a time; linking an address that another account holds is refused with a generic message and audited.
4. Unlinking: from the app, by the `STOP` keyword, by an admin, and automatically when the account is suspended or deleted. A suspended account's link is ignored.

SIM swap and number recycling are real for SMS: a number that changes hands can receive someone else's agent. Mitigations (all assumed to be enough for a first release, not proven): approvals over a channel are off by default (below), the link shows "last used" in the app, a link unused for 90 days must be verified again, and the reply never contains file contents.

### Data model (gateway SQLite, migrations in the style of `db.js`)

| Table | Columns (main ones) | Notes |
| --- | --- | --- |
| `channel_links` | `id`, `user_id`, `channel`, `address`, `verified_at`, `revoked_at`, `opted_out_at`, `session_id`, `approvals` (0/1), `last_inbound_at`, `created_at` | `UNIQUE(channel, address) WHERE revoked_at IS NULL`. `session_id` is the pinned conversation. |
| `channel_codes` | `link_id`, `code_hash`, `expires_at`, `attempts` | Verification codes and deep-link tokens, hashed. |
| `channel_inbox` | `id`, `link_id`, `provider_msg_id`, `text`, `received_at`, `state` (queued, delivered, dropped) | `UNIQUE(channel, provider_msg_id)` makes provider retries idempotent. The text is deleted when the harness accepts the prompt and any row older than 24 h is swept: the one place content rests in the database, and only so a gateway restart cannot lose an accepted message. |

Addresses are personal data, stored like email addresses are today, so they are in backups (note in [backup.md](backup.md)). Approval requests are **not** persisted: the harness keeps them pending in the sandbox and shows them again to a reconnecting answerer (verified), so the gateway only needs them in memory while it is attached.

### Message flow

1. **Webhook** `POST /gw/channel/<provider>/webhook` (a public path, no cookie). Cheap checks first (body at most 8 KiB, a per-IP limit), then the provider's signature over the exact configured public URL and the raw body, compared in constant time. A bad or missing signature gets 403 and an audit count, nothing else. Reply 200 at once and do the rest in the background (assumed: providers time out within seconds; to check per provider).
2. **Dedupe and keywords.** A provider message id already seen is dropped. `STOP`, `HELP` and `START` are handled first and always, whatever the account state (SMS rules require them). Everything else needs a verified, not-opted-out link.
3. **Unknown sender:** no reply (an auto-reply to unknown numbers makes the service a spam source and an account oracle); one audit counter per hour per sender, no number stored for unlinked senders beyond a hash.
4. **Limits** (below), then the row goes into `channel_inbox` and a per-user worker takes the oldest queued row. One turn at a time per account; a second message while one runs is queued (the API's `queue` mode) and the user gets a short "queued" reply.
5. **Worker:** `ensure(userId)` wakes the sandbox. If that fails or is refused, the user gets the short designed reason from `states.js` (capacity, disk, quota, held, suspended), and the row is dropped, not retried for ever. While the sandbox starts, one message says "Starting your workspace, this takes about 10 s" (only if it was stopped).
6. **Deliver:** ChannelClient opens the observer before sending the prompt, sends `session/prompt`, deletes the inbox text, and watches events until `turn/end`.
7. **Reply:** the `assistant/message` text of the turn is formatted for the channel (below) and sent. On failure, retry three times with backoff, then drop and audit `channel.reply_failed`.

### Delivery to the sandbox

The spike code, with these changes before it is used for real:
- **Keep the launch token** the gateway already reads in `#start` in the cache entry instead of re-reading the container log (the spike reads the last 300 lines, which can lose the boot line in a long-running sandbox). The token never leaves the gateway process.
- **Use the browser's workspace** for a new session (the entrypoint's default workspace folder), not a hard-coded `/workspace`.
- **A background observer, not a request.** The spike holds an HTTP request open for the whole turn. In production the webhook has already returned, so the observer is a task owned by the worker. It holds `wsOpen` for as long as it observes a turn or a pending approval, and releases it afterwards, so the idle timer and the busy rule behave as they do for a browser.
- **Reconnect.** `observeEvent` delivers only events after it is ready. On a dropped connection the worker reconnects and reads the history page since the last seen sequence number (the API has `session/page` and `session/events`; **not yet tried**). Replies are **at most once**: a reply that could not be read back is replaced by "The agent finished, but I could not read the answer; open the app" rather than guessed.
- **Connect as an observer by default** (`interactions=none`) and as an answerer (`answer`) only for a link with approvals enabled, so that a channel that cannot answer does not register as the approval handler.

### Session model

One pinned session per link (`channel_links.session_id`), created on the first message in the user's default workspace, so the thread is the same agent the browser shows. The keyword `NEW` starts a fresh session and re-pins. Whether the channel's sessions show in the browser sidebar was **not checked**; if they do not, the first version still works and the web app gets a link to open it (slice 1 task).

### Approvals

The harness asks for an approval when a command needs wider permissions than the session's sandbox mode. Over a channel:

- The service sends one message: what is being asked (the harness's own display text, e.g. "Allow this operation with danger-full-access permissions: <reason>"), a four-digit code bound to this request, and the expiry: `Reply YES 4821 to allow once, NO to refuse. Expires in 10 min.`
- Only `YES <code>` from the verified link allows it; anything else, or `NO`, rejects; no answer by the expiry rejects (the service answers `rejected` itself, which was verified). A code is valid for one request only, which stops a late or stray `YES` from approving something else.
- **Default: channels may reject but not allow.** A link has `approvals = 0` until the user turns it on in the app, an admin can switch channel approvals off for everyone, and the message always names what is being allowed. The reasons: SMS is unencrypted and phishable, SIM swap exists, and a text is easy to misread on a lock screen. Turning it on is a deliberate step for the person who wants "approve from my phone".
- With a browser attached too, both can answer; who wins was **not tested**. Until it is, the channel does not answer while the account has an open browser socket (the gateway knows this from its own counters).

### Idle timer, busy rule and long turns

A channel turn keeps the sandbox alive exactly as a browser socket would (verified for the turn; the rule for pending approvals is assumed and follows from the same counter). After the turn ends the normal idle timer runs. For a turn longer than a set time (default 90 s) the user gets one "Still working" message and the observer keeps running in the background; the final answer arrives when the turn ends, up to the existing busy cap (`MAX_BUSY_SECONDS`, 2 h). If the cap stops the sandbox, the user gets the designed "stopped" reason.

### Reply formatting and privacy

- Send only the assistant's final text, never tool output, file contents or the transcript. Strip markdown, collapse code blocks to "(code omitted)", and cap the length per channel (SMS: three segments, then "Open the app for the full answer" with the sign-in link; chat apps allow more).
- A best-effort redactor removes obvious secrets from outgoing text (private-key blocks, tokens with known prefixes such as `sk-`, `ghp_`, `dshu_`). It is best effort: the agent's own text can still hold sensitive material, and channels are not end-to-end encrypted. The setup screen says so. For the first users (security professionals) this matters most: the default is the short summary, not the detail.
- Inbound and outbound text is never logged and never in the audit trail. The only content at rest is the inbox text until delivery (at most 24 h).

### Limits, cost and abuse

| Control | Default (to tune) | Why |
| --- | --- | --- |
| Inbound per link | 20 per hour, 100 per day | A stolen number cannot burn tokens or cost unboundedly. |
| Outbound segments per account per day | 100 | The SMS cost ceiling; chat apps count messages. |
| Outbound segments, whole service per day | an admin setting | A global budget so one bug cannot run up a provider bill. |
| One turn at a time per account | queue the rest, at most 5 | Bounds work and memory. |
| Message length | 2000 characters in | Matches the spike; longer is refused with a message. |
| Model tokens | the existing per-user and global quotas | A channel turn uses the same `LLM_PROXY_TOKEN` as the browser, so llm-proxy metering applies unchanged (read from the setup; checked in the spike only with a fake upstream). |
| Verification codes | 5 attempts, rate limited by account, address and IP | Stops guessing and SMS bombing. |

### Audit

New events, all counts and identifiers, never content: `channel.link`, `channel.unlink`, `channel.verify_failed`, `channel.inbound` (link id, bytes), `channel.refused` (unlinked, rate, quota, opted_out, suspended), `channel.message` (as in the spike: duration, approvals), `channel.approval` (asked, allowed, rejected, expired), `channel.reply_failed`, `channel.webhook_rejected` (bad signature). Phone numbers are not written to the audit trail; the link id is.

### Failure behaviour

| Situation | Behaviour |
| --- | --- |
| Sandbox cannot start (capacity, disk, quota, held, suspended) | One short reason from `states.js`; the message is dropped, not retried. |
| Provider retries the same webhook | Deduplicated on the provider message id; at-least-once in, once processed. |
| Gateway restarts with queued rows | The worker resumes queued rows at startup (delivery is at-least-once for accepted messages). A turn already running in the sandbox keeps running; its reply is sent only if the worker re-attaches and reads it, otherwise the user sees the "could not read the answer" message. |
| Provider outage on send | Three retries with backoff, then drop and audit. |
| Sandbox crashes mid-turn | The turn ends with an error reason; the user gets "Your workspace stopped unexpectedly" (the watchdog may restart it). |
| Approval never answered | Rejected at the expiry, with a short message. |
| Account suspended, link revoked, opted out | Inbound is ignored (STOP and HELP still answered), and the observer is closed. |
| Bad signature | 403, audit count, no processing. |

## Security considerations

- **Spoofed webhook:** the signature is checked against the exact public URL and the raw body, constant-time. A public URL setting (`PUBLIC_URL`) is already required; a tunnel or proxy that rewrites the host or scheme breaks validation, so the service builds the URL from configuration, never from the request (read from Twilio's documentation, not tried).
- **Exposure:** only the webhook path is public; the settings and admin routes keep their cookies. For local development a tunnel covers only that path.
- **Prompt injection through the channel:** the text is the user's own, as typed in the browser, and the agent's sandbox, egress filter and policy are the same. A stolen number is the main new risk, which is why approvals are off by default and the quotas are tight.
- **Account enumeration:** unknown senders get no reply; linking errors are generic.
- **Secrets:** provider keys only in environment variables, never in the audit trail or logs; added to the secret checks in `scripts/` and the production notes.
- **Backups** now contain addresses and queued text; `docs/backup.md` says so and the encrypted-backup advice applies.
- **The spike route** `POST /gw/api/channel-spike` and `CHANNEL_SPIKE` are removed when slice 1 lands; it must not ship in a production image.

## Options considered

| Choice | Picked | Rejected, and why |
| --- | --- | --- |
| Delivery | Gateway as a client of the web API | ACP/headless: cannot join the browser's session, one process per message; gives a second, invisible conversation. Patching ACP into the web profile: stdio-only transport and the same session-ownership error (read). Writing to the session file from another process: the harness forbids two writers by design. |
| Where the logic lives | Gateway process | A separate channel service: it needs the gateway's sandbox manager, idle counters, audit and database, so it would duplicate them. |
| First real channel | See D1 | SMS first: carrier registration and per-message cost before anything is proven. |
| Message persistence | Inbox rows deleted on accept | Memory only: loses messages on restart. Keeping the text for good: needless content at rest. |
| Approvals | Reject-by-default over channels, code-bound opt-in to allow | Allow by default: unencrypted and phishable. Never allow: removes the most useful phone feature. |

## Rollout

| Slice | Content | Done when |
| --- | --- | --- |
| **S1 core, fake channel** | Tables and migration; `ChannelService`; the fake adapter with a CLI and a settings-page test harness; linking via the app; hardened ChannelClient (token kept, workspace, background observer, reconnect from history, `NEW`); limits; audit; approvals with codes; the spike route removed. Browser check of Settings → Channels as a fresh user. | Unit tests with a fake sandbox that uses the real event envelope; a live suite (`phase5/channel`) covering wake, queueing, approvals, expiry, restart, suspension, limits; the open items from the spike settled and written down. |
| **S2 Telegram** | Adapter (polling first: no public URL needed), deep-link linking, buttons for approvals. | A real bot talks to a Lima sandbox; STOP and unlink work. |
| **S3 SMS (Twilio)** | Adapter, signature check with the public URL, STOP/HELP/START, segment cap and cost ceiling; carrier registration is an operations task outside the code. | A trial account to a verified number through a tunnel; spoofed and replayed webhooks rejected. |
| **S4 notices** | One-way "task finished", "quota nearly used" over the same adapters (plan ideas 19 and 28); needs an observer for browser-started turns too. | Opt-in per link; counted in the outbound budget. |

Effort: S1 is the bulk (about as large as P5-8); S2 and S3 are each a small adapter plus linking.

## Decisions needed

| # | Question | Recommendation |
| --- | --- | --- |
| D1 | First real channel? | Telegram by polling (free, no public address, buttons for approvals), then SMS. |
| D2 | May a channel allow approvals at all? | Off by default, per-link opt-in, with an admin switch to disable it everywhere. |
| D3 | One pinned session per link, or a new one each time? | Pinned, with `NEW` to start over. |
| D4 | Keep inbound text in the database until delivered (at most 24 h)? | Yes; it is what makes restarts safe. |
| D5 | Who pays for SMS, and what is the ceiling? | A per-account daily cap plus a global admin cap, set before S3. |
| D6 | Who can link a channel? | Any signed-in, welcomed, non-suspended account; an admin switch turns channels off globally. |
| D7 | Is it acceptable that replies are at most once after a gateway restart? | Yes for the first version (the user is told and can open the app). |

## Test plan

- **Unit (no Docker):** adapter parsing and signature checks (valid, bad, replayed, wrong URL), linking (code expiry, attempts, one address per account), inbox dedupe, keyword handling, limits, approval code binding and expiry, reply formatting and redaction, audit rows holding no content, migrations, `CHANNELS` off by default. The fake sandbox must use the real event envelope (`{type, seq, time, data}`); the spike showed that a wrong fake hides real bugs.
- **Live (Lima, deletes data: back up first):** wake and answer, queueing in order, a turn longer than the idle limit, approvals (allow, reject, expire, wrong code), gateway restart with queued rows, suspension, limits. Each test is checked against a mutation that removes the feature, as the spike's idle-timer test was.
- **Browser:** the Settings → Channels screens as a fresh user (AGENTS rule 2), including the privacy notice and the approvals switch.
- **Security:** spoofed and replayed webhooks, unknown sender (no reply), number taken over by another account, STOP, link revoked while a turn runs.

## What was verified, and what was not

Verified (spike, see the research document): the delivery mechanism, session sharing, live tab update, wake from stopped, idle timer with a mutation, approvals through the gateway, the audit shape, the one-at-a-time guard.

Read, not run: the provider facts (signatures, trial limits, polling), `session/page` for reconnect, `session/cancel`.

Assumed, to check in slice 1: that providers accept a fast 200 with background processing, the default limits, the 90-day re-verification, whether the sidebar shows channel sessions, both-answering behaviour, and the proxy window after a sandbox start.

Known gaps: no real model was used; no real provider was contacted; the spike code is not production quality (see "Delivery to the sandbox").
