# CoMinutes

CoMinutes keeps recordings, transcripts and voiceprints on the vault owner's own devices.

## Workspace

Scaffold terms for the monorepo bootstrap.

## Language

**Vault owner**:
The person who owns a vault and decides where inference runs and which clients can read content.
_Avoid_: Customer, account

**Vault Hub**:
The single designated device that stores the vault replica, serves local API and MCP, and schedules worker jobs.
_Avoid_: Environment
_Code_: HubState

**BlobId**:
The SHA-256 digest of verified audio bytes.
_Avoid_: File id, hash key

**HLC**:
A hybrid logical clock stamp used to order causal sync operations.
_Avoid_: Timestamp, wall clock

**OpId**:
The pair of a device identity and a per-device sequence number for one sync operation.
_Avoid_: Event id

**McpVisibility**:
The per-recording visibility tier that decides who may read derived content.
_Avoid_: Privacy flag, ACL
_Code_: McpVisibility

**InferencePolicy**:
The per-recording policy that decides whether audio or derived text may run on cloud workers.
_Avoid_: Model setting, AI mode
_Code_: InferencePolicy

**LocalOnly**:
The default **McpVisibility** and **InferencePolicy**. LocalOnly data stays on the owner's devices and self-hosted hub.
_Avoid_: Private

**HubMcpOnly**:
A **McpVisibility** served on the local hub and over **Mode 1** under token scopes. It never enters the **Mode 2** mirror.
_Avoid_: Hub only

**CloudMirrorEncrypted**:
A **McpVisibility** that permits an opt-in client-side encrypted **Mode 2** copy for owner devices and a local-decrypting MCP proxy.
_Avoid_: Encrypted cloud

**CloudMirrorPlaintext**:
A **McpVisibility** that permits an explicit plaintext **Mode 2** copy so remote AI clients can read derived text while the hub sleeps.
_Avoid_: World-readable

**CapabilityContract**:
The single zero-Effect schema and scope definition shared across every **Door**.
_Avoid_: Shared DTO, API glue
_Code_: CapabilityContract

**Door**:
One of the five user or agent surfaces over the **CapabilityContract**: desktop app, mobile app, HTTP API, MCP server and local CLI.
_Avoid_: Frontend surface, endpoint group

**DesignTokens**:
The single theme, typography, spacing and status palette shared by the desktop web UI and the native mobile UI.
_Avoid_: Style constants

**AgentBridge**:
The runtime UI inspection and action interface exposed by `@cominutes/ui` through `@ui-sdk/react` for deterministic tests and confirmed agent flows.
_Avoid_: DOM scraper

**Minutes**:
The structured summary, decisions, action items and audio-offset citations derived from a recording and optional owner scratchpad.
_Avoid_: Recap, AI summary

**ProviderRegistry**:
The unified registry of local and opt-in cloud speech and language providers tagged with locality and retention metadata.
_Avoid_: Model list, LLM router

**ExternalMcp**:
A user-connected third-party MCP server (stdio or remote OAuth 2.1) called by the internal assistant under approval and taint guards.
_Avoid_: Plugin, integration webhook

**Mode 1**:
Live tunnelled MCP to a running **Vault Hub**. The control plane stores no vault content.
_Avoid_: Direct MCP

**Mode 2**:
An opt-in Cloud MCP read-replica. The mirror is never authoritative.
_Avoid_: Cloud sync

**Voiceprint**:
A speaker embedding that stays on the owner's devices and self-hosted hub.
_Avoid_: Biometric, embedding upload

**Fencing token**:
A monotonically increasing lease token. A stale token never commits a worker result.
_Avoid_: Lock
_Code_: commitWithFencingToken

**Scaffold**:
The Bun, TypeScript, Effect and Turborepo workspace created by the bootstrap block.
_Avoid_: Template
