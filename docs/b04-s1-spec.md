# B04/S1 desktop capture, Plaud sync, credentials, and pack acceptance

- [criterion:CAPTURE-1] Capture validates audio in Ogg Opus format, flushes chunks every two seconds or less, and recovers after termination.
- [criterion:PLAUD-SYNC-1] The Plaud sync parses scan and list output, verifies audio in Ogg Opus format, and blocks delete without receipt confirmation.
- [criterion:PLAUD-EXPORT-1] The Plaud export importer validates archive paths, merges split audio, indexes transcripts in FTS5, and stores summaries.
- [criterion:DESKTOP-IPC-1] Electron runs with context isolation and sandbox active, validates IPC inputs, and encrypts credentials with safeStorage.
- [criterion:DESKTOP-PERSIST-1] `node:sqlite` implements `SqlAdapter`, and storage implements `BlobFsAdapter` with durable restart recovery.
- [criterion:DESKTOP-PACK-1] The packager pins Electron to 45.8.3 and builds Ditto icons from canonical SVG files with zero tracked binary files.
