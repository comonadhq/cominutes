# Review gates

These gates mirror CI.

```yaml
version: 1
base:
  from_pr: true
iterations:
  min: 1
  max: 2
gates:
  - name: check
    command: bun run check
    tools:
      bun: "1.4.5"
  - name: formal
    command: bun run formal:check
    tools:
      bun: "1.4.5"
  - name: binaries
    command: bun run binaries:check
  - name: astack-plan
    command: .cursor/astack/bin/astack check plan --all --strict
  - name: astack-adr
    command: .cursor/astack/bin/astack check adr --base origin/main
  - name: change-proof
    command: .cursor/astack/bin/astack check proof --base origin/main
test:
  name: test
  command: bun test
```
