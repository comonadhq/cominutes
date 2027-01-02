# 0001. Plaud integration module boundary and stack

Status: Accepted
Date: 2027-01-01
Ticket: #1
Supersedes: none
Amends: none
Amended by: 0008

## Context

CoMinutes consumes a separate MIT Plaud module for device ingest. The module stops at verified Ogg Opus bytes and recording metadata.

## Decisions

### D1. Keep Plaud ingest in a separate MIT module

The Plaud protocol library stays in its own repository under the MIT licence. CoMinutes consumes it only as a dependency and does not copy AGPL code into that module.

### D2. Use plaud-wasm as the primary binding

Bun, Electron and Expo drive BLE transports and pass GATT bytes through one pinned `plaud-wasm` version. The Rust sans-I/O core and CLI remain. UniFFI Swift bindings stay optional for third-party native consumers.

### D3. Pull never deletes and credentials stay injected

Pull never deletes a recording. Delete is a distinct operation that needs a verified local digest. Credentials enter through an injected store and never persist in library files or logs.

## Domain and effects

Terms. Vault owner.

None. This decision records a repository boundary. The bootstrap scaffold does not implement ingest.

## Consequences

One audited protocol implementation can serve desktop, mobile and headless hosts. CoMinutes must pin one `plaud-wasm` version when ingest lands.

## Alternatives considered

Copy the protocol into CoMinutes. Rejected because the Plaud module stays independently licensed and reusable.
