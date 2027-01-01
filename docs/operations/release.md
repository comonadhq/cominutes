# Release and nightly builds

## Channels

- Stable: tag `vX.Y.Z`. The release workflow publishes a GitHub Release and marks it latest.
- Nightly: daily schedule and `workflow_dispatch`. The tag is `vX.Y.(Z+1)-nightly.YYYYMMDD.g<shortsha>`. The `g` prefix keeps a digit-only SHA a valid SemVer identifier. Nightlies are prereleases and never become latest.
- Preview: manual `workflow_dispatch` on a branch. Preview builds stay drafts.

The nightly schedule is once daily. A run skips when `main` has no new commit since the last nightly.

## Signing

macOS and Windows signing secrets are optional today. When they are absent, the workflow builds unsigned artifacts and still publishes. Stable signing becomes mandatory after the owner configures:

- `APPLE_CERTIFICATE`
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_ID`
- `APPLE_APP_SPECIFIC_PASSWORD`
- `APPLE_TEAM_ID`
- `AZURE_TENANT_ID`
- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`

Unsigned nightlies need no paid service. Ask the owner before enabling paid signing or store accounts.

## Assets

Desktop artifacts use `CoMinutes-<version>-<arch>.<ext>`. Every release includes `SHA256SUMS.txt`.
