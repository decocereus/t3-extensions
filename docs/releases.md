# Private host and extension releases

T3 installs its own desktop update. Tools prepares the matching web frontend and activates it when that exact version starts. A release contains only compiled frontend files, licenses and an integrity manifest. The companion, FFmpeg, project folders and credentials stay on the Mac. Companion code changes still require a package update.

## Publish locally on macOS

Use the publisher Mac with an up-to-date checkout of `main`. Run `npm run release:local` to build and test without publishing. Run `npm run release:local -- --publish` to build, sign and publish the pinned host, Studio, Clips and the catalog. Both commands use temporary build output. Leave the existing `dist/` alone.

The login Keychain holds the v2 signing key under service `com.decocereus.t3-extensions.release.v2` and account `ed25519`. The publisher checks it against [the public key](../integration/release-public.pem) distributed with the v2 companion. Keep the private key out of the checkout, release archives and build processes. Back it up through your approved secure backup process. Losing the only copy requires distributing a new verification key to clients.

V1 installations keep their original verification key and release paths. Install the updated companion to use the v2 feed. Downloading a new frontend alone cannot update the companion or its verification key.

## Release layout

The Worker serves files from a private R2 bucket. It accepts a publisher credential for uploads and a separate read credential for downloads. It does not list or delete objects. Uploads are capped at 95,000,000 bytes. Publish the archive under its SHA-256 hash before publishing its signed manifest. Both are immutable.

Host releases under `/v2/hosts/` use the exact T3 version and a digest of the integration patch and host UI. Two machines with different extensions can use the same frontend. A change to the host UI or patch requires a new host build.

Extension releases under `/v2/extensions/` use the extension ID and version. Publish a new version for changed bytes. The signed index at `/v2/catalog/index.json` lists available releases. Update the index last. If a concurrent publisher changed it, fetch the latest index and reconcile the entries before signing another revision.

## Upgrading an existing feed

Update the Worker in place before publishing v2 artifacts. Keep the existing bucket, download token and publisher token. The new Worker still serves the previous `/v1/` paths, so older clients can continue to download their releases. The initial setup script skips deployment when its saved configuration already names a Worker.

After local publication, verify that an enrolled Mac can download a host for its exact desktop version and list the signed catalog. Distribute the v2 companion and built-in editor bundles with the host.

Keep the repository variable `T3_V2_FEED_READY` false for local publishing. It controls the GitHub Actions release jobs. It does not affect the running Worker. Switching back to Actions requires a matching `T3_V2_RELEASE_SIGNING_KEY` secret, a working billing account and an explicit change to that variable. The legacy `T3_RELEASE_SIGNING_KEY` secret belongs to v1.

## Initial setup for this repository

1. Confirm the private repository and the v2 signing identity. Keep the key in the publisher Mac's login Keychain.
2. Place the signed artifact’s `frontend.tgz` and `manifest.json` under `dist/`. Verify the release came from the checkout you intend to publish. The setup script checks the signature and archive hash before provisioning resources.
3. Enable R2 and a workers.dev subdomain on the intended Cloudflare account. Provide `CLOUDFLARE_ACCOUNT_ID` and a temporary `CLOUDFLARE_API_TOKEN` via a secure environment. Limit it to Workers Scripts Edit and Workers R2 Storage Edit for that account. Use Node 26, authenticated GitHub CLI with repo admin access and Wrangler with `--secrets-file` support. Set `WRANGLER_BIN` to the executable path if needed.
4. From the repo root run `node delivery/setup.mjs`. It checks for name collisions, provisions the bucket and Worker named `t3-extensions-releases`, denies anonymous reads, publishes the signed files, and downloads and checks the release. It then configures GitHub's `T3_PUBLISH_TOKEN` secret and `T3_RELEASE_ORIGIN` variable and enrolls the current Mac. Clear the temporary Cloudflare credentials after setup.
5. After setup verifies the Worker, publish the extensions and catalog from the publisher Mac.

The owner’s directory `~/Library/Application Support/T3 Extensions/publisher/` contains the Worker tokens and provisioning progress. Keep it private. The client reads only `~/Library/Application Support/T3 Extensions/releases.json`, containing the HTTPS origin and read token. To enroll a second personal Mac, transfer only this file through a private channel and set its mode to 600. Each installation needs a package with the matching public key. Never include account or publishing credentials in that package.

The read token is shared across these private test installations. Before selling access, introduce individual revocable credentials. Retain the current release and known rollback versions when pruning old R2 objects.

## Failure handling

A missing build, failed authentication, invalid signature or corrupt archive stops the update. To resume an interrupted publication, rerun `npm run release:local -- --publish` on the publisher Mac. The command checks existing releases before uploading missing ones. If a published extension has different bytes, bump its version and commit the change first.

A Mac with the build prerequisites can run `node scripts/upstream.mjs sync --source`. Local changes and running media jobs still guard the switch. Use `node scripts/upstream.mjs rollback` to restore the previous custom frontend. T3’s **View → Restore Bundled Frontend** remains available even when the custom UI cannot start.
