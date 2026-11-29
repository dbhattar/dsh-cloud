---
name: chat-delivery-spike
description: Use when trying a program outside the browser (ACP, headless, a chat-channel adapter) against a dsh-cloud sandbox without a real model or user data. Starts a throwaway production-shaped sandbox plus a fake model in the Lima VM, sends prompts over ACP, and drives the sandbox web UI with Playwright.
---

# Chat-delivery spike harness

Background and results: `docs/research-chat-delivery.md`. Read it first; it lists what is verified and what is not.

## Rules

- Work on a topic branch, never `main`. Use the Lima VM only: `export DOCKER_CONTEXT=lima-dsh-linux` (gVisor needed; plain `runc` cannot run the shell tool).
- Everything this creates is named `spk-*` (containers `spk-web`, `spk-llm`, network `spk-net`, volumes `spk-data`, `spk-ws`). Never touch the compose project or user volumes. `down --wipe` is the only thing that deletes data, and only `spk-*`.
- The fake model returns canned text. Never put a real key, token or user content into the spike.

## Steps

1. `scripts/spike-chat.sh up` builds nothing; it needs the `dsh-sandbox:latest` image (or `SPIKE_IMAGE`). It recreates the two containers and keeps the volumes.
2. `scripts/spike-chat.sh prompt "hello"` starts a new ACP session in the sandbox and prints the updates. `--session ID` resumes one. `"RUN: <command>"` makes the fake model call the shell tool.
3. `scripts/spike-chat.sh mux "text"` is the recommended path: it sends through the web process's own API (a second client of the browser's session, needs node 22+ on the host). `--session ID` targets an existing session, `--interactions answer --answer allowed-once|rejected` answers approvals, and `"ASK: <command>"` makes the fake model ask for approval. `spikes/chat-delivery/live-check.mjs SESSION_ID` checks that an open tab updates live.
4. `scripts/spike-chat.sh status` lists containers and sessions on disk.
5. Browser side: `node spikes/chat-delivery/web-send.mjs send "text" out.png` or `view out.png` (set `PLAYWRIGHT_MODULES` to a `node_modules` folder holding playwright). Write screenshots outside the repo.
6. `scripts/spike-chat.sh down` when done (`--wipe` also removes the volumes).

## Known behaviours to expect

- Over `mux` the browser's open session can be prompted and the tab updates live; over `prompt` (ACP) it cannot: a session the browser has open cannot be resumed over ACP (`already owned by an active write handle`); headless refuses web-made sessions (preset `standard`).
- Names do not resolve inside gVisor without `--add-host`; the script handles it.
- To try a different client, copy `spikes/chat-delivery/acp-client.mjs`; it is mounted read-only at `/spike` in the sandbox.

## When you change the spike

Keep `tests/scripts/spike-chat.test.mjs` passing and update the "Not verified" list in the research doc with what you now verified.

## Gateway-side spike (live stack)

`tests/phase5/channel-spike.test.mjs` exercises `POST /gw/api/channel-spike` (CHANNEL_SPIKE=1) on the real compose stack with `spikes/chat-delivery/fake-llm.mjs` as the model upstream. **It deletes data**: back up first (`scripts/backup.sh --encrypt-to …`), run with `DOCKER_CONTEXT=lima-dsh-linux SANDBOX_RUNTIME=runsc DSH_TESTS_ALLOW_DESTRUCTIVE=1`, then restore (`scripts/restore.sh --yes … --identity KEY`, after removing every container with the compose label, including any `spk-*` from this skill's older runs) and `scripts/restart.sh --runtime runsc`. Ask the owner before each wipe.
