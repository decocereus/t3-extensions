---
title: Schemas
headline: "T3 Code frontend\nJSON schemas"
summary: The manifest describes one build family. The namespace maps short names to manifest URLs.
description: Validate T3 Code frontend manifests and namespaces with JSON schemas. Find the public registry and agent setup guides.
---

## Frontend manifest

The [frontend schema](/schema/frontend.json) describes the JSON file in an author's repository. It includes the frontend name, author, source repository, tested T3 Code versions, screenshots, and install instructions.

For a downloadable frontend, `install.url` points to the release archive and `install.sha256` is its checksum. `install.builds` can map individual T3 Code versions to their own URLs and checksums. A frontend with `install.type` set to `llms` uses the author's setup guide instead.

Generate a manifest with [the publishing workflow](/docs/publishing). Public submissions need at least one screenshot.

## Namespace file

The [namespace schema](/schema/namespace.json) describes a file under `registry/namespaces/`. For example, `alice.json` could contain the following mapping.

```json
{
  "$schema": "https://t3extensions.com/schema/namespace.json",
  "namespace": "@alice",
  "url": "https://raw.githubusercontent.com/alice/frontends/main/t3/{name}.json",
  "homepage": "https://github.com/alice/frontends",
  "items": ["focus"]
}
```

The CLI replaces `{name}` with `focus` when resolving `@alice/focus`. Keep the placeholder in the template and list each published name once. The file accepts up to 32 names.

## Curated projects

Listings marked **Curated** use `@t3-curated/name`. We maintain these listings separately from author registrations. Each one credits the creator and links to their source, license and original post. Some projects require a local build. Open the listing for the author's instructions.

Authors can [request a correction or removal](https://github.com/decocereus/t3-extensions/issues/new) or [publish under their own name](/docs/publishing).

## Public endpoints

- [Namespace map](/r/registries.json) maps each public namespace to its URL template.
- [Directory index](/registry.json) includes both author submissions and curated projects. The CLI resolves curated names from this index and checks for updates using the linked manifest.
- [Agent index](/llms.txt) links to the setup and publishing instructions, documentation, and current listings.
- [Full documentation](/llms-full.txt) provides these guides together as plain text.
