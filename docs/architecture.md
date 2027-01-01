# Architecture

CoMinutes is a local-first vault. The vault owner records on desktop, mobile or Plaud hardware, chooses where inference runs, and decides which AI clients can read content.

## Planes

- Data plane: clients and one designated Vault Hub own audio, transcripts, summaries, people and voiceprints.
- Control plane: hosted or self-hosted login, OAuth and route discovery. It holds no vault content.
- Optional mirror: Mode 2 read-replica of explicitly visible derived text.

## Packages

`packages/core` holds domain types. Runtime adapters live in `packages/runtime` and the apps. Later blocks fill storage, hub, workers, MCP and clients.

## Invariants

See ADR-0002 to ADR-0005. The bootstrap checks the core boundary, default LocalOnly visibility, stale fencing-token rejection and single-hub designation.
