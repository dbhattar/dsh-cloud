# Sandbox kinds: questions to settle before part 4

Written 2026-12-12. Status: **open questions, nothing built.** This is the reference for planning part 4 of [plan-multi-sandbox.md](plan-multi-sandbox.md): offering more than one *kind* of sandbox (the DeepSeek Harness one that exists today, an ARTEX one, an OpenClaw one) from the same account.

How to use it: each question gives the options, what each one costs, and a recommendation. Write your answer on the **Answer** line. Where an answer is "I don't know yet", the section "What to find out first" says how to learn it. Nothing here is about ARTEX or OpenClaw as they really behave: that is exactly what questions 1 to 5 ask, and the spike (section 3) is how it gets measured. Everything below the questions is a plan *conditional on the answers*.

## 0. What is already decided and built

So the questions do not re-open it (details in [plan-multi-sandbox.md](plan-multi-sandbox.md)):

- A user has several sandboxes, one active at a time, held server-side; the web UI switches, creates, renames and deletes them (merged, parts 1 to 3).
- Each sandbox has its own container, volumes, network and LLM-proxy token; a running cap per person stops the least recently used other sandbox on a switch.
- `sandboxes.kind` exists (default `dsh`). The create API refuses any other kind until part 4.
- A kind is **fixed, operator-controlled code and config**, never a user-supplied image. Every kind's spec is built by the runner, so the runner stays the only holder of the Docker socket.
- Additive-schema rule: deploy rollback runs old code on a newer database, so new columns must be additive and optional.

## 1. Questions about the products

These decide how much work a kind is. Until they are answered the kinds cannot be sized.

### Q1. How does the user reach each one?

| Option | Meaning | Consequence |
| --- | --- | --- |
| A. Web UI served by the sandbox | Same as the harness: the gateway proxies it into the page's frame | Needs the frame, path-prefix, cookie and websocket checks in section 3 |
| B. Headless service, used through chat channels | No UI; people talk to it from a messaging app | No frame; needs the chat-channel work in [design-chat-channels.md](design-chat-channels.md); the sandbox page would show status and settings only |
| C. Both | UI plus channels | Both sets of work |

Recommendation: find out per product, do not assume. **ARTEX answer:** A  **OpenClaw answer:** don't know yet

### Q2. Who builds the image?

| Option | Consequence |
| --- | --- |
| A. You build it from your own checkout | Pin it like the harness (`sandbox/harness.lock`-style lock, digest pin, `scripts/pin-images.sh`); full control of patches |
| B. A third party publishes it | Pin by digest only; no patching of its behaviour, only config and wrapper; you inherit its update pace and its security fixes |

Recommendation: either way, pin by digest and publish through the existing pipeline ([deploy-images.md](deploy-images.md), [build-pinning.md](build-pinning.md)). **ARTEX:** A  **OpenClaw:** don't know yet

### Q3. How does it call a model?

| Option | Consequence |
| --- | --- |
| A. OpenAI-compatible endpoint | Point it at our llm-proxy with its per-sandbox token; metering and limits work unchanged |
| B. Another API shape | The llm-proxy needs an adapter for that shape, or that kind has no metering (not acceptable for a hosted service) |
| C. Brings its own key | The user's key would sit inside the sandbox; it breaks the rule that our keys never enter one, and is a different billing and risk model |

Recommendation: A, or B with an adapter. Refuse C for now. **ARTEX:** A  **OpenClaw:** dont' know yet

### Q4. What state does it keep, and where?

