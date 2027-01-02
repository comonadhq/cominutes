# 0006. Hosted control plane and web stack alignment

Status: Accepted
Date: 2027-01-01
Ticket: #1
Supersedes: none
Amends: none
Amended by: 0008

## Context

Later blocks add a hosted or self-hosted control plane, an optional Mode 2 mirror, and a web dashboard. The bootstrap records the stack so later work does not reopen it.

## Decisions

### D1. Keep the control plane free of vault authority

The control plane owns login, OAuth for remote MCP, and route discovery. It holds no vault content.

### D2. Defer hosted deploy workflows

This repository does not add production deploy workflows until the control plane and web apps exist. Those workflows need owner approval.

### D3. Align later web and hosted packages with the Bun workspace

Later `apps/web`, `apps/connect`, `apps/mirror`, `packages/domain`, `packages/db` and `packages/supabase` stay in this Bun workspace and keep Effect out of the web client.

> Amended 2027-01-02: `apps/web` uses the Next.js App Router with React 19, TypeScript and Tailwind CSS 4. `next build` generates each public page as static HTML. The Next.js Metadata API writes the search and social tags. A route handler serves the waitlist endpoint. `apps/web/next.config.ts` holds the analytics rewrites and the response headers.
>
> `apps/web` imports no Effect and no workspace package that uses Effect. `tooling/boundaries.ts` enforces this rule.
>
> Next.js replaces Vite and its custom pre-render step. Static Next.js pages contain inline hydration scripts. The content security policy therefore allows inline scripts.

## Domain and effects

Terms. Mode 1, Mode 2, Vault Hub.

None. Hosted apps are out of scope for the bootstrap.

## Consequences

Contributors can add hosted packages later without changing the licence or the local-first authority model.

## Alternatives considered

Ship hosted deploy workflows in the bootstrap. Rejected because Issue #1 excludes hosted deployment.
