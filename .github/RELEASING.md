# Release recovery

Release Please creates a draft and a tag before verification. The check job tests the npm and Bazel archives and passes their artifact ID and checksum to the publishing jobs. The release becomes public once npm integrity and both GitHub asset digests match.

## Recovering a failed run

- If verification fails, keep the draft unpublished. Investigate the failing check and the selected SHA. Never move a published tag to include a fix.
- For transient promotion failures use **Re-run failed jobs** on the original run while the artifact is retained. Preserve the successful preparation and verification outputs. A fresh preparation can find no new release.
- If npm accepted the archive before a timeout, a retry compares the registry's SHA-512 integrity. A matching version needs no upload. If the asset job failed, retry it with the same candidate. Existing matching assets are reused.
- Stop on any different digest, changed tag, missing evidence, partial upload with no digest, or expired candidate. Preserve logs and the draft, reconcile the remote state and obtain maintainer review. Issue a new version if the original bytes cannot be recovered and verified. Never replace a conflicting asset automatically.
- A registry publication and a GitHub release cannot be made atomic. Keep the previous deployable version available to consumers until both channels agree.

## Local verification

Run `pnpm run check`, `pnpm run test`, `pnpm run test:demo` and `pnpm run build:demo`. After changing the demo, compare the JavaScript files and regenerate corresponding sample images with the same build. For a local promotion drill, use an unused child directory under an existing temporary directory.

```bash
scratch=$(mktemp -d)
KEYWORDS_RELEASE_DIR="$scratch/release" pnpm run test:integration
KEYWORDS_RELEASE_DIR="$scratch/release" pnpm run test:release
```

The drill exercises the promotion code using copies of the tested archives and mocks GitHub, registry requests and pnpm publication. It cannot verify hosted credentials, organization policies or service availability.
