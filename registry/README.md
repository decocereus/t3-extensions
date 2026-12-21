# Directory submissions

Use the [submission form](https://t3extensions.com/submit) to prepare one JSON file. It validates the listing and compresses up to four screenshots in your browser. The release archive stays on your device.

1. Sign in to GitHub with the username credited in the listing.
2. Choose **Copy JSON** and **Open GitHub**. The editor opens on `main` with `registry/listings/owner--name.json` as the filename.
3. Paste the JSON, propose the new file and open a pull request. GitHub may ask you to fork the repository first.

The pull request is public, including screenshots, links and creator details. Remove private information before submitting. Never include a connection token or credentials.

## Review

Compare the GitHub author with the listing owner. Verify the source, archive checksum, permissions, compatibility and screenshot rights before merging. Review listing data as untrusted input. Do not run code from a submission just to inspect the listing.

Run `npm run registry:build` to validate the registry and generate the site data. The build writes embedded screenshots as static files and uses image paths in the public registry so the CLI does not download every image.
