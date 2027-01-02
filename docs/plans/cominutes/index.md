---
plan: cominutes
tier: programme
status: active
home: repo
tracker: github
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: none
reviewed: 2027-01-02
---

# CoMinutes keeps recordings, transcripts and voiceprints on the vault owner's own devices

Programme plan for `comonadhq/cominutes`, reviewed on 2 January 2027.
It delivers Mac meetings and structured `Minutes` first, then multi-device sync, bidirectional MCP with an internal assistant, and mobile.
Sources are ADR-0001 to ADR-0008, the architecture specification and GitHub issues #1 to #19.
The repository is public and licensed under AGPL-3.0.

## Goal

Goal. The vault owner records and transcribes meetings on Mac with structured `Minutes`, syncs across devices, and connects AI providers and third-party MCP tools safely.
Decision. Should M1 focus tightly on shipping the Mac Plaud-Desktop recording, transcription and `Minutes` workflow ASAP before hub sync, MCPs and mobile?
Done when. 4 of 44 CoMinutes invariants have passing bootstrap tests, and no client yet records, transcribes or generates `Minutes` for a real meeting.

## Scope

- In. Local-first storage, SQLite FTS5 search, orthogonal `InferencePolicy` and `McpVisibility`, causal CRDT sync log, device identity and full export.
- In. Zero-Effect `packages/contracts` `CapabilityContract`, zero-Effect `packages/ui` on `@ui-sdk` with `AgentBridge`, shared `DesignTokens` and the local CLI door.
- In. Mac Electron desktop app with dual-track 48 kHz Ogg Opus capture, ProtocolV20 Plaud import and Linear, Vercel and Midday inspired UI.
- In. Multi-provider `ProviderRegistry` supporting zero-Python local engines and opt-in OpenAI, Anthropic, xAI, Google, OpenRouter and Vercel AI Gateway for transcription and `Minutes`.
- In. Activatable Vault Hub, reliable multi-device sync, Ed25519 device pairing and revocation, route ladder, resumable transfer, handover and concurrent TLA+ models.
- In. Internal meeting assistant with centralized `ExternalMcp` gateway (mail, calendar, tasks, approval cards and `LocalOnly` taint guard).
- In. Local-only voiceprints, people directory, OAuth 2.1 MCP server (OpenAI, Anthropic and local clients), Mode 1 tunnel, Mode 2 mirror and Five Doors parity.
- In. Early mobile `plaud-core` spike and native-feel Expo mobile app with background recording, Plaud BLE sync and offline transcription.
- Out. The `plaud-link` protocol library itself, which lives in `vahaah/plaud-link` under the MIT licence.
- Out. Recordings, transcripts, voiceprints, credentials, device serial numbers or personal details in the repository or issues.
- Out. Wi-Fi Fast Transfer and the optional web admin interface served by the hub.
- Out. Hosted deployment, domain registration and paid services, which need owner approval.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Build CoMinutes as a local-first system where privacy and data ownership come first | Cloud-first storage | one-way | user R1 | ADR 0002 D1 |
| D2 | tech | Bun, TypeScript, Effect and Turborepo monorepo with Electron desktop and Expo mobile apps | Native SwiftUI desktop and mobile apps | one-way | user R2 | ADR 0004 D1 |
| D3 | tech | Consume `plaud-link` through one pinned version without copying code into CoMinutes | Forking Plaud protocol into CoMinutes | one-way | user R2 | ADR 0001 D1 |
| D4 | rule | One designated Vault Hub per vault, embedded in Electron or standalone as `cominutes-hubd` | Several hubs accepting writes at once | one-way | user R1 | ADR 0002 D2 |
| D5 | rule | `LocalOnly` is the default `McpVisibility` and default `InferencePolicy` | Cloud processing or mirroring by default | one-way | user R1 | ADR 0007 D1 |
| D6 | rule | Mode 1 live tunnelled MCP plus opt-in Mode 2 mirror, encrypted by default | Mode 1 only | one-way | user R1 | ADR 0002 D3 |
| D7 | rule | MCP stays read-only by default, with opt-in safe writes and no destructive or voiceprint tools | Full read and write MCP | one-way | user R1 | ADR 0005 D2 |
| D8 | rule | Voiceprints stay local to owner devices, with inline suggest-then-confirm labelling | Sync voiceprints to the cloud mirror | one-way | user R1 | ADR 0004 D2 |
| D9 | rule | The repository is public and licensed under AGPL-3.0 | MIT, which `vahaah/plaud-link` uses | two-way | user R3 | ADR 0001 D1 |
| D10 | rule | GitHub Issues is the tracker, and merge authority stays with the repository owner | Linear | two-way | user R4 | plan |
| D11 | rule | Separate `InferencePolicy` from `McpVisibility`, serve `HubMcpOnly` on hub and Mode 1 only, and require peer revocation and `ExternalMcp` approval | Couple cloud workers to mirror visibility | one-way | user R4 | ADR 0007 D1 |
| D12 | tech | Wrap `@ui-sdk` and Tailwind v4 in zero-Effect `packages/ui`, share `DesignTokens` with Expo, and serve Five Doors from `packages/contracts` | Raw `@ui-sdk` in apps or DOM UI on mobile | one-way | user R4 | ADR 0008 D1 |
| D13 | goal | Ship Mac dual-track meetings, `Minutes`, FTS5 search and local or third-party `ProviderRegistry` in M1 ASAP before hub sync, MCPs and mobile | Delay Mac recording for hub handover or extra features | two-way | user R4 | ADR 0008 D3 |
| D14 | tech | Include `ProtocolV20`, run an early mobile `plaud-core` spike, add OAuth 2.1 MCP for OpenAI and Anthropic, and add internal `ExternalMcp` assistant | Defer Hermes check or omit third-party MCP tools | one-way | user R4 | ADR 0008 D5 |

