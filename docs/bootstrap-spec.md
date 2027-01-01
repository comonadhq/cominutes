# Bootstrap acceptance

- [criterion:BOUNDARIES-1] The core boundary check rejects a runtime import in `packages/core`.
- [criterion:LOCALONLY-1] LocalOnly data never reaches a cloud worker or the mirror.
- [criterion:FENCING-1] A stale fencing token never commits.
- [criterion:HUB-1] At most one designated Vault Hub exists.
