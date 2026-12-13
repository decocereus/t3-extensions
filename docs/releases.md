# Private frontend releases

T3 installs its own desktop update. Tools prepares the matching web frontend and activates it when that exact version starts. A release contains only compiled frontend files, licenses and an integrity manifest. The companion, FFmpeg, project folders and credentials stay on the Mac. Companion code changes still require a package update.

## Publication

The [workflow](../.github/workflows/frontend.yml) builds the pinned desktop version after relevant pushes to main. A manual run accepts an exact desktop version. Once the Worker origin is configured, a six-hour schedule checks the pin and the latest public stable and Nightly tags, skipping already published builds. Branches and pull requests cannot publish through this workflow.

The build job resolves the tag to a commit, applies the overlay in a clean checkout, tests, typechecks, lints and compiles it. A separate job with a fresh checkout checks the upstream commit again, signs the archive metadata and retains the signed artifact privately for seven days. Only that job receives the Ed25519 signing secret. Only publication and existence checks need the Worker publisher token. CI never needs a Cloudflare account token.

The Worker serves files from a private R2 bucket. It accepts a publisher credential for uploads and a separate read credential for downloads. It does not list or delete objects. Uploads are capped at 95,000,000 bytes. Publish the archive under its SHA-256 hash before publishing its signed manifest. Both are immutable.

Host releases under `/v2/hosts/` use the exact T3 version and a digest of the integration patch and host UI. Two machines with different extensions can use the same frontend. A change to the host UI or patch requires a new host build.

Extension releases under `/v2/extensions/` use the extension ID and version. Publish a new version for changed bytes. The signed index at `/v2/catalog/index.json` lists available releases. Update the index last. If a concurrent publisher changed it, fetch the latest index and reconcile the entries before signing another revision.

## Upgrading an existing feed

Update the Worker in place before publishing v2 artifacts. Keep the existing bucket, download token and publisher token. The new Worker still serves the previous `/v1/` paths, so older clients can continue to download their releases. The initial setup script skips deployment when its saved configuration already names a Worker.

Once the Worker accepts the new paths, set the repository Actions variable `T3_V2_FEED_READY` to `true` and run the host and extension workflows on the default branch. Leaving the variable unset keeps CI from publishing v2 artifacts to the existing feed. Verify that a test Mac can download a host for its exact desktop version and list the signed catalog. Distribute the v2 companion and built-in editor bundles with the host. An older companion cannot open v2 views.

## Initial setup for this repository

1. Confirm the private repository has Actions enabled and billing available. The repository secret `T3_RELEASE_SIGNING_KEY` must match `integration/release-public.pem`. Keep the signing key out of source, installers and Cloudflare.
2. Place the signed artifact’s `frontend.tgz` and `manifest.json` under `dist/`. Verify the release came from the checkout you intend to publish. The setup script checks the signature and archive hash before provisioning resources.
3. Enable R2 and a workers.dev subdomain on the intended Cloudflare account. Provide `CLOUDFLARE_ACCOUNT_ID` and a temporary `CLOUDFLARE_API_TOKEN` via a secure environment. Limit it to Workers Scripts Edit and Workers R2 Storage Edit for that account. Use Node 26, authenticated GitHub CLI with repo admin access and Wrangler with `--secrets-file` support. Set `WRANGLER_BIN` to the executable path if needed.
4. From the repo root run `node delivery/setup.mjs`. It checks for name collisions, provisions the bucket and Worker named `t3-extensions-releases`, denies anonymous reads, publishes the signed files, and downloads and checks the release. It then configures GitHub's `T3_PUBLISH_TOKEN` secret and `T3_RELEASE_ORIGIN` variable and enrolls the current Mac. Clear the temporary Cloudflare credentials after setup.

5. Set the repository Actions variable `T3_V2_FEED_READY` to `true` after setup verifies the Worker. Run both workflows to populate the feed.

The owner’s directory `~/Library/Application Support/T3 Extensions/publisher/` contains the Worker tokens and provisioning progress. Keep it private. The client reads only `~/Library/Application Support/T3 Extensions/releases.json`, containing the HTTPS origin and read token. To enroll a second personal Mac, transfer only this file through a private channel and set its mode to 600. Each installation needs a package with the matching public key. Never include account or publishing credentials in that package.

The read token is shared across these private test installations. Before selling access, introduce individual revocable credentials. Retain the current release and known rollback versions when pruning old R2 objects.

## Failure handling

A missing matching build, failed authentication, invalid signature or corrupt archive stops the update. A missing release can be built using the manual workflow. A Mac with the build prerequisites can explicitly run `node scripts/upstream.mjs sync --source`. Local changes and running media jobs still guard the switch. Use `node scripts/upstream.mjs rollback` to restore the previous custom frontend. T3’s **View → Restore Bundled Frontend** remains available even when the custom UI cannot start.
