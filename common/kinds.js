/**
 * The kinds of sandbox a user can have (docs/plan-multi-sandbox.md, part 4; docs/plan-sandbox-kinds-questions.md).
 *
 * This file is the part of a kind that the gateway and the runner agree on: its id, what to call it, and how the gateway reaches it.
 * What the runner builds for it (image, environment, volumes, limits) is in runner/src/kinds.js. A kind is operator-controlled code and
 * configuration, never something a user supplies, so every kind's container spec is still built by the runner alone.
 *
 * `connect` names how the gateway signs itself in to the sandbox's web UI (gateway/src/sandbox.js, `#connectors`).
 * `port` is the port that UI listens on; the harness kind leaves it out and uses the gateway's `sandboxPort` setting.
 */
export const DEFAULT_KIND = 'dsh';

export const KINDS = Object.freeze({
  dsh: Object.freeze({
    id: 'dsh',
    label: 'Agent workspace',
    description: 'A private workspace where an AI agent runs commands and works with your files.',
    connect: 'harness-token',
  }),
  artex: Object.freeze({
    id: 'artex',
    label: 'ARTEX',
    description: 'Autonomous security testing: a planner and real tools, for systems you own or are authorised in writing to test.',
    connect: 'artex-token',
    port: 8787,
  }),
});

/** What a kind id may look like (it is stored, sent to the runner and used in a label). */
export const KIND_ID = /^[a-z][a-z0-9-]{0,23}$/;

/** True when `kind` is a registered kind. `kinds` is a parameter so tests can add one without changing the real registry. */
export const isKind = (kind, kinds = KINDS) => typeof kind === 'string' && KIND_ID.test(kind) && Object.hasOwn(kinds, kind);
