# Formal baseline records

## Formal claim

HubHandover keeps at most one designated Vault Hub. Handover requires the new hub to hold verified state. WorkerFencing models delayed in-flight messages carrying worker, epoch and token across lease expiry and reconstructed handover epochs. LocalOnlyBarrier models policy generations, in-flight cloud dispatches and weak-fairness draining of downgrade tombstones and cancellations.

Model bounds:

- Two devices for HubHandover
- Two concurrent workers across epochs 1 to 2 and tokens 0 to 2 with an inFlight message set
- Two stage policies across generations 1 to 3 for audio and text
- Four visibility values with weak-fairness draining properties

## Category composition

`scanCore` and `scanWorkspaceBoundaries` check workspace boundaries. `commitWithFencingToken` and `commitJobResult` map a presented fencing token and epoch to a Result. `recordingVisibility`, `canMirrorReceive` and `evaluateCloudWorkerEligibility` map policies to eligibility decisions. Effects are empty. The laws are single-hub designation, stale-token rejection and the orthogonal LocalOnly barrier.

## Implementation correspondence

`packages/core/src/index.ts`, `packages/core/src/policy/index.ts` and `packages/core/src/queue/engine.ts` hold the pure invariants. `tooling/boundaries.ts` scans workspace sources and manifests. `formal/*.tla` models the same promises with single-guard negative controls.

## Verification

- Modules: `formal/HubHandover.tla`, `formal/WorkerFencing.tla`, `formal/LocalOnlyBarrier.tla`
- Configs: matching `.cfg` files
- Negative controls: `formal/models.json` and `formal/negative-controls.json`
- Command: `bun run formal:check`
- Controls: `[control:boundaries-reject-runtime]`, `[control:fencing-stale-reject]`, `[control:local-only-barrier]`, `[control:policy-separation]`, `[control:single-hub]`
