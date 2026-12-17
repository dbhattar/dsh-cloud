# Design: chat channels (talking to your agent from a phone)

Status: **proposed, not built.** Written 2026-11-28 on branch `phase6/chat-delivery-spike`, after the delivery spike; **revised 2026-12-16** for SMS as the first real channel, for accounts with several sandboxes, and for the second sandbox kind (ARTEX): read "Revision 2026-12-16" first, it changes the parts of this document it names. Related: [ideas-chat-channels.md](ideas-chat-channels.md) (the original idea and the provider facts), [research-chat-delivery.md](research-chat-delivery.md) (what was tried and measured; read it first), [plan-phase-5.md](plan-phase-5.md) (idea 35), [email.md](email.md) (the provider pattern this copies), [security-review.md](security-review.md), [research-artex.md](research-artex.md) (the second kind), [plan-multi-sandbox.md](plan-multi-sandbox.md) (several sandboxes per account).

How to read the claims: **verified** means run in the Lima VM and recorded in the research document; **read** means taken from the harness or provider documentation and not run; **assumed** means a guess to check before building. Decisions that need the owner are collected in "Decisions needed".

## Summary

A signed-in user links a phone number or chat account to their dsh-cloud account once. After that they can text their agent: the gateway matches the sender to the account, wakes the pinned sandbox if it is stopped (an account may have several, of two kinds: see the revision below), hands the text to the same session the browser uses (harness) or to the task's main agent (ARTEX), and sends the answer back through the channel. Approval questions ("may I run this?") come back as short messages with a one-time code; the user answers `YES 4821` or `NO`.

The mechanism is settled by the spike: the gateway acts as a second client of the web process's own API in the sandbox (`/connect`, `session/prompt`, `session/observeEvent`, `$events`), not through ACP or the headless profile. What is new in this document is everything around it: linking and identity, a channel-neutral adapter, a queue, approvals over an unencrypted channel, limits and cost, audit, failure behaviour and a rollout order.

## Revision 2026-12-16: SMS, several sandboxes, two kinds

The first version of this design assumed **one sandbox per person** and **one kind** (the harness). Both are no longer true: an account has several sandboxes (one is active, `MAX_RUNNING_PER_USER` defaults to 1), and a sandbox is either `dsh` (the harness) or `artex` ([research-artex.md](research-artex.md)). The owner's focus is also now an outside phone texting an agent (scenario 2). A separate scenario, chat on the dashboard to create and manage sandboxes, is **not** designed here (see "Where this stops"). What was re-checked, and what changes:

How each claim was checked: **read** = in this repository or in ARTEX's source (commit `ad8d12f`, 2026-12-12, a shallow clone in a throwaway directory, nothing run); **assumed** = a guess to check before building. **Nothing in this revision was run**: no ARTEX instance, no provider account.

### 1. What stays the same

Everything in "What is already settled" holds for the harness. The channel is a client of the sandbox's own interface; the gateway is the only party that holds the sandbox credentials; identity, limits, audit and the "no content in logs" rule do not depend on the kind. The change is that the **client side is per kind** and the **sandbox to talk to has to be chosen**.

### 2. Which sandbox does a text go to?

The first version said "the user's sandbox". With several, a bare text has no obvious target, and a wrong guess is costly: it can start a sandbox, stop another, or run a scan.

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Follow the dashboard's active sandbox | One thing to learn. But switching in the browser silently redirects the phone, and a text can start a sandbox that stops the one open in the browser | Rejected: surprising in both directions |
| **B. Each link pins its own target, changed from the phone** | `LIST` shows the account's sandboxes with short numbers and names; `USE 2` (or `USE <name>`) pins one; every reply starts with the target's name, so the person always sees where a text went | **Recommended** |
| C. A prefix on every message (`#2 scan ...`) | Explicit, but easy to forget and awkward on a phone | Optional shorthand on top of B |
| D. A phone number per sandbox | Unambiguous; costs a number each and cannot scale to many sandboxes | Rejected |

