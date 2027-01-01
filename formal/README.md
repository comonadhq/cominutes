# Formal baseline

TLC checks three bootstrap models:

- `HubHandover` keeps at most one designated **Vault Hub**.
- `WorkerFencing` rejects a stale **fencing token**.
- `LocalOnlyBarrier` keeps **LocalOnly** data off cloud workers and the mirror.

Run `bun run formal:check`.