## Milestones

### M1 Mac records meetings like Plaud Desktop, transcribes, and generates structured Minutes ASAP

State. now
Demo. The Mac app records dual tracks or imports ProtocolV20 Plaud audio, transcribes with local or third-party providers, generates cited `Minutes` and searches under 30 ms.
Proof. `bun run check && bun test packages/core packages/ui packages/worker apps/desktop`
Depends on. None.
Blocks.
- B01 The monorepo, astack scaffold, AGPL-3.0 licence and TLA+ baseline exist. Lane. a. Brief. done. Ticket. #1.
- B02 Local-first storage, orthogonal policies, FTS5 search, causal sync log and device identity live in packages/core. Lane. a. Depends on. B01. Brief. B02.md. Ticket. #3.
- B08 Zero-Effect packages/ui on @ui-sdk, DesignTokens, AgentBridge and the local CLI door exist. Lane. b. Depends on. B02. Brief. B08.md. Ticket. #17.
- B05 Multi-provider ProviderRegistry runs local and third-party inference, generates Minutes and enforces fencing. Lane. a. Depends on. B02. Brief. B05.md. Ticket. #6.
- B04 The Mac Electron app records dual tracks, imports ProtocolV20 Plaud files and delivers the Meetings and Minutes UI. Lane. b. Depends on. B02, B08. Brief. B04.md. Ticket. #5.

### M2 One designated Vault Hub delivers reliable multi-device sync and safe handover

State. next
Demo. The owner activates the embedded hub or `cominutes-hubd`, pairs and revokes devices, syncs blobs resumably across routes and hands over safely.
Proof. `bun test packages/hub && bun run formal:check`
Depends on. M1.
Blocks.
- B03 The activatable Vault Hub pairs devices, routes, transfers resumably and hands over with concurrent TLA+ proofs. Lane. a. Depends on. B02, B05. Brief. B03.md. Ticket. #4.

### M3 Internal Assistant with ExternalMcp, OAuth 2.1 MCP for OpenAI and Anthropic, and Voiceprints work

State. later
Demo. The internal assistant drafts mail and calendar actions via `ExternalMcp` approval cards, OpenAI and Anthropic connect via OAuth 2.1 MCP, and voiceprints confirm inline.
Proof. `bun test packages/mcp && bun run parity:doors`
Depends on. M2.
Blocks.
- B10 Internal meeting assistant connects Vault MCP and third-party mail, calendar and task MCPs with approval cards and taint guards. Lane. b. Depends on. B04, B05, B08. Brief. B10.md. Ticket. #19.
- B07 Local-only voiceprints, OAuth 2.1 MCP server for OpenAI and Anthropic, Mode 1 tunnel, Mode 2 mirror and Five Doors parity ship. Lane. a. Depends on. B03, B08. Brief. B07.md. Ticket. #8.

### M4 Native-feel Expo mobile app records offline, syncs Plaud over BLE, and transcribes on device

State. later
Demo. The phone records background audio with shared DesignTokens, pulls ProtocolV20 Plaud files over BLE, transcribes offline and syncs with the hub.
Proof. `bun test apps/mobile`
Depends on. M2.
Blocks.
- B09 Early mobile plaud-core spike compares Hermes WASM against a native Expo module before B06 starts. Lane. b. Depends on. B01. Brief. B09.md. Ticket. #18.
- B06 The native-feel Expo mobile app records, syncs Plaud over BLE and transcribes offline. Lane. b. Depends on. B03, B08, B09. Brief. B06.md. Ticket. #7.

## Not yet specified

- Web dashboard, website and docs in `apps/web`, after the hosted control plane contract exists.
- Self-hosted Docker Compose packaging of the control plane and mirror.
- Signed and notarised desktop and mobile releases.

## Unresolved questions

1. Can the Expo Hermes runtime load `plaud-wasm` on iOS and Android, or should mobile wrap `plaud-core` in a native Expo module? Recommended. Run the B09 spike early and adopt whichever binding passes hardware BLE tests (principle attack the premise). Rejected. Assume Hermes supports WebAssembly without testing. Settles. D14. Decide by. B09 exit.
2. Should macOS capture default to Core Audio Process Taps on macOS 14.2+ with ScreenCaptureKit fallback? Recommended. Yes, because Process Taps need only System Audio Recording permission rather than full Screen Recording (principle foundational thinking). Rejected. Use ScreenCaptureKit only, which triggers a heavier OS permission prompt. Decide by. B04 exit.
3. Should local SQLite metadata add SQLCipher passphrase encryption in B02 or in M2 alongside device pairing? Recommended. Rely on OS disk encryption in M1 and add optional SQLCipher encryption in B03 with device key management (principle sequence verifiable units). Rejected. Delay M1 for cross-platform native SQLCipher packaging. Decide by. B03 exit.
