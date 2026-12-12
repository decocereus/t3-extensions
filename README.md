# T3 Extensions

Private source for the Studio video editor and its integration with T3 Code. This first snapshot matches Studio on T3 Code Nightly 0.1.16-nightly.20261212.6106.

- `integration/upstream.json` pins the T3 revision. Apply `integration/t3.patch` in a clean checkout of that revision, then copy `apps/web/src/studio` to the same location in T3.
- In the T3 checkout run `vp i --frozen-lockfile`, then run `vp build` from `apps/web`. Copy the resulting web distribution into `Frontend/` here.
- The portable companion and MCP adapter read `Frontend/studio-connect.json`. Start the companion with `node studio/server.mjs "/absolute/path/to/video-project"`. Open the built folder through **View → Use Custom Frontend**. The desktop app supplies the T3 backend.
- Run `node --test studio/studio.test.mjs` with Node 26, FFmpeg 9 and FFprobe. The tests create disposable media and simulate the generation provider.
- The private Apple Silicon packaging templates are in `packaging/macos/`. The portable release also includes a Node runtime, media binaries, dependency notices and the T3 license. Those binaries, user projects and application state are excluded from Git.

The integration uses code from [T3 Code](https://github.com/pingdotgg/t3code) under [its MIT license](integration/T3-LICENSE).
