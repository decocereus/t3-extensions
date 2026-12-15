# Private host and extension releases

T3 installs its own desktop update. Tools prepares the matching web frontend and activates it when that exact version starts. A host release contains compiled frontend files, licenses and an integrity manifest. A companion release contains the companion source, the built-in tools and the launchers from the same commit. Node, FFmpeg, project folders and credentials stay on the Mac. A change to Node or FFmpeg still needs a new package.

## Publish locally on macOS

Use the publisher Mac with an up-to-date checkout of `main`. Run `npm run release:local` to build and test without publishing. Run `npm run release:local -- --publish` to build, sign and publish the pinned host, Studio, Clips, the catalog, the companion and the current release record. Both commands use temporary build output. Leave the existing `dist/` alone.

The login Keychain holds the v2 signing key under service `com.decocereus.t3-extensions.release.v2` and account `ed25519`. The publisher checks it against [the public key](../integration/release-public.pem) distributed with the v2 companion. Keep the private key out of the checkout, release archives and build processes. Back it up through your approved secure backup process. Losing the only copy requires distributing a new verification key to clients.

## Publish compatible T3 builds automatically

On the publisher Mac, run `npm run release:watch` from a clean, pushed `main`. This installs a per-user launch agent, runs it immediately and checks the official T3 tags every 15 minutes while the Mac is awake and the account is logged in. Keep the signing key in the login Keychain. The Mac needs noninteractive read access to the private repository, Node 26, Git, Vite+, FFmpeg and FFprobe. GitHub Actions runs only on manual dispatch.

The agent keeps its own shallow checkout in `~/Library/Application Support/T3 Extensions/publisher/automatic/source`. The launch configuration contains no tokens. After changing T3 Extensions, review and push the changes and run `npm run release:watch` again. If main advances in the meantime, publication stops until the agent is refreshed. A new T3 tag alone needs no intervention.

The publisher considers stable and Nightly releases from the pinned baseline onward. It checks the newest release in each channel first and considers the most recent 64 tags, up to three builds per run. It verifies the upstream commit again after testing. A failed tag stays out of the signed index and retries with increasing delays up to one day. If a patch breaks, port it to the new release, test and refresh the publisher. Do not bypass the checks.

Use `npm run release:status` for the current target, retry history and log path. To stop automatic publication between builds, use `npm run release:stop`. This leaves existing downloads, the publisher checkout and signing material in place. For a manual run of the installed job, use `launchctl kickstart "gui/$(id -u)/com.decocereus.t3extensions.publisher"`.

## Ship an update

1. Bump `version` in `plugins/<id>/plugin.json` for each extension whose files changed.
2. For a new compatibility baseline, update `integration/upstream.json` and the patch.
3. Commit, push to `main`, then run `npm run release:watch` from a clean checkout. To publish only the pinned version once, use `npm run release:local -- --publish`.

The companion comes from the committed files, plus only the built pages in `plugins/*/web/dist`. The record goes up last, so Macs hear about a release only when everything it names can be downloaded. Enrolled Macs find it within six hours, after a companion restart, or when the user chooses **Check again**.

The record lists one release per T3 version, and each release covers only that version. Publishing for a new T3 version leaves the older entries in place. To ship a fix for an older T3 version, pin that version, publish, then pin the newer one again in a later commit.

To withdraw a bad release, revert it on `main` and publish again. Clients compare commit times and refuse anything older than what they run, so the replacement has to be a new commit. Publishing an older commit fails.

`release.mjs` publishes hosts and extensions for GitHub Actions, but Actions does not update the record. Use local publication for that.

### Build a package by hand

A Mac needs one package with a receipt before it can update itself. Run `npm run extensions:build`, then `node delivery/release.mjs companion pack <new-file.tgz>`. Unpack the archive into an empty installation folder and add `runtime`, `licenses` and a matching `Frontend`. The archive already contains the launchers and `companion-release.json`. Packing includes uncommitted edits. Run it again after any change, because an edited file stops later updates.

## Earlier installations

V1 installations keep their original verification key and release paths. Install the updated companion to use the v2 feed. Downloading a new frontend alone cannot update the companion or its verification key.

## Release layout

The Worker serves files from a private R2 bucket. It accepts a publisher credential for uploads and a separate read credential for downloads. It does not list or delete objects. Uploads are capped at 95,000,000 bytes. Publish the archive under its SHA-256 hash before publishing its signed manifest. Both are immutable.

Host releases under `/v2/hosts/` use the exact T3 version and a digest of the integration patch and host UI. Two machines with different extensions can use the same frontend. A change to the host UI or patch requires a new host build.

Extension releases under `/v2/extensions/` use the extension ID and version. Publish a new version for changed bytes. The signed index at `/v2/catalog/index.json` lists available releases. Update the index last. If a concurrent publisher changed it, fetch the latest index and reconcile the entries before signing another revision.

Companion archives under `/v2/companions/` are named by their SHA-256 hash and immutable. The signed record at `/v2/current/index.json` names, for each T3 version, the upstream commit, the frontend and the companion. Its revision only increases. Clients remember the highest revision they have seen and reject an older one. Like the catalog, it changes only from the copy that the publisher read.

## Upgrading an existing feed

Deploy the current `delivery/worker.mjs` before the first release that includes a companion. Older Workers do not know `/v2/current/` and `/v2/companions/`. The publisher checks this first and stops before it uploads anything. Use `wrangler deploy --config delivery/wrangler.jsonc` with the same account. Existing secrets and objects stay.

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

## How a Mac installs a release

The companion and its frontend share one patch and host UI, so they always change together. Preparation stages both under `.updates/` and compares them with the signed record. The new companion must then start on a temporary empty library.

For the switch, the running companion refuses new work, checks for jobs once more, stops its workers and closes. The same process writes a journal, moves whole folders into place and copies the frontend last. The background service then restarts through launchd. A companion in a terminal restarts in that terminal.

The first start that becomes ready confirms the release and keeps the old one as the rollback. After three failed starts, or if the switch was cut short, the next start puts both halves back. If `host/` itself is missing, stop the companion and open **Roll Back Tools.command**, which uses the recovery script in `.updates/`.

Only files listed in `companion-release.json` can change. `runtime`, `licenses`, other folders in `plugins/`, the extension store and projects are never touched. Edited files stop the update before anything moves.

## Failure handling

A missing build, failed authentication, invalid signature or corrupt archive stops the update. To resume an interrupted publication, rerun `npm run release:local -- --publish` on the publisher Mac. The command checks existing releases before uploading missing ones. If a published extension has different bytes, bump its version and commit the change first.

A Mac with the build prerequisites can run `node scripts/upstream.mjs sync --source`. Local changes and running media jobs still guard the switch. Use `node scripts/upstream.mjs rollback` to restore the previous custom frontend. T3’s **View → Restore Bundled Frontend** remains available even when the custom UI cannot start.
