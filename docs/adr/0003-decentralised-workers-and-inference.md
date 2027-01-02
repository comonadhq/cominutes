# 0003. Decentralised worker topology and device-selectable inference

Status: Accepted
Date: 2027-01-01
Ticket: #1
Supersedes: none
Amends: none
Amended by: 0007

## Context

Transcription, diarisation, voiceprint matching and summaries run on local hardware or on opt-in cloud APIs. The vault owner chooses the device.

## Decisions

### D1. Use a pull-based capability queue

Workers pull jobs from the Vault Hub. Each lease carries a fencing token. Pin and Chain routing select eligible workers.

### D2. Keep LocalOnly off cloud workers

A LocalOnly job never leases to a worker with cloud locality. The job waits or runs on a local device.

### D3. Reject stale fencing tokens

If a lease expires, the hub issues a higher token and rejects a late write that carries a stale token.

## Domain and effects

Terms. Vault Hub, LocalOnly, Fencing token.

None. Worker leasing lands in a later block. The bootstrap keeps the fencing and LocalOnly invariants in core types and TLA+ models.

## Consequences

Sensitive audio stays local by default. The hub must enforce leases, tokens and privacy at lease time and at commit time.

## Alternatives considered

Push jobs to workers. Rejected because devices sleep and sit behind NAT.