Consequences for the design:
- `channel_links` gets a `sandbox_id` (the pinned target; defaults to the account's original sandbox, so the first text works with no setup) and the per-sandbox conversation state moves to a small table keyed by `(link_id, sandbox_id)` (the harness's session id, or ARTEX's selected task). A sandbox that is deleted drops its pin and the link falls back to the original sandbox; the person is told once.
- **Every lookup goes through the existing owner checks**: the pinned id must belong to the link's account at the time of each message (not only when it was pinned), as for the grid API. `USE` with someone else's number or name answers exactly as one that does not exist.
- **The running cap applies** (`#makeRoomForOwner`, read in `gateway/src/sandbox.js`): starting the target stops the person's least recently used other sandbox, unless that one is busy or starting (then the start is refused with `running_limit`). That rule was written for a person clicking in the browser. From a phone it can **close the workspace the person has open in a tab**, because only the busy signal and in-flight starts protect a sandbox, not an open socket (read; the idle reaper does look at sockets, the switch rule does not). Proposed: a channel-initiated start **refuses instead of switching away from a sandbox with an open browser socket**, and the reply says which workspace is in the way. Needs a decision (D9) and a small change in the manager.
- The wake-up message names the target and its kind ("Starting ARTEX scan-lab, about 10 s").
- **Networks of sandboxes later.** The pin is a *target*, resolved by one function (`resolveTarget(link, text)`), so a future group or network entity can be addressed by the same `USE`. Nothing else in the channel code may assume a target is exactly one sandbox id. No schema for networks is proposed now.

### 3. One interface, a driver per kind

The channel service must not know what a harness session or an ARTEX task is. It talks to a **driver** chosen by the target's kind. The kind registry already says how the gateway signs in to each kind (`connect` in `common/kinds.js`); a driver is the matching "how the gateway talks to it", and a kind without one simply cannot be texted (the reply says so).

| Driver method | `dsh` (the harness) | `artex` |
| --- | --- | --- |
| Unit of work | A **turn** in a session | A **task** (a long scan with a planner and workers) and its **main-agent conversation** |
| `send(text)` (talk to it) | `session/prompt` on the pinned session (queue mode while a turn runs). **Run in the spike** | `POST /api/chat` to the selected task's main agent. Refused while the previous answer is still being written (read: `errTaskChatBusy`) |
| `start(text)` (a new operation) | `NEW`: a new session, then a prompt | Create a task: `POST /api/tasks` with a description and goal. See section 4 for the guard rails |
| `status()` | The turn's events (running, ended) | `GET /api/tasks` and `GET /api/tasks/{id}`: status and finding counts |
| `steer` | `session/cancel` (not tried) | `POST /api/tasks/{id}/control` (pause, resume); add a goal through the goals routes |
| Pending approvals | `approval/request` on the `$events` stream, answered through `$events/result`. **Run in the spike** | `GET /api/intercept/pending`, answered by `POST /api/intercept/pending/{id}/decide` (read). These are ARTEX's interception rules and its **target gate** (a request to touch a new target) |
| Reading the answer | Stream events until `turn/end` | **Not found in the source read so far**: the in-process bridge gets a callback (`Done`) that an HTTP client does not have. The gateway would poll `GET /api/tasks/{id}/chat/status` (`{running}`) and read the conversation messages (`GET /api/conversations/{id}/messages` exists; how a task's main-agent conversation is addressed was not confirmed). **To verify on a running instance** |
| Credentials the gateway uses | The launch token on `/connect` (an extra API peer; the browser's is untouched) | The ARTEX session token (`Authorization: Bearer`) that the gateway's `artex-token` sign-in **already obtains and renews** (read in `docs/research-artex.md`); the password is derived from `RUNNER_SECRET`, so the gateway needs to store nothing new |
| How long it runs | Minutes to the busy cap (`MAX_BUSY_SECONDS`, 2 h) | Hours to days. The busy signal comes from the llm-proxy and is **per person, not per sandbox**; a scan waiting on a tool looks idle and the sandbox can be stopped as idle (known gap in [plan-sandbox-kinds-questions.md](plan-sandbox-kinds-questions.md), "still to do" in [research-artex.md](research-artex.md)) |
| Memory while attached | The observer is a socket and some memory in the gateway; no second `dsh` process | Polling over HTTP; no persistent socket needed |

Driver rules: a driver only ever calls its own sandbox's address on the internal network, using credentials that never leave the gateway process; it returns plain text and small structured values (state, counts), never raw JSON from the sandbox, which the reply formatter would otherwise have to trust; and every driver call has a time limit.

### 4. ARTEX over SMS: what is different and dangerous

ARTEX is an offensive-security tool, so a text can start something with real-world effect, and what comes back are vulnerability findings.

- **Why not ARTEX's own chat bridge.** ARTEX ships one (`docs/chat-bridge.md`, read): Telegram only, no SMS; configured by an administrator in its UI with a bot token stored in its own database, on the user's volume where the agent running inside the sandbox can reach it; it needs outbound access to `api.telegram.org`, which the ARTEX sandbox's **default-deny** egress proxy refuses (by design, see [research-artex.md](research-artex.md)); and Telegram allows one consumer per bot token, so one bot per sandbox does not scale. Its *design* is worth copying and is in this document already in spirit: allowlisted chats only, one-time nonce buttons stored hashed, late answers re-checked, messages older than two minutes dropped, text excerpts off by default and filtered when on. The gateway drives ARTEX's REST API instead, the same second-client approach as for the harness, so one channel implementation serves both kinds.
- **A text can start a scan.** Creating an ARTEX task over SMS is the action an attacker with a spoofed or swapped number wants most. Rules proposed:
  - Creating a task needs its own opt-in on the link (`ARTEX` capability), on top of the account already holding the `artex` kind (`users.kinds`, `ENABLED_KINDS`).
  - **Every creation is confirmed with a code** the gateway sends to the linked number: "Start ARTEX task: *<first 80 characters>* on scan-lab? Reply YES 4821 within 10 min." Creation happens only on the matching code, as for approvals. A sender whose `From` was spoofed on the network does not receive the code, so it cannot confirm (**assumed** to hold: depends on the carrier route and on a SIM swap not having happened; see the SMS threats below).
  - The gateway sends fixed, safe task settings and does not let the text choose them: **target gate on, turbo off** (turbo accepts approval requests automatically, read in `createTaskReq`), no credentials, no custom intercept rules, a fixed time limit. The text becomes the description and goal only.
  - The real boundary on *where* a scan can go is unchanged and does not depend on the text: the strict egress proxy allows only operator-named targets ([research-artex.md](research-artex.md), "Egress policy").
  - A per-account cap on running ARTEX tasks started from a channel, and one on tasks per day.
- **Approvals over a channel: harness and ARTEX are not equal.** For the harness, the first design lets a person opt in to allowing an approval from a phone (code-bound). For ARTEX the pending requests are **target authorisations and interception decisions**. These are the decisions that keep a scan inside what the person is allowed to test. Proposed: **over SMS, ARTEX approvals can be refused but never allowed**, with no opt-in. Allowing a new target is done in the web app. (An owner decision: D10.)
- **What may be said back.** Findings are sensitive and SMS is unencrypted, carrier-visible and often shown on a lock screen. ARTEX's own bridge sends titles, severities and counts by default and withholds evidence. For SMS the default is **counts only** ("task 7: running, 2 high, 5 medium, 9 low; open the app"). Titles and free text are opt-in per link, pass through a filter like ARTEX's (code blocks dropped, credentials and common secret shapes masked, cut short), and never include evidence, request or response data, or target credentials. The harness's reply rules (final text only, no tool output) are unchanged.
- **Long runs and "tell me when it is done".** A scan that runs for hours makes the notice (idea 19, slice S4) more important than for the harness, and needs the gateway to watch ARTEX tasks it did not start from the phone. ARTEX has notification channels of its own (webhook, Slack, email and others, read in `notify/`), but they are pushed **from the sandbox**, which cannot reach the gateway through the strict egress proxy (the proxy refuses private addresses). So the gateway polls `GET /api/tasks` while an observer is attached. How often, and how that interacts with the idle reaper and the busy cap, is open.

### 5. SMS specifics

The first version treated SMS as one adapter among several and recommended Telegram first because it needs no public address and no registration. With SMS the goal, these are the points that were not in the document:

- **Facts about the medium (assumed unless marked; check with the provider's current documentation before building):** 160 characters per segment in GSM-7, 70 with any other character (so an emoji or a curly quote costs a segment), longer messages are split and billed per segment; **no buttons**, so every approval and confirmation is a code; messages can arrive late or out of order; carriers may filter; delivery receipts exist but are not guarantees. The provider facts already collected (Twilio signatures over the exact configured URL, trial accounts limited to verified numbers, US registration, tunnels for local work) are in [ideas-chat-channels.md](ideas-chat-channels.md) and unchanged; they were read, not run.
- **Reachability and cost differ by country.** Which numbers can send to and receive from which countries, what registration the destination needs, and the per-segment price were **not checked** for any particular country. This must be settled with the owner's real users before S3 (D5).
- **Outbound SMS pumping.** Anything that makes the service send an SMS to a number a stranger supplies can be abused for toll fraud. The only such path here is "send a verification code", and it exists only inside a signed-in session with per-account, per-number and per-day limits and a destination-country allowlist; there is no public "text me" form.
- **The sender number is weak proof.** The webhook signature proves the *provider* sent the request, not who owns the sending number: sender IDs can be spoofed on some routes, numbers are recycled, SIMs are swapped. Therefore the sender is only half of the identity (the verified link); anything with effect (a new ARTEX task, an approval, `NEW`, switching to a sandbox that has never been used from this link) needs a code sent *to* the number, which a spoofer cannot read.
- **STOP, HELP, START** are required and are handled before anything else, as in the first design. The provider may also handle STOP itself at its own level (**assumed**, to verify), in which case later sends fail and the link must be marked opted out when the provider reports it.
- **One message at a time per account**, so a person who types three quick texts is not billed three turns; queued messages are merged into one prompt when the previous turn ends (**assumed** to be what people want; to decide in slice 1).

### 6. Attacker's view of the new public surface

The webhook `POST /gw/channel/<provider>/webhook` is the one new public route. Gone through as [AGENTS.md](../AGENTS.md) asks ("think like an attacker"):

| Question | Answer in this design | Test it needs |
| --- | --- | --- |
| Who can call it? | Anyone on the internet can POST. Only a request with a valid provider signature over the configured URL and the raw body is processed; a bad one gets 403 and an audit count, nothing else | forged, replayed and wrong-URL signatures are refused |
| Hostile input | Body at most 8 KiB, form fields with a character and length limit, text at most 2000 characters, control characters stripped; an unknown sender gets **no reply** | oversized, malformed and unicode edge cases are plain 4xx or silent drops, never 500 |
| A script on the other end | Limits per link, per account, per number, per IP and for the whole service (daily segment budget); a refusal is audited once per window | the limits fail when removed |
| What leaks | No account, sandbox or target names to unknown senders; replies name a sandbox only to its owner; no content in logs or audit; findings as counts by default | a test that audit rows and logs contain no message text |
| Least privilege | The webhook handler cannot reach the runner or a sandbox itself: it only queues. The worker holds the sandbox credentials. No new port is opened | the handler's code path has no sandbox call |
| Another account's sandbox | Every message re-checks that the pinned sandbox belongs to the link's account | a link whose pinned sandbox was transferred or deleted is refused |

### 7. Rollout, revised

| Slice | Change from the first plan |
| --- | --- |
| **S1 core, fake channel** | Now includes the **driver interface and the harness driver**, the target pin (`LIST`, `USE`, target named in every reply), and the manager change that stops a channel start from switching away from a sandbox with an open browser socket. |
| **S1b ARTEX driver** | New. First needs the open item "run the real image through the connector and the bridge" on the Lima VM ([research-artex.md](research-artex.md)), then a spike like the harness one: create a task, send to the main agent, read the answer, list and decide pending approvals, pause and resume, all through HTTP with the gateway's token. Done when each row of the driver table is marked run. |
| **S2 first real channel** | The adapter, linking and confirmations for **Telegram** (section 10: polling in development, webhook with a secret header in production, buttons) if the owner agrees with D1 as revised twice; otherwise SMS (Twilio: signature check, STOP/HELP/START, segment cap and budget, code confirmation, a trial account and a tunnel on the webhook path only). |
| **S2b the other channel** | Whichever of Telegram and SMS was not first. Only an adapter, linking and the confirmation style are new. |
| **S4 notices** | One-way "finished", "quota nearly used", "ARTEX task has a new high finding (count only)". Needs the gateway to watch tasks and turns it did not start. |

### 8. Revised and new decisions

| # | Question | Recommendation |
| --- | --- | --- |
| D1 (revised twice) | First real channel? | First revision (section 5): SMS, since it is the stated goal. **After exploring Telegram (section 10): Telegram first, SMS second**, behind one adapter, both developed on the fake channel. Owner's call: SMS first costs registration and per-segment spend before the flow is proven; Telegram first leaves people without the app out until SMS follows. |
| D3 (revised) | Sessions | One pinned conversation per `(link, sandbox)`; `NEW` starts a fresh harness session or, for ARTEX, a new task (with the code confirmation). |
| D8 | How does a text choose a sandbox? | A pin per link, `LIST` and `USE`, the target named in every reply (option B). |
| D9 | May a text start a sandbox that stops the one open in the browser? | No: refuse and say which workspace is in the way. |
| D10 | May an ARTEX approval be *allowed* over SMS? | No. Reject-only, no opt-in; allowing is done in the web app. |
| D11 | May a text start an ARTEX task? | Only for an account that has the `artex` kind and has opted in on the link, with a code confirmation each time, fixed safe settings, and a cap. |
| D12 | What do findings look like over SMS? | Counts by default; titles opt-in and filtered; never evidence. |
| D13 | Which countries must SMS work in, and what is the monthly ceiling? | Owner to say; not checked for any country. |
| D14 | Is Telegram acceptable for the people who will use this (do they have it, is it allowed where they are)? | Owner to say; not checked. |
| D15 | Telegram: polling or webhook in production? | Webhook (an overlap of two gateways during a deploy is harmless), with the secret header and the hourly webhook check; polling for development. |

### 9. Where this stops

- **Creating, renaming and deleting sandboxes by text is not proposed.** That is the control plane (the scenario "chat on the dashboard"). Over SMS it is the worst use of a weak identity: a swapped SIM could delete someone's workspaces. SMS talks to sandboxes that exist; `LIST`, `USE` and `STATUS` are read or pin actions. A dashboard chat would share the command vocabulary (`LIST`, `USE`, a resolver for targets) but would be a signed-in browser feature with the grid API's owner checks, not a public channel; it is designed in [design-dashboard-chat.md](design-dashboard-chat.md).
- **Not verified:** everything in section 3 marked read or assumed. In particular, nothing was run against ARTEX; how a task's main-agent answer is read over HTTP is unconfirmed; the ARTEX approval routes were read by name only; no SMS provider was contacted; the effect of the running cap and the busy signal on a multi-hour ARTEX task started from a phone is reasoned, not measured.

### 10. Telegram as the channel (explored 2026-12-16)

Same session as sections 1 to 9, after the owner asked to look at Telegram. **Checked** below means the sentence is on Telegram's own pages (`core.telegram.org/bots/api`, `/bots/faq`, `/bots/webhooks`, `/bots/features`, fetched 2026-12-16 by a helper that quoted them; the Bot API changes, so re-read before building). **From memory** means not stated on those pages and to be checked on a real bot. Nothing was run: no bot was created.

**What Telegram changes compared with SMS (the points of section 5):**

| Point | SMS | Telegram |
| --- | --- | --- |
| Who the sender is | A number the network says sent it; spoofable on some routes, recycled, swappable | A Telegram user id on an update that reaches the gateway **through the bot's own token-authenticated channel** (polling) or a webhook carrying a secret header. A third party cannot forge an update for another user. The remaining risk is takeover of the person's Telegram account itself (from memory: it is tied to a phone number, so a SIM swap threatens it unless the person set a Telegram two-step password) |
| Registration, cost | Carrier registration in some countries; paid per segment | None; no per-message cost. Limits are only rate limits (checked): about **one message a second per chat**, **20 a minute in a group**, **about 30 a second across all chats**; beyond that, HTTP 429 |
| Public address | Needed for the provider's webhook | **Not needed**: `getUpdates` long polling goes outward (checked). Production, which has an address, can use a webhook instead |
| Length | 160 / 70 characters a segment | **4096 characters** per message (checked) |
| Approvals | A typed code; no buttons | **Inline buttons**; `callback_data` is at most **64 bytes** (checked), enough for a request id plus a nonce. The bot must answer every button press with `answerCallbackQuery` or the app shows a progress bar (checked) |
| Linking | A code sent by SMS, a cost and a pumping risk | A **deep link** `https://t.me/<bot>?start=<payload>`, payload up to **64 characters of `A-Z a-z 0-9 _ -`**, which the bot receives as `/start <payload>` (checked). No outbound message is needed to link, so no pumping |
| What the service stores | A phone number | A Telegram user id: not a phone number. The bot does not see the number unless the person shares it with a button (checked), and the design never asks |
| Confidentiality | Carrier-visible, unencrypted | **Not end-to-end encrypted**: bot chats are Telegram cloud chats; the pages say only that Telegram is "cloud-based". That secret chats are unavailable to bots is **from memory**. Treat it as the same class as SMS for content: counts by default, no evidence, no secrets |
| Reach | Every phone | Only people with the app, and in some countries the app is blocked or restricted (not checked) |

**Design consequences:**

1. **One bot for the whole service, owned by the operator.** Its token is a secret in the gateway's environment (`TELEGRAM_BOT_TOKEN`), never in a sandbox, never in logs, audit or error text, as for the mail key. This is the opposite of ARTEX's own bridge, which keeps a token per sandbox. The Telegram API address is fixed in code (`https://api.telegram.org`), not a setting, so a configuration mistake cannot send the token to another host.
2. **A stolen token is a full takeover of the channel.** Whoever holds it can read the bot's updates or point the bot at their own webhook (the two ways of receiving updates are mutually exclusive, checked), and so receive every person's messages and reply as the service. Mitigations: the token lives only in the gateway; at start and every hour the gateway asks Telegram for the bot's identity and webhook (`getMe`, `getWebhookInfo`, **from memory**) and **audits and stops the channel if the webhook is not the one it set**; rotation is documented with BotFather (the page names the `/token` command to generate a new token; **checked**). Replies are plain text with no links the agent made up being turned into buttons.
3. **Private chats only.** Updates whose chat type is not private are ignored, and the bot leaves groups it is added to. In a group everyone who is there sees the replies (ARTEX's documentation makes the same point), the group rate limit is tighter, and privacy mode means the bot does not even see most messages by default (checked). Nothing in this design needs groups.
4. **Linking from the signed-in app.** Settings shows a button that creates a single-use token (random, stored hashed, valid 10 minutes, so it is not guessable and not reusable), and opens `https://t.me/<bot>?start=<token>`. The first `/start <token>` from a private chat binds that Telegram user id to the account. A second account cannot take an id that is already linked (generic refusal, audited). `/stop` or "Unlink" in the app removes it. A user who blocks the bot generates a `my_chat_member` update (checked for private chats), and a send to a blocked user fails (the exact error code is **not stated on the pages read**; from memory it is 403): the link is marked blocked and nothing is retried.
5. **Polling or webhook.** The adapter supports both behind the same interface. Development and the Lima VM use polling (no tunnel). Production can use a webhook: only ports 443, 80, 88 and 8443, IPv4 only, no redirects, TLS 1.2 or newer, requests from Telegram's published subnets (checked), and `setWebhook`'s `secret_token` (1 to 256 characters, `A-Z a-z 0-9 _ -`) returned in the `X-Telegram-Bot-Api-Secret-Token` header, **compared in constant time** with a value the gateway generated; a request without it gets 403. A non-2xx answer is retried "a reasonable number of attempts" with no stated count (checked), so the handler is idempotent on `update_id`. **With polling, only one poller may run**: the production deploy replaces the gateway container, and two gateways polling at once are an error (from memory, a conflict error), so production prefers the webhook, where an overlap is harmless.
6. **Ordering and age.** `update_id` increases sequentially and the pages say it can be used to "restore the correct update sequence, should they get out of order", but they do not promise order (checked). The worker orders by `update_id` per link and drops ids it has seen. Unconfirmed updates are kept for up to 24 hours (checked), so after an outage a backlog arrives at once: **messages older than a few minutes are not run**; the person gets "I was offline; send that again" (ARTEX does the same with two minutes). The confirmation offset is committed before a batch is acted on, so a crash loses a batch rather than running it twice, matching the "at most once" rule for effects.
7. **Approvals and confirmations by button.** The message says exactly what is asked and for which sandbox; the buttons carry `<request>:<nonce>`; only the nonce's hash is stored; a press is valid once, from the same chat and message, before the expiry, and the nonce is spent in the same statement that records the decision (a press racing the browser's own answer cannot act twice). The message is then edited to show the outcome and the buttons are removed (editing messages that have an inline keyboard is supported, checked). Section 4's rules do not relax: **ARTEX approvals can be refused but not allowed**, and a new ARTEX task is confirmed with a button before it is created. The sender is harder to fake than a phone number, but a Telegram account takeover remains possible, so the opt-in and the caps stay.
8. **Plain text out.** Replies use no `parse_mode`, so text the agent wrote cannot create formatting, links that read differently from their target, or mentions; link previews are switched off (the exact parameter is **from memory**). The cap is 4096 characters (checked); longer answers are cut with "open the app for the rest".
9. **Limits.** Telegram's rate limits are far above ours; the service keeps its own per-link caps (messages an hour and a day, one turn at a time) because they also bound model spend. The outbound segment budget of the SMS design is replaced by a per-account daily message count. A 429 is respected (back off for the time Telegram says; **from memory**: a `retry_after` field) and never retried in a loop.
10. **Better UX comes free.** `LIST` and `USE` can be a keyboard of the account's sandboxes with kind and state, the target is shown in every reply, and a command menu is possible (from memory: `setMyCommands`). "Task finished" notices (slice S3) cost nothing per message.

**Test and development without Telegram:** a small fake of the Bot API server (a local HTTP server answering `getUpdates`, `sendMessage`, `editMessageText`, `answerCallbackQuery` and `getMe`, like the fake model of the delivery spike) covers the adapter's unit and live tests. A real bot is then a one-time check from a laptop or the Lima VM over polling: the gateway container reaches the internet already (it calls the mail provider), so no network change is needed. **Not tried:** a real bot, BotFather, the deep-link flow on a phone, a webhook through Caddy, and Telegram's behaviour when a user blocks the bot.

**How it compares for the owner's goal.** Telegram is cheaper, safer and quicker to prove; SMS reaches people who will not install an app and is what "an outside phone" means in the plainest sense. They share every part of the design except the adapter and the confirmation style (button or code). Recommendation: **build the adapter interface with the fake channel, ship Telegram as the first real channel (S2), then SMS (S3)**, because the hard parts (targets, kinds, approvals, limits, audit) are proven on the cheaper channel first and carry over. That is a second reversal of D1 and it is the owner's decision: the cost of choosing SMS first is carrier registration and a per-segment bill before the flow is proven; the cost of choosing Telegram first is that people without the app cannot use the feature until SMS follows.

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
| `channel_links` | `id`, `user_id`, `channel`, `address`, `verified_at`, `revoked_at`, `opted_out_at`, `sandbox_id`, `approvals` (0/1), `last_inbound_at`, `created_at` | `UNIQUE(channel, address) WHERE revoked_at IS NULL`. **Revised 2026-12-16:** `sandbox_id` is the pinned target; the conversation (a harness session id, or an ARTEX task) is kept per `(link, sandbox)` in a small second table, not on the link. |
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

*Revised 2026-12-16: the slices below are the first plan; the table in revision section 7 changes S1, adds S1b (ARTEX driver) and moves SMS up.*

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
| D1 | First real channel? | ~~Telegram by polling, then SMS.~~ *Revised 2026-12-16: SMS, see the revision.* |
| D2 | May a channel allow approvals at all? | Off by default, per-link opt-in, with an admin switch to disable it everywhere. |
| D3 | One pinned session per link, or a new one each time? | Pinned, with `NEW` to start over. *(Revised: per link and sandbox, see the revision.)* |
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
