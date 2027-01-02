# CoMinutes

CoMinutes is a local-first, privacy-first meeting and voice recording system. The vault owner keeps recordings, transcripts and voiceprints on their own devices, chooses where inference runs, and decides which AI clients can read content.

The repository is public and licensed under AGPL-3.0.

## Privacy and ownership

- Default visibility and inference policy is LocalOnly.
- One designated Vault Hub can run on a device the owner controls.
- Mode 2 mirroring is opt-in. Voiceprints never enter cloud serialisers.
- Full export is a first-class later operation. Hosted services never become the vault authority.

## Workspace

| Path                 | Role                            |
| -------------------- | ------------------------------- |
| `packages/core`      | Domain types and invariants     |
| `packages/hub`       | Vault Hub shell                 |
| `packages/worker`    | Worker shell                    |
| `packages/mcp`       | MCP shell                       |
| `packages/runtime`   | Runtime adapter shell           |
| `packages/ui`        | Zero-Effect UI shell            |
| `packages/contracts` | Zero-Effect capability contract |
| `apps/desktop`       | Electron shell                  |
| `apps/mobile`        | Expo shell                      |
| `formal`             | TLC baseline models             |

## Local development

```bash
bun install --frozen-lockfile
bun run check
bun run formal:check
```

`bun run check` runs format, lint, typecheck, boundaries, licences, docs, tests and build.

## Releases

Pull requests run `.github/workflows/check.yml`. Nightly prereleases run from `.github/workflows/nightly.yml`. Stable releases run from `.github/workflows/release.yml` on `v*` tags. See `docs/operations/release.md`.

## Contributing

Read `AGENTS.md` and `CONTEXT.md`. Use GitHub Issues. Do not commit recordings, transcripts, voiceprints, credentials or personal details.
