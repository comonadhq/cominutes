# Architecture

CoMinutes is a local-first vault. The vault owner records on desktop, mobile or Plaud hardware. The owner chooses where inference runs and which AI clients can read content.

## Planes

- Data plane: clients and one designated Vault Hub own audio, transcripts, summaries, people, search indices and voiceprints.
- Control plane: hosted or self-hosted login, OAuth and route discovery. It holds no vault content.
- Optional mirror: Mode 2 read-replica of explicitly visible derived text.

## Policy axes

Two separate policies govern every recording, and both default to `LocalOnly`.

- `InferencePolicy`: decides whether raw audio or derived text may run on cloud workers.
- `McpVisibility`: decides whether derived text stays on owner devices, serves on the hub and Mode 1, mirrors encrypted, or mirrors in plaintext.

## Inference and bidirectional MCP

`ProviderRegistry` unifies zero-Python local engines and opt-in cloud providers (OpenAI, Anthropic, xAI, Google, OpenRouter and Vercel AI Gateway). Every provider declares its locality so `LocalOnly` recordings stay local.

CoMinutes supports MCP in both directions.

- Inbound MCP server (`/mcp`): implements OAuth 2.1 PKCE with RFC 9728, RFC 8414, RFC 7591 or CIMD and RFC 8707. OpenAI, Anthropic and local AI clients connect without custom glue.
- Outbound `ExternalMcp` gateway: lets the internal meeting assistant use mail, calendar and task MCP servers under approval cards and `LocalOnly` taint guards.

## Five Doors over one contract

`packages/contracts` defines the zero-Effect `CapabilityContract`. Five doors expose it with parity where permitted.

- Desktop app (`apps/desktop`): runs zero-Effect `packages/ui` (`@ui-sdk/core`, `@ui-sdk/react` and Tailwind CSS v4) with an `AgentBridge`.
- Mobile app (`apps/mobile`): uses native Expo views that share `DesignTokens`.
- Local and remote MCP (`/mcp`): stays read-only by default.
- Local and remote HTTP API (`/v1`): mirrors the same typed schemas.
- Local CLI (`cominutes` and `cominutes-hubd`): serves scripts and destructive owner actions.

## Packages

`packages/core` holds domain types, storage, search and causal sync invariants with no runtime adapters. `packages/contracts` and `packages/ui` stay free of Effect. Runtime adapters live in `packages/runtime` and the apps. Later blocks fill the hub, workers, MCP and clients.

## Invariants

See ADR-0001 to ADR-0008. The bootstrap checks the core boundary, default LocalOnly visibility, stale fencing-token rejection and single-hub designation.
