---
title: Private registries
headline: "Private registries\nfor T3 Code"
summary: Give your team a short install name without adding a public listing.
description: Set up a private registry so your team can install T3 Code frontends by name without listing them publicly.
---

## Add a namespace

A namespace maps a name such as `@team` to a URL template. The CLI replaces `{name}` with the frontend name when it requests a manifest.

Replace the example domain with a server your machine can reach. Keep the braces and the `.json` extension.

```sh
npx t3extensions registry add @team "https://example.com/t3/{name}.json"
```

The CLI saves the mapping in `~/.t3-extensions/config.json`. A local entry takes precedence over the same namespace in the [public map](/r/registries.json).

> A local mapping doesn't restrict access to a server. Keep private files behind your team's access controls. Avoid embedding tokens in the URL or committing the configuration file.

## Check the resolution

```sh
npx t3extensions registry list
npx t3extensions info @team/workspace
```

In this example, `@team/workspace` resolves to `https://example.com/t3/workspace.json`. Check the repository and tested versions before installing.

```sh
npx t3extensions install @team/workspace
```

## Remove a mapping

```sh
npx t3extensions registry remove @team
```

Removing a mapping leaves your active build in place. Future lookups can resolve through the public map again. Check `info` before reusing the name.
