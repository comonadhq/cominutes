# B02/S1 local vault acceptance

- [criterion:POLICY-1] Orthogonal `InferencePolicy` keeps `LocalOnly` audio and text off cloud workers regardless of `McpVisibility`.
- [criterion:BLOBS-1] Corrupted chunks quarantine blobs and never land under `blobs/sha256`.
- [criterion:UI-BOUNDARIES-1] `packages/contracts` and `packages/ui` declare zero Effect imports, and raw `@ui-sdk` imports stay inside `packages/ui`.
