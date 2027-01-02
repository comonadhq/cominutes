# 0002. Local-first storage, sync, and Vault Hub topology

Status: Accepted
Date: 2027-01-01
Ticket: #1
Supersedes: none
Amends: none
Amended by: 0007

## Context

The vault owner records locally and may designate one Vault Hub. Devices sync over loopback, LAN, Tailscale, an optional tunnel, or LAN peer fallback.

## Decisions

### D1. Store immutable audio blobs and a causal sync log

Audio blobs are content-addressed by SHA-256. Metadata lives in local SQLite WAL. Sync uses an HLC and CRDT causal log that replicas retain.

### D2. Designate at most one Vault Hub

One `@cominutes/hub` package runs embedded in Electron or standalone as `cominutes-hubd`. Handover completes only after the new hub holds every referenced blob as verified and the full sync log.

### D3. Offer Mode 1 and opt-in Mode 2

Mode 1 tunnels MCP to a running hub and stores no vault content in the cloud. Mode 2 is an opt-in mirror, encrypted by default. LocalOnly is the default visibility.

## Domain and effects

Terms. Vault Hub, BlobId, HLC, OpId, McpVisibility, LocalOnly, Mode 1, Mode 2.

```domain
context Workspace
agg Scaffold @ packages/core: Manifest
inv B1 Scaffold: packages/core declares no Bun, Electron, Expo or Cloudflare dependency
cap Check [spawn] @ .github/workflows/check.yml: run(read)
step scaffold : Scaffold -> Scaffold
law B1 B1 boundary check rejects a runtime import in packages/core   check: prop boundaries-reject-runtime
```

## Consequences

Offline writes stay durable. Hub handover needs formal and runtime checks. Mode 2 trades availability for a copy of derived text outside the owner's devices.

## Alternatives considered

Several hubs accept writes at once. Rejected because one designated hub keeps authority clear.
