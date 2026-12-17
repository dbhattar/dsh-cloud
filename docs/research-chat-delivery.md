# Research: handing a message to a user's agent without a browser (chat channels, delivery spike)

Date: 2026-11-28. Branch `phase6/chat-delivery-spike`. This answers the main open question in [ideas-chat-channels.md](ideas-chat-channels.md). Nothing here is a feature; it is what was tried, with the files to repeat it.

**Scope note (2026-12-16):** this research covers the harness (`dsh`) kind, with one sandbox per person. It says nothing about the ARTEX kind or about choosing among several sandboxes; for those, see [design-chat-channels.md](design-chat-channels.md#revision-2026-12-16-sms-several-sandboxes-two-kinds).

**Environment:** Lima VM `dsh-linux` (Ubuntu, aarch64), Docker with gVisor (`runsc`), image `dsh-sandbox` built from harness `0.2.3-alpha.2` (commit `a7f7640`). **No real model was used**: a fake OpenAI-compatible server ([`spikes/chat-delivery/fake-llm.mjs`](../spikes/chat-delivery/fake-llm.mjs)) answers every request with `FAKE-REPLY: <last user text>`, and with a shell tool call when the text starts with `RUN: `. The sandbox was started with the production flags (read-only root, all capabilities dropped, 1 GiB, 256 pids, `/tmp` tmpfs, names through `--add-host`). Throwaway volumes and containers are all named `spk-*`; nothing touched the compose project or the owner's data.

## Answer in one paragraph

**Yes: a second client of the web process's own API can send a message into the very session the browser has open, read the reply and answer approvals, with no browser involved, and an open tab shows the turn live.** It works because the web process stays the only owner of the session; the channel is just another client of it (section "Option 2" below, run on 2026-11-28). The harness's ACP profile also works, but only for sessions of its own: it cannot join the browser's session and the browser's sidebar does not list its sessions. So build the channel on the web API (option 2), not on ACP or headless.

## What was tried, and what happened

| # | Try | Result | How checked |
| --- | --- | --- | --- |
| 1 | **Headless one-shot** (`dsh --profile headless --patch … --json "text"`), then again with `--session-id` | Works: the answer comes back as one JSON line, and resuming keeps the history (the model saw 6 messages on the second call). **But** it refuses a session the web UI made: `session … runs under agent preset "standard", which the one-shot runner does not compose` (the harness README says adoption is preset-scoped). | run |
| 2 | **ACP** (`dsh --profile acp`, JSON-RPC over stdio): `initialize`, `session/list`, `session/new`, `session/set_config_option` (model), `session/prompt` | Works. The answer streams as `agent_message_chunk` updates and ends with `stopReason: end_turn`. A new ACP session starts on the DeepSeek route and fails with "no API key" unless the model option is set to the route the sandbox uses (`["openrouter","openrouter/free"]` here); the script does that. | run |
| 3 | ACP `session/resume` of an ACP session from an earlier process | Works, with history (6 messages seen) and the model choice kept. Cold start of a whole container plus boot plus one prompt: about 2.5 s on this VM (including `docker run`; inside an already running sandbox it is less). | run, timed once |
| 4 | ACP `session/list` | Lists every session on disk, including headless and web ones. | run |
| 5 | ACP `session/resume` of the session the **web process** has open | **Refused**: `session … is already owned by an active write handle`. The web process held a lock file descriptor on exactly that session (seen in `/proc/1/fd`); it did not hold the others. It still held it after the browser tab was closed. | run |
| 6 | Does the browser show sessions made by headless or ACP? | **No**: the sidebar listed only the session created in the browser, even after a fresh page load. Why (a different preset, a separate index, or the workspace not being registered) was not determined. | looked at it in Chromium with Playwright |
| 7 | Run the shell tool over ACP | Works inside the gVisor sandbox with the production policy patch (`/tmp/dsh-cloud-patch.yml`, the one the entrypoint writes): the command ran and the file appeared in `/workspace`; a write outside the workspace was refused by the sandbox (read-only file system). **In a plain `runc` container the same call failed** with `sandbox mode "workspace-write" is requested but no sandbox backend is usable`, so confinement needs the production runtime. | run both ways |
| 8 | Memory: a second `dsh` process | The ACP process peaked at about 268 MB resident, next to the web process at about 297 MB. About 565 MB of the 1 GiB limit, before any tool or model work. Sampled a few times, not profiled. | `ps` inside the sandbox |
| 9 | Names inside a gVisor container | `spk-llm` did not resolve (`EAI_AGAIN`) until the container got `--add-host`; the IP worked. This is the reason the runner uses `ExtraHosts` (`runner/src/spec.js`), so it is **not** an explanation for the 5 to 10 s proxy-reachability window recorded in [security-review.md](security-review.md); it was only a spike-setup mistake. | run |

## What this means for the design

1. **Delivery mechanism:** ACP over stdio, started inside the user's sandbox (for example a `docker exec` from the runner, or a small long-lived helper), one process per active channel conversation, closed when idle. Headless is not enough: it cannot continue the browser's sessions and starts a process per message.
2. **Two writers cannot share a session.** A channel message and the browser cannot both drive the same session while the web process owns it. Options, not yet tried: (a) channel sessions stay separate and are shown to the user in the channel only; (b) make the web UI list ACP sessions (needs the harness, which this project avoids editing; first find out why it does not); (c) stop or close the web session before delivering (disruptive). The cheapest first version is (a).
3. **A stopped sandbox must be started first**; that stays gateway work (`ensure` and the runner, then a ready check), as the idea document already says. The container is stopped after 30 idle minutes, so each channel message after that pays the boot time.
4. **Memory:** an always-on ACP helper next to the web process costs about 270 MB of the 1 GiB. Starting it per message and closing it afterwards keeps the steady cost at zero but adds the start time; decide with real numbers.
5. **Identity, quotas and audit** are unchanged: the ACP process uses the same `LLM_PROXY_TOKEN` and policy patch as the web process, so llm-proxy metering applies to channel messages as it does to the browser (checked only by reading the setup; the fake model has no llm-proxy in front of it).

## Not verified (do before building)

- **Browser and channel both answering** the same approval (who wins, whether the browser's card disappears), and whether the browser's approval card shows for a channel-started turn.
- **The busy rule** with a channel-started turn (the idle timer is covered by the gateway-side run below); **reconnect** mid-turn (`observeEvent` gives only events after it is ready; missed events need the history read, untried); **cancel** (`session/cancel`); very long turns.
- **A real model** and **llm-proxy in the path** (metering, quotas).
- Via ACP only: `session/request_permission` was never sent in the ACP spike (the in-workspace command ran without asking and the outside write was blocked first); not needed if the channel uses the web API, where approvals were shown to work.
- Images in prompts (ACP reported `image: false`); the web API's `prompt` accepts image parts, untried.

## Follow-up: can the ACP server live inside the web profile? (read in `../deepseek-harness`, 2026-11-28; nothing run)

**Not worth it.** Patches can insert plugin rows (the entrypoint already inserts the brand plugin), and `@deepseek-ai/dsh-acp` is one, but:
- Its transport is the process's own stdin and stdout (`ndJsonStream(process.stdout, process.stdin)`); the only other transport is a `stream` option documented as a runtime-only test override. `acp-app-startup` also ties the process lifetime to stdin ending, and the web profile has no such input.
- Even in one process it would not share the session: the session store keeps an in-process claim per session id (`this.writers.has(id)` throws `SessionAlreadyOwnedError`) and ACP builds its own agent handle for a session. So resuming the browser's open session would still be refused, and the open tab would still not show the turn.

**What the web side already has instead** (read in source, then run, see below): `@deepseek-ai/dsh-api-session-controller` serves `create`, `prompt`, `cancel`, history and live event streams to a client over the API gateway, and `@deepseek-ai/dsh-api-remote-access` gates each call by the caller's principal.

## Option 2, run: a second client of the web process (2026-11-28)

Client: [`spikes/chat-delivery/mux-client.mjs`](../spikes/chat-delivery/mux-client.mjs), plain Node 24 with no dependencies, run on the host against the spike sandbox's published port. Protocol, as read in the harness (`host/authentication-token`, `api/gateway/src/stream-protocol.ts`) and confirmed by running it:

1. `GET /connect?token=<launch token>&interactions=none|answer` returns 302 and a signed API cookie. This makes a new API peer; it does not disturb the browser's peer. The token is the one in the sandbox's launch URL (our gateway already reads it from the container log).
2. Unary calls: `POST /api/<namespace>/<method>` with `{type:"client-request", rpcId, method, payload:{args}}`. Arguments are keyed by the parameter name, so the session endpoints take `{args:{request:{…}}}`. Used: `session/create` (`{cwd}`), `session/prompt` (`{requestId, sessionId, mode:"queue", content:[{type:"text",text}]}`).
3. Streams over the WebSocket `/api/remote.mux`: send `{type:"open", streamId, endpoint, payload:{args}}`, receive `item`, `error`, `end`. Used: `session/observeEvent` (every durable session event: `turn/start`, `user/message`, `assistant/message`, `tool/call`, `turn/end`, …) and `$events` (see approvals).
4. Approvals: with `interactions=answer` the client opens `$events`, gets `{type:"ready", clientId}` and then `waterfall` items; the harness's `approval/request` carries the tool, the reason and a localized display text. The client answers with `POST /api/$events/result` `{clientId, eventId, outcome:{kind:"result", value:"allowed-once"|"rejected"}}`.

| Check | Result |
| --- | --- |
| Create a session, send a prompt, read the reply and `turn/end` | Works (about 1.3 s with the fake model). |
| Prompt the session the **browser created** and has open | Works. It appears in the browser's conversation as the next turn, with its reply. |
| **Open tab updates live** | Yes: a tab showing the session contained the probe text after the client's turn, with no reload (`spikes/chat-delivery/live-check.mjs`). |
| **No browser at all** | Works: the client ran with no tab open. The turn runs in the web process, not in the tab. |
| Two clients at once (the tab and this client) | Works; each `/connect` is its own peer. One mux socket per peer (a second on the same cookie gets 409, per the harness README). |
| **Approval over the channel** | Works: with an escalating shell call the stream shows `approval/asked`; the turn waits; the client answers `allowed-once`; then `approval/decided`, `tool/call` runs under the wider permission, the file appears, `turn/end`. Not answering leaves the turn waiting (it was still waiting after 40 s). |
| Pending approvals on reconnect | A newly attached answerer is shown approvals that were still pending from earlier turns (two stale ones arrived the moment it connected), so a reconnecting channel can recover them. |

**Implications:** a channel adapter is a gateway-side client of this API: connect, `session/create` or reuse a session id, `observeEvent`, `prompt`, forward `assistant/message` text, and for approvals turn `approval/request` into a short question with a code and expiry and answer on the user's reply. The browser and the channel can both answer; who wins when both are attached was **not** tested.

**Observation, possibly the known proxy window:** after `docker restart spk-llm`, the sandbox's model calls retried for about 10 to 30 s (`llm/retry` events at +11 s and +22 s, success at +30 s) before the next reply. That is the same shape as the 5 to 10 s sandbox to llm-proxy window in [security-review.md](security-review.md) (cause still unknown), here reproduced with a fake server under gVisor and `--add-host`, so it is not specific to llm-proxy. Not investigated further.

## Gateway side, run on a live stack (2026-11-28)

Code (spike, off by default): [`gateway/src/wsclient.js`](../gateway/src/wsclient.js) (a dependency-free WebSocket client over `http.request`; Node's built-in `WebSocket` cannot set the `Host` header the sandbox checks against its trusted host), [`gateway/src/channel.js`](../gateway/src/channel.js) (`ChannelClient.send(userId, text, {sessionId, approve, timeoutMs})`), and `POST /gw/api/channel-spike`, enabled only by `CHANNEL_SPIKE=1` (config `channelSpike`, compose passes the variable through). The route stands for "an inbound message from this account, after the sender was matched"; it uses the caller's own session and allows one message at a time per account (429 otherwise). Tests: [`tests/gateway/channel.test.mjs`](../tests/gateway/channel.test.mjs) (6, no Docker: a fake sandbox that speaks `/connect`, the unary API and the mux) and [`tests/phase5/channel-spike.test.mjs`](../tests/phase5/channel-spike.test.mjs) (5, live: gVisor, the real harness, llm-proxy in the path, the fake model as its upstream).

What the gateway does for a message: `ensure(userId)` (wakes a stopped sandbox through the existing runner path), reads the launch token from the container log through the runner, `GET /connect?token=…&interactions=answer` with the public `Host`, opens the mux, opens `$events` (so approvals reach it) and `session/observeEvent`, sends `session/prompt`, and returns the text of the `assistant/message` events up to `turn/end`. While it runs it calls the manager's `wsOpen` and `wsClose`, so the idle timer counts it as an open connection. It writes one `channel.message` audit row (user, duration, number of approvals) and never the text or the reply.

| Check (Lima VM, gVisor, harness 0.2.3-alpha.2, fake model) | Result |
| --- | --- |
| A text to a **stopped** sandbox | Woke it, answered, and returned the reply in about 6.5 s end to end (one run, warm images). |
| A second text with the returned `sessionId` | Continues the same session. |
| **A turn longer than the idle limit** (22 s with `IDLE_SECONDS=10`, busy rule off) | The reply arrives, and the sandbox is stopped by the idle timer after the channel finished. **Mutation:** with `wsOpen` and `wsClose` removed the sandbox was stopped mid-turn after about 10 s (`ended: connection-closed`), so the test detects the feature's absence. |
| **Approvals** | `allowed-once` ran the escalated command (file present); the default `rejected` did not run it; both audited as counts only. |
| Audit | One `channel.message` row per message; none of the texts, the command or the reply appear anywhere in the audit trail. |
| Second message while one runs | 429. |

**A bug the live run found and the first unit tests hid:** the real session event is `{type, seq, time, data}` with the payload under `data` (`data.message`, `data.reason`); the first client and its fake sandbox both assumed the payload sat on the event itself, so the unit tests passed while the live reply came back empty with `ended: unknown`. The unit fake now uses the real envelope, and a mutation that reads the old shape fails two tests.

**Operational findings:**
- The sandbox image carries the compose project label, so any container started from it with `docker run` (the spike containers) counted as part of the stack: `restore.sh --yes` refused to run until they were removed. `scripts/spike-chat.sh up` now overrides the label (`dsh-spike`), with a test.
- The live suite's first stack build took about 20 minutes once (cold image layers on the VM); later runs were a few minutes.

**Design notes and gaps:**
- The launch token is read from the last 300 lines of the container log. That works while the log still holds the boot line; for a long-running sandbox the gateway should keep the token it already reads in `#start` (it has it in memory) instead of re-reading logs. Not changed in this spike.
- The new session is created with `cwd: /workspace`; production should use the workspace the browser would (the entrypoint's default workspace folder).
- Not tested: the browser and the channel both answering the same approval, reconnect and missed events, `session/cancel`, a real model, how replies are split for a channel, and the first message after a sandbox start when the 5 to 10 s proxy window applies (one wake in this suite succeeded without a retry; the phase 3 window was not reproduced here).
- The route is a spike. A real channel needs identity (the sender matched to an account), per-account and global rate limits, a cost ceiling and opt-out handling, as listed in [ideas-chat-channels.md](ideas-chat-channels.md).

## Files and how to repeat it

- `scripts/spike-chat.sh up | prompt [--session ID] TEXT | mux [options] TEXT | status | down [--wipe]` creates and drives the setup above (see its `--help`). Tested without Docker by [`tests/scripts/spike-chat.test.mjs`](../tests/scripts/spike-chat.test.mjs). Run it with `DOCKER_CONTEXT=lima-dsh-linux`.
- `spikes/chat-delivery/`: `fake-llm.mjs` (the fake model), `acp-client.mjs` (the ACP client that runs inside the sandbox), `headless-patch.yml` (model overlay for the one-shot runs), `mux-client.mjs` (option 2: a second client of the web API; `scripts/spike-chat.sh mux`), `live-check.mjs` (opens the browser's session in a tab and checks that a channel prompt shows up live), `web-send.mjs` (drives the sandbox's web UI with Playwright: `send "text" out.png`, `view out.png`; set `PLAYWRIGHT_MODULES` to a node_modules folder that has playwright; the default is a path on the author's machine), `look.mjs`, `look2.mjs` (earlier, narrower versions of the same). Kept on purpose as a reference.
- The project skill [`.claude/skills/chat-delivery-spike/SKILL.md`](../.claude/skills/chat-delivery-spike/SKILL.md) tells an agent when and how to use them.
