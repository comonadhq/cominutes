# B04/S3 Live recording controls

[criterion:HUD1] The recording HUD floats above all workspaces. **Hide from Share** starts on. Some capture apps can still show the HUD.

[criterion:SESSION1] A screenshot belongs to the active session token. If a new session uses the same ID and start time, the recorder rejects the old screenshot.

[criterion:PNG1] The recorder examines the PNG dimensions, chunk order, checksums and image data under RFC 2083. The local image address uses the SHA-256 digest of the PNG.

[criterion:PIN1] A pin protects the image during a save. After a crash, the vault removes the dead writer's pin. It keeps the image while a reference or another pin remains.

[criterion:TIMELINE1] The transcript shows moments in time order. At the same offset, segments come first. Creation time and then the ID break ties within each group.

[criterion:DRAW1] Undo removes the last stroke. Clear removes all strokes and the redo history. Save adds the remaining strokes to the captured frame and stores the PNG at the original offset.
