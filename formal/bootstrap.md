# Bootstrap formal records

## Formal claim

HubHandover keeps at most one designated Vault Hub. Handover requires the new hub to hold verified state. WorkerFencing rejects a stale fencing token. LocalOnlyBarrier keeps LocalOnly data off cloud workers and the mirror. Bounds are two devices, tokens 1 to 3, and four visibility values.

## Category composition

`scanCore` maps a workspace root to boundary findings. `commitWithFencingToken` maps a presented token to a Result. `canMirrorReceive` maps visibility to a Boolean. Effects are empty. The laws are single-hub designation, stale-token rejection and the LocalOnly barrier.

## Implementation correspondence

`packages/core/src/index.ts` holds the pure invariants. `tooling/boundaries.ts` scans `packages/core/src`. `formal/*.tla` models the same three promises at bootstrap bounds.

## Verification

- Modules: `formal/HubHandover.tla`, `formal/WorkerFencing.tla`, `formal/LocalOnlyBarrier.tla`
- Configs: matching `.cfg` files
- Command: `bun run formal:check`
- Controls: `[control:boundaries-reject-runtime]`, `[control:fencing-stale-reject]`, `[control:local-only-barrier]`, `[control:single-hub]`
