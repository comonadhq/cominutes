# Bootstrap formal records

## Formal claim

HubHandover keeps at most one designated Vault Hub. Handover requires the new hub to hold verified state. WorkerFencing rejects a stale fencing token. LocalOnlyBarrier keeps LocalOnly audio and text off cloud workers and keeps LocalOnly and HubMcpOnly off the mirror. Bounds are two devices, tokens 1 to 3, two stage policies per inference axis and four visibility values.

## Category composition

`scanCore` and `scanWorkspaceBoundaries` check workspace boundaries. `commitWithFencingToken` maps a presented token to a Result. `recordingVisibility` and `canMirrorReceive` compose from `RecordingPolicy` to `MirrorDecision`. Effects are empty. The laws are single-hub designation, stale-token rejection and the orthogonal LocalOnly barrier.

## Implementation correspondence

`packages/core/src/policy/index.ts` and `packages/core/src/index.ts` hold the pure invariants. `tooling/boundaries.ts` scans workspace sources and manifests. `formal/*.tla` models the same three promises at current bounds.

## Verification

- Modules: `formal/HubHandover.tla`, `formal/WorkerFencing.tla`, `formal/LocalOnlyBarrier.tla`
- Configs: matching `.cfg` files
- Command: `bun run formal:check`
- Controls: `[control:boundaries-reject-runtime]`, `[control:fencing-stale-reject]`, `[control:local-only-barrier]`, `[control:policy-separation]`, `[control:single-hub]`
