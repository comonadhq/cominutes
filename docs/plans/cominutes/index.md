---
plan: cominutes
tier: programme
status: draft
home: repo
tracker: github
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: none
reviewed: 2027-01-01
---

# CoMinutes keeps recordings, transcripts and voiceprints on the vault owner's own devices

Programme plan for the public repository `comonadhq/cominutes`, written on 1 January 2027.
It covers the Bun, TypeScript, Effect and Turborepo monorepo with Electron and Expo clients.
Sources are ADR-0002 to ADR-0005, the architecture specification and the bootstrap checklist.
The repository is public and licensed under AGPL-3.0, the same licence as `comonadhq/nech`.

## Goal

Goal. The vault owner records locally on desktop, mobile or Plaud hardware. The owner chooses where inference runs and which AI clients can read content.
Decision. Should the build follow the seven blocks B01 to B07 in dependency order, starting with the monorepo scaffold?
Done when. 0 of the 36 CoMinutes invariants from ADR-0002 to ADR-0005 have a passing test, and no client records or syncs a recording yet.

## Scope

- In. Monorepo and astack scaffold with AGPL-3.0, CI and TLA+ baseline in `formal/`.
- In. `packages/core` storage, causal sync log, visibility tiers, export and restore.
- In. `packages/hub` activatable Vault Hub, route ladder, resumable blob transfer and handover.
- In. Electron desktop app with the macOS dual-track capture helper and Plaud import through `plaud-wasm`.
- In. `packages/worker` pull queue with fencing tokens, device pinning and the `LocalOnly` barrier.
- In. Expo mobile app with background recording, Plaud BLE sync and on-device transcription.
- In. Local-only voiceprints, people directory, scoped local MCP, Mode 1 remote MCP and the opt-in Mode 2 mirror.
- Out. The `plaud-link` protocol library itself, which lives in `vahaah/plaud-link` under the MIT licence.
- Out. Recordings, transcripts, voiceprints, credentials, device serial numbers or personal details in the repository or issues.
- Out. `ProtocolV20` device support, Wi-Fi Fast Transfer and the optional web admin interface served by the hub.
- Out. Hosted deployment, domain registration and paid services, which need owner approval.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Build CoMinutes as a local-first system where privacy and data ownership are the core proposition | Cloud-first storage | one-way | user R1 | plan |
| D2 | tech | Bun, TypeScript, Effect and Turborepo monorepo with Electron desktop and Expo mobile apps | Rust data plane with native SwiftUI clients | one-way | user R2 | plan |
| D3 | tech | Consume `plaud-link` only through one pinned `plaud-wasm` npm version | UniFFI Swift bindings inside CoMinutes | one-way | user R2 | plan |
| D4 | rule | One designated Vault Hub per vault, embedded in Electron or standalone as `cominutes-hubd`, with handover and LAN peer fallback | Several hubs accepting writes at once | one-way | user R1 | plan |
| D5 | rule | `LocalOnly` is the default visibility and the default inference policy | Cloud processing or mirroring by default | one-way | user R1 | plan |
| D6 | rule | Mode 1 live tunnelled MCP plus opt-in Mode 2 mirror, encrypted by default | Mode 1 only | one-way | user R1 | plan |
| D7 | rule | MCP is read-only by default, with opt-in safe writes and no delete, secret, voiceprint or privacy downgrade tools | Full read and write MCP | one-way | user R1 | plan |
| D8 | rule | Voiceprints stay local to the owner's devices, with suggest-then-confirm labelling | Sync voiceprints to the cloud mirror | one-way | user R1 | plan |
| D9 | rule | The repository is public and licensed under AGPL-3.0 | MIT, which `vahaah/plaud-link` uses | two-way | user R3 | plan |
| D10 | rule | GitHub Issues is the tracker, and merge authority stays with the repository owner | Linear | two-way | default | plan |

## Milestones

### M1 Desktop records dual tracks and restores a full export into a standalone hub

