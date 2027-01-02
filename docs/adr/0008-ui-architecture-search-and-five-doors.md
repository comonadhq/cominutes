# 0008. UI architecture, Five Doors contract, multi-provider inference, and bidirectional MCP

Status: Accepted
Date: 2027-01-02
Ticket: #5
Supersedes: none
Amends: 0001, 0004, 0005, 0006

## Context

The initial blocks omitted desktop and mobile UI architecture, local search, multi-provider inference, OAuth 2.1 MCP interoperability and the internal assistant. `packages/ui` also imported Effect, conflicting with ADR-0006 D3.

## Decisions

### D1. Build zero-Effect packages/ui on @ui-sdk and share DesignTokens

`packages/ui` wraps `@ui-sdk/core`, `@ui-sdk/react`, `AgentBridge` (`createAgent`) and Tailwind CSS v4 behind one internal seam for desktop and web clients. `packages/contracts` and `packages/ui` declare zero Effect dependencies, enforced by `tooling/boundaries.ts`. `apps/mobile` consumes shared `DesignTokens` with native Expo primitives instead of DOM libraries.

### D2. Expose one CapabilityContract across Five Doors

`packages/contracts` holds one zero-Effect `CapabilityContract` served across desktop, mobile, HTTP `/v1`, MCP `/mcp` and the local CLI (`cominutes` and `cominutes-hubd`). `bun run parity:doors` verifies contract parity while keeping destructive, secret and voiceprint operations on owner-only doors.

### D3. Support local and third-party ProviderRegistry, FTS5 search, and canonical audio

`ProviderRegistry` unifies zero-Python local engines (`whisper.cpp` or WhisperKit, `sherpa-onnx`, Ollama or MLX) for transcription and structured `Minutes`. It also supports opt-in OpenAI, Anthropic, xAI, Google, OpenRouter, Vercel AI Gateway and custom OpenAI-compatible endpoints. Local storage indexes transcripts with SQLite FTS5 and optional local vectors. Capture stores 48 kHz Ogg Opus with pre-computed waveform peaks, preferring Core Audio Process Taps on macOS 14.2+ alongside ScreenCaptureKit.

### D4. Include ProtocolV20 and de-risk mobile plaud-core early

`ProtocolV20` is in scope because `vahaah/plaud-link` already verifies it on Plaud Note hardware. An early spike validates `plaud-wasm` on Hermes against a thin native Expo module over `plaud-core` before B06 starts. Empty premature shells fold into `packages/core` until hosted apps require them.

### D5. Implement OAuth 2.1 MCP interoperability and an internal assistant with ExternalMcp gateway

Inbound MCP (`/mcp`) implements OAuth 2.1 PKCE, RFC 9728, RFC 8414, RFC 7591 or CIMD, and RFC 8707 Resource Indicators. OpenAI, Anthropic and local AI clients connect without custom glue. The internal meeting assistant uses a centralized `ExternalMcp` gateway (stdio and remote OAuth 2.1) for mail, calendar and task servers. Secrets stay in OS keychains, external writes require approval cards, and every call logs to `api_audit_log`.

## Domain and effects

Terms. Vault owner, CapabilityContract, Door, DesignTokens, AgentBridge, Minutes, ProviderRegistry, ExternalMcp, Voiceprint, LocalOnly.

None. This decision sets UI, provider registry, search, bidirectional MCP and Plaud architecture implemented across B02, B04, B05, B07, B08, B09 and B10.

## Consequences

M1 ships a daily-driver Mac recorder and `Minutes` workspace fast. Later milestones plug sync, OAuth 2.1 MCP and the `ExternalMcp` assistant into the same contract and `ProviderRegistry`. Later hosted endpoints use the owner-registered `cominutes.com` domain once production deployment is approved.

## Alternatives considered

Build only local inference or omit third-party MCP tool orchestration. Rejected because owners want local privacy by default with optional frontier providers and direct calendar and mail workflows.
