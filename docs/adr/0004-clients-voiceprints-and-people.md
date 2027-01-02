# 0004. Electron and Expo clients, voiceprints, and people directory

Status: Accepted
Date: 2027-01-01
Ticket: #1
Supersedes: none
Amends: none
Amended by: 0008

## Context

Desktop clients use Electron. Mobile clients use Expo Dev Builds. Both share TypeScript and Effect packages. Voiceprints stay local.

## Decisions

### D1. Share domain packages across Electron and Expo

`apps/desktop` and `apps/mobile` reuse `@cominutes/core` and later hub, worker and MCP packages. Native code stays at OS edges.

### D2. Keep voiceprints on owner devices

Voiceprints sync only among the owner's devices and the self-hosted hub. Mirror and cloud serialisers contain no voiceprint fields.

### D3. Flush capture at least every two seconds

Audio capture flushes sealed chunks every two seconds or less so a crash loses at most one flush window.

## Domain and effects

Terms. Vault owner, Voiceprint.

None. Client capture and voiceprint matching land in later blocks. The bootstrap adds secure Electron defaults and an Expo shell only.

## Consequences

One TypeScript codebase serves desktop and mobile. The macOS capture helper must later ship inside the signed app bundle.

## Alternatives considered

Native SwiftUI and Android clients. Rejected because shared Effect packages reduce duplicated domain logic.
