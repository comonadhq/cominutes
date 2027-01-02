# B03/S1 Vault Hub acceptance

- [criterion:HUB-DAEMON-1] The `cominutes-hubd` command accepts a vault path and a port. Only one daemon can activate the vault. A successful drain returns the hub to `ClientOnly`.
- [criterion:HUB-PAIRING-1] A pairing QR code preserves the hub identity, session, challenge, and expiry. The hub requires a valid Ed25519 signature to pair a device.
- [criterion:HUB-REVOCATION-1] After revocation, the hub rejects the next signed request from the device with HTTP 403.
- [criterion:HUB-MODEL-1] The queue returns the job model ID while the hub is active and after a drain. If the job does not exist, the queue returns `job-not-found`.
