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

**LocalOnly**:
The default **McpVisibility** and inference policy. LocalOnly data stays on the owner's devices and self-hosted hub.
_Avoid_: Private

**HubMcpOnly**:
A **McpVisibility** that may be served on the local hub. Mirror behaviour is decided in a later block.
_Avoid_: Hub only

**CloudMirrorEncrypted**:
A **McpVisibility** that permits an opt-in encrypted Mode 2 mirror copy.
_Avoid_: Encrypted cloud

**CloudMirrorPlaintext**:
A **McpVisibility** that permits an explicit plaintext Mode 2 mirror copy.
_Avoid_: World-readable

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