| Option | Consequence |
| --- | --- |
| A. Files under one directory | Fits today's two volumes (data and workspace); backups and delete work as they do |
| B. A database or a second store inside the sandbox | Needs a decision on its volume, backup and delete; "Delete forever" must really remove it |
| C. State outside the sandbox (a vendor's cloud, a shared service) | Delete cannot promise "gone"; the UI wording and the privacy text must say so |

Recommendation: confirm A for each; treat B and C as design work. **ARTEX:** ______  **OpenClaw:** ______

### Q5. What does it need to reach on the network?

| Option | Consequence |
| --- | --- |
| A. Model access only | The existing egress filter and LLM proxy are enough |
| B. A fixed list of sites | A per-kind egress allowlist in the egress proxy, with its own test |
| C. Arbitrary outbound, plus inbound webhooks from messaging services | A different security posture: needs its own network design and review, and inbound traffic must come through the gateway, never directly to a sandbox |

Recommendation: write down the real list during the spike. OpenClaw is most likely B or C; that decides whether it is offered to everyone (Q7). **ARTEX:** ______  **OpenClaw:** ______

## 2. Questions about how the service offers them

### Q6. How does a user pick a kind?

| Option | Consequence |
| --- | --- |
| A. A picker in the Create dialog (cards with a one-line description) | Matches the existing UI; the kind badge appears in the list |
| B. One "new sandbox" per kind, as separate entry points | More buttons, same back end |
| C. Operator assigns kinds to people; users cannot choose | Simplest and safest; weakest self-service |

Recommendation: A, with the available kinds coming from the server so the UI never offers one that is off. Kind is **immutable** after creation (the volumes differ). **Answer:** I want to a more flexible user facing UI that includes the dashboard with current sandboxes, other stats, possibly billings, sandbox management, etc. Sandbox management will have the create with kind selection.

### Q7. Who may use which kind?

| Option | Consequence |
| --- | --- |
| A. Everyone sees every enabled kind | Simplest |
| B. A kind is enabled globally by the operator, and also gated per account (a flag on the user or invite) | Lets OpenClaw start with a few people; needs one extra column (additive) and an admin control |
| C. Per-plan or paid | Out of scope until there is billing for the workspace |

Recommendation: B, defaulting every kind except `dsh` to off per account. **Answer:** B

### Q8. Limits per kind

| Option | Consequence |
| --- | --- |
| A. One set of limits for all kinds | Simplest; a heavy kind can starve the rest |
| B. Per-kind memory, CPU and storage, and a per-kind share of the running cap | Right for kinds with different cost; more settings to document |

Recommendation: B for memory, CPU and storage; keep one running cap per person across kinds (the current rule), and say so in the UI. **Answer:** B

### Q9. Which kinds count toward the 25-sandbox guard (`MAX_SANDBOXES_PER_USER`)?

Options: all kinds together (recommended, one number to explain), or a limit per kind. **Answer:** this option is good.

### Q10. What does the user see while a kind starts, and when it fails?

The harness has a launching page with stages and designed failure states ([states.js](../gateway/src/states.js)). Options: reuse the same states with kind-specific wording (recommended), or give each kind its own page. **Answer:** ______

## 3. What to find out first (the spike)

For each product, in the Lima VM as in [research-chat-delivery.md](research-chat-delivery.md), with a throwaway sandbox and no real user data. Record the result in `docs/research-<kind>.md` with "verified", "read in source" and "assumed" kept apart.

| Check | Why it matters |
| --- | --- |
| Does it work behind the gateway's proxy with a path prefix and websockets? | Decides whether Q1 option A is cheap or a project |
| Does it set its own cookies, check `Origin` or `Host`, or send `X-Frame-Options` / a frame-ancestors policy? | The page frames it; any of these can break it |
| Which hosts and ports does it connect to, listed from a real run? | Fills in Q5 with facts |
| Which model API calls does it make, and do they work against the llm-proxy? | Q3 |
| Where does it write, and does a "delete" remove all of it? | Q4 and the delete confirmation wording |
| What does it need as user, capabilities and writable paths? Can it run as non-root with no extra capabilities, under gVisor? | The sandbox spec; the existing isolation properties must not be weakened |
| Idle and peak memory and CPU, and start time | Q8, and the "launching" stages |
| How is it updated, and how does it report health? | The health check and the pin procedure |

## 4. Proposed order of work (conditional on the answers)

1. **Registry refactor, no behaviour change.** Move the harness into a kinds registry (image, port, health path, env, volumes, limits, egress policy, frame behaviour). The runner builds the spec from it; every existing test is the proof. Needs none of the answers above, so it can start now.
2. **Spike ARTEX, then OpenClaw** (section 3). ARTEX first if it is closer to the harness.
3. **Add each kind** with its own image pin, per-kind tests (isolation, egress, no Docker socket, limits, delete removes its volumes), and a doc.
4. **UI last:** the kind picker, kind badge and per-kind wording, once a second kind works end to end.
5. **Gating (Q7)** before any kind with a wide egress policy is offered to anyone beyond the owner.

## 5. Risks to keep in view

- A third-party web app inside the frame is the likeliest surprise (section 3, first rows).
- A wide egress policy is a bigger change to the threat model than any UI work; the security properties are tests ([plan-phase-4.md](plan-phase-4.md), `tests/phase4/`) and must hold per kind.
- Storing users' third-party credentials (likely for OpenClaw) adds a duty to protect them and to delete them on request; decide it deliberately, not as a side effect.
- The busy signal from the llm-proxy is per user, not per sandbox ([plan-multi-sandbox.md](plan-multi-sandbox.md), known gaps), so a kind that works without calling the model looks idle and can be stopped as idle. Decide how each kind reports "busy" before it is offered.

## Answers log

Fill in as decided; this section is what the next plan is written from.

| Question | Decision | Date |
| --- | --- | --- |
| Q1 reach (ARTEX) | A: web UI served by the sandbox. To be confirmed in the spike | 2026-12-12 |
| Q1 reach (OpenClaw) | Not known yet; the spike answers it | open |
| Q2 image (ARTEX) | A: you build it from your own checkout, so pin it like the harness | 2026-12-12 |
| Q2 image (OpenClaw) | Not known yet | open |
| Q3 model API (ARTEX) | A: OpenAI-compatible, through the llm-proxy | 2026-12-12 |
| Q3 model API (OpenClaw) | Not known yet | open |
| Q4 state, Q5 network (both) | Not answered. The spike fills these in with measured facts | open |
| Q5 built (ARTEX) | A first, operator-level egress policy: ARTEX sandboxes use their own strict proxy (no scan target until the operator names one), the open proxy is kept off their networks. Per-person targets with ownership checks stay phase 6. See [research-artex.md](research-artex.md) | 2026-12-14 |
| Q6 picker | Not a picker alone: a richer user-facing UI, a **dashboard** with the current sandboxes, other stats and possibly billing, and a **sandbox management** area whose Create has the kind selection. Kind is still immutable once created. See "What Q6 changes" below | 2026-12-12 |
| Q7 access | B: enabled globally by the operator and gated per account; every kind except `dsh` is off per account by default | 2026-12-12 |
| Q7 built | Per-account grant by `scripts/kinds.sh`, the Create picker and the kind label in the list; see [plan-multi-sandbox.md](plan-multi-sandbox.md). Revoking keeps existing sandboxes. No admin-panel control yet | 2026-12-13 |
| Q8 limits | B: per-kind memory, CPU and storage; one running cap per person across kinds | 2026-12-12 |
| Q9 count | All kinds count together toward `MAX_SANDBOXES_PER_USER` | 2026-12-12 |
| Q10 start and failure states | Not answered; the recommendation (reuse the states with kind-specific wording) stands until you say otherwise | open |

## What Q6 changes

The answer widens part 4 from "add a kind picker" to a **user-facing dashboard**, which is its own piece of work and should be planned as a separate part so the kinds work is not held up by it:

- **Sandbox management** is what exists now (switch, create, rename, delete in the account bar's panel) moved into a fuller page, with the kind choice in Create. This depends on Q7: only kinds enabled for that account appear.
- **Dashboard** needs a list of the user's sandboxes with state and storage (the API already returns these) and "other stats". Which stats is not decided; the data that exists today is per-person token usage (`/gw/api/usage`), per-sandbox storage and state.
- **Billing** does not exist for the workspace. Nothing in the gateway meters money, and the metering that exists is tokens. "Possibly billings" therefore needs its own decision (what is charged, by whom, through what), and is not assumed here.

The first slice of the dashboard is built: an all-sandboxes page with a card grid and click-to-open ([plan-multi-sandbox.md](plan-multi-sandbox.md#the-all-sandboxes-page-first-piece-of-the-q6-dashboard)). Management (create with the kind choice, rename, delete) has since moved into it; the account-bar panel now only switches and links to the page.

Questions this raises for a later round: which stats go on the dashboard, whether billing is in or out of the first version, and whether the dashboard replaces the account-bar panel or sits beside it.
