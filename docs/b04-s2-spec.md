# B04/S2 desktop workspace, Minutes engine, and E2E acceptance

- [criterion:DESKTOP-MEDIA-1] The media protocol validates `cominutes-media://blob/<BlobId>` URLs, verifies blob digests, and serves full or partial audio ranges.
- [criterion:DESKTOP-WORKSPACE-IPC-1] Desktop IPC validates recording, search, scratchpad, speaker, policy, provider routing, and Minutes inputs with strict types.
- [criterion:DESKTOP-WORKER-MINUTES-1] The worker engine enforces LocalOnly inference, decrypts safeStorage keys in the main process, revokes cloud leases on downgrade, and stores cited Minutes.
- [criterion:DESKTOP-TRAY-1] The tray controller selects monochrome and recording icon files and configures the mini-recorder window with sandbox defaults.
- [criterion:DESKTOP-E2E-1] `AgentBridge` drives record, search, privacy confirmation, Plaud export, scratchpad, Minutes, and playback seek journeys end to end.