State. now
Demo. The desktop app records synchronised `local_mic` and `system_audio` tracks, imports a Plaud recording, and a full export restores into `cominutes-hubd` with identical data.
Proof. `bun run check && bun test packages/core packages/hub`
Depends on. None.
Blocks.
- B01 The monorepo, astack scaffold, AGPL-3.0 licence and TLA+ baseline exist. Lane. a. Brief. B01.md. Ticket. #1.
- B02 Local-first storage and the causal sync log live in packages/core. Lane. a. Depends on. B01. Brief. B02.md. Ticket. #3.
- B03 The activatable Vault Hub routes, transfers and hands over safely. Lane. a. Depends on. B02. Brief. B03.md. Ticket. #4.
- B04 The Electron desktop app records dual tracks and imports Plaud recordings. Lane. b. Depends on. B03. Brief. B04.md. Ticket. #5.

### M2 Pull workers and the Expo mobile app process and sync recordings

State. next
Demo. A phone records in the background, syncs with the hub, and a `LocalOnly` job runs only on local workers while stale leases are rejected.
Proof. `bun test packages/worker`
Depends on. M1.
Blocks.
- B05 Pull-based workers lease jobs with fencing tokens and honour LocalOnly. Lane. a. Depends on. B03. Brief. B05.md. Ticket. #6.
- B06 The Expo mobile app records, syncs Plaud over BLE and transcribes on device. Lane. b. Depends on. B03. Brief. B06.md. Ticket. #7.

### M3 Voiceprints, people directory and scoped local and remote MCP work

State. later
Demo. The vault owner confirms a suggested speaker, and an AI client reads only permitted recordings through scoped MCP.
Proof. `bun test packages/mcp && bun run parity:doors`
Depends on. M2.
Blocks.
- B07 Local-only voiceprints, the people directory and scoped local and remote MCP ship. Lane. a. Depends on. B05, B06. Brief. B07.md. Ticket. #8.

## Not yet specified

- Web dashboard, website and docs in `apps/web`, after the control plane contract exists.
- Self-hosted Docker Compose packaging of the control plane and mirror.
- Signed and notarised desktop and mobile releases.

## Unresolved questions

1. What does `HubMcpOnly` allow on the local hub and in Mode 1? Recommended. Serve it to local and Mode 1 MCP under token scopes. Never mirror it, because only the two `CloudMirror` values permit mirroring (principle foundational thinking). Rejected. Treat it as identical to `LocalOnly`, which leaves the tier without meaning. Decide by. B02 exit.
2. Can the Expo runtime load `plaud-wasm` on iOS and Android? Recommended. Run the smoke test early in B06 and report the result before changing the binding (principle attack the premise). Rejected. Wrap `plaud-core` in a native module before testing. Settles. D3. Decide by. B06 exit.
3. Should GitHub Issues stay the tracker for this programme? Recommended. Yes, because the bootstrap checklist names GitHub Issues (principle foundational thinking). Rejected. Linear, which adds a second tracker. Settles. D10. Decide by. B01 exit.
4. Should decision D1 stay as recorded in the accepted ADRs? Recommended. Yes, keep D1 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D1, which changes settled architecture. Settles. D1.
5. Should decision D2 stay as recorded in the accepted ADRs? Recommended. Yes, keep D2 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D2, which changes settled architecture. Settles. D2.
6. Should decision D3 stay as recorded in the accepted ADRs? Recommended. Yes, keep D3 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D3, which changes settled architecture. Settles. D3.
7. Should decision D4 stay as recorded in the accepted ADRs? Recommended. Yes, keep D4 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D4, which changes settled architecture. Settles. D4.
8. Should decision D5 stay as recorded in the accepted ADRs? Recommended. Yes, keep D5 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D5, which changes settled architecture. Settles. D5.
9. Should decision D6 stay as recorded in the accepted ADRs? Recommended. Yes, keep D6 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D6, which changes settled architecture. Settles. D6.
10. Should decision D7 stay as recorded in the accepted ADRs? Recommended. Yes, keep D7 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D7, which changes settled architecture. Settles. D7.
11. Should decision D8 stay as recorded in the accepted ADRs? Recommended. Yes, keep D8 unchanged, because the owner accepted it on 1 January 2027 (principle foundational thinking). Rejected. Reopen D8, which changes settled architecture. Settles. D8.
