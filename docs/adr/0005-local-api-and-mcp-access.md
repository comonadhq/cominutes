# 0005. Local HTTP API and scoped MCP access surface

Status: Accepted
Date: 2027-01-01
Ticket: #1
Supersedes: none
Amends: none
Amended by: 0008

## Context

Local bots and cloud AI clients need a scoped read surface. Destructive, secret and voiceprint operations stay in the apps or local CLI.

## Decisions

### D1. Require scoped tokens on every route

Loopback and Tailscale still require a scoped token. Cloud MCP clients use OAuth 2.1 PKCE.

### D2. Default to read-only MCP

Tokens default to `vault:read`. Safe writes need `vault:write-safe`. Delete, raw secrets, voiceprint vectors and privacy downgrades have no MCP tool.

### D3. Audit every API and MCP call

Each call appends to a local audit log. The vault owner can revoke a token from the apps.

## Domain and effects

Terms. Vault owner, Vault Hub, McpVisibility, LocalOnly, Mode 1, Mode 2.

None. The MCP package in this block is a compile-only shell.

## Consequences

AI clients get a bounded read surface. Destructive cleanup stays in the apps or CLI.

## Alternatives considered

Unauthenticated loopback MCP. Rejected because any local process could read private recordings.
