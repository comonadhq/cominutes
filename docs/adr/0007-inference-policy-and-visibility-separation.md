# 0007. Orthogonal inference policy, visibility tiers, and formal safety bounds

Status: Accepted
Date: 2027-01-02
Ticket: #2
Supersedes: none
Amends: 0002, 0003

## Context

The bootstrap core checked cloud worker eligibility from `McpVisibility` alone. That coupling let `CloudMirrorEncrypted` expose raw audio to cloud workers, and left `HubMcpOnly` unresolved in Issue #2.

## Decisions

### D1. Separate InferencePolicy from McpVisibility

`InferencePolicy` and `McpVisibility` are two independent per-recording policies, and both default to `LocalOnly`. `InferencePolicy` splits `audio` and `text` stages so raw audio stays local while derived text can use opt-in cloud models. `McpVisibility` never grants cloud worker access to raw audio.

### D2. Serve HubMcpOnly on the local hub and Mode 1 only

`HubMcpOnly` recordings are served to local hub HTTP, local MCP and Mode 1 live tunnelled MCP under scoped tokens. They never enter the Mode 2 mirror.

### D3. Define CloudMirrorEncrypted and CloudMirrorPlaintext honestly

`CloudMirrorEncrypted` stores client-side ciphertext in Mode 2 for owner devices and a local-decrypting MCP proxy when the hub sleeps. `CloudMirrorPlaintext` is the explicit opt-in that lets remote cloud AI clients read derived text while the hub sleeps.

### D4. Require concurrent-failure TLA+ models in B03 and B05

B03 and B05 replace bootstrap TLA+ stubs with concurrent failure models. These models check worker races, lease expiry across hub handover epochs, network partitions and asynchronous downgrade tombstones.

### D5. Authenticate peers with revocable Ed25519 keys and guard ExternalMcp writes

Every paired device authenticates with an Ed25519 `DeviceId` keypair and can be revoked across the vault immediately. Every `ExternalMcp` write action requires an explicit approval card in the UI. Context from `LocalOnly` meetings triggers a taint warning before external dispatch.

## Domain and effects

Terms. Vault owner, Vault Hub, McpVisibility, InferencePolicy, LocalOnly, HubMcpOnly, CloudMirrorEncrypted, CloudMirrorPlaintext, Mode 1, Mode 2, Fencing token, ExternalMcp.

None. This decision amends the policy, peer authentication, taint guard and formal-model contracts implemented in B02, B03, B05 and B10.

## Consequences

Raw audio cannot leak to cloud workers when a user enables a derived-text mirror. Revoked devices and unapproved external tool calls cannot read or exfiltrate vault data.

## Alternatives considered

Keep a single visibility enum for inference, MCP reading and external tools. Rejected because raw audio, derived-text sharing and outbound actions have distinct threat models.
