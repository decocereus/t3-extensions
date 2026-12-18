# T3 Extensions

T3 Extensions is the companion host, extension SDK, delivery pipeline, and built-in tools (`Studio`, `Clips`) for T3 Code.

## Core Principles

- **Simple systems, minimal surface:** Do not preserve complexity just because it already exists, and do not add machinery because it looks architecturally impressive. Fight scope creep.
- **Performance without compromise:** Keep playback GPU-composited (no 60fps full-tree React re-renders or forced layout reads), pool worker sockets, cache immutable media and hot-path metadata, stream large files rather than buffering in memory, and pause background polling when hidden.
- **Zero-dependency companion runtime:** Root `package.json` ships zero runtime dependencies. The host (`host/`), plugin servers (`plugins/*/server/`), delivery (`delivery/`), setup (`apps/setup/`), and scripts (`scripts/`) run directly on Node 26 using built-in `node:*` modules. Locked build/lint/typecheck tooling lives in `packages/web-build/`.

## Safety & Invariants

1. **Never kill by pattern.** Never run `pkill -f` or `pgrep | kill` against paths or names; kill only a PID you captured at spawn.
2. **Never touch live installs or user libraries.** Do not modify `~/.t3/userdata`, `/Applications/T3 Code*.app`, or a user's live `~/T3 Projects` library. Tests run in isolated temporary directories.
3. **Never publish private files.** `Frontend/studio-connect.json` holds a private loopback token and must never be committed, archived, or backed up.
4. **Never expand `plugins/*` in test or check runners.** `plugins/` may contain unreviewed/disabled local installs; name trusted plugins (`studio`, `clips`) explicitly in `package.json`, `scripts/check.mjs`, and `scripts/compile.mjs`.
5. **Respect extension API v2 contracts.** Native extension entrypoints use `server/*.mjs` (validated by `host/registry.mjs`), web entries live under `web/dist/*.html`, and `.t3ext` packing must stay byte-for-byte deterministic.

## Code Conventions (Aligned with T3 Code)

### TypeScript & Modules

- Use strict TypeScript (`.ts`/`.tsx`) for `host/web/`, `packages/sdk/`, `plugins/*/web/`, and shared models (`plugins/studio/shared/model.ts`), with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, and `erasableSyntaxOnly`.
- Prefer inferred types over redundant annotations. Avoid `any`.
- Prefer namespace imports for Node built-ins (`import * as NodeFS from "node:fs"`, `import * as NodePath from "node:path"`, etc.) in new or refactored server/host modules.
- Preserve error causes (`Error("...", { cause })`) when wrapping or rethrowing errors.

### Formatting & Linting

- **Error or off:** Every enabled Oxlint rule is an error (no warnings). Categories: `correctness`, `suspicious`, `perf`, plus `oxc/no-accumulating-spread`.
- Format with Oxfmt (`npm run fmt` / `npm run fmt:check`) and lint with Oxlint (`npm run lint`).
- Every lint suppression comment must include a reason (`// oxlint-disable-next-line <rule> -- <why>`).

### Comments

- Default to **no comments**. Add a short comment (1–4 lines max) only for a constraint, external quirk, or invariant the code itself cannot express.

### React & Web UI

- `host/web/` is compiled with T3 Code's React Compiler and linted by T3 Code's Oxlint plugin:
  - Do **not** add manual `useMemo`, `useCallback`, or `React.memo` in `host/web/`.
  - Do **not** restyle `~/components/ui` primitives with ad-hoc `className` on `Button`.
  - Keep pure host modules (`api.ts`, `bridge.ts`, `state.ts`, `theme.ts`) free of runtime imports and keep tests out of `host/web/`.
- React effects are only for synchronizing with external systems (companion HTTP/IPC, DOM observers, media elements). Derive values during render and act in event handlers. Document non-obvious effects with `-- <why>`.
- Avoid continuously repainting CSS animations and avoid inline `style={{ ... }}` for static values a CSS class can cover (runtime-computed values like playhead/clip positions are fine).
- User-facing strings in `host/web/` use `useGT()` (`gt\`...\``).

### Testing & Commits

- Run `npm run lint`, `npm run fmt:check`, `npm run extensions:build -- --check`, and `npm test` before pushing.
- Use conventional commit titles in plain language (`feat(studio): ...`, `fix(host): ...`, `perf(clips): ...`, `chore(tooling): ...`).
- Do not commit implementation plans, research notes, or scratch files.
