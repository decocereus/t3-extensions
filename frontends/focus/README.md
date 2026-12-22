# Focus

A quieter reading layout for the T3 Code desktop app. It adds one stylesheet, one script and a serif font to an unmodified T3 Code client build.

- Messages sit in a centered 42rem column.
- The sidebar stays hidden until you move the pointer to the left edge or tab into it.
- "Exit focus" in the bottom right corner restores the normal layout. Focus remembers the choice.
- The layout is off below 768px.

## Build

You need the client folder from a T3 Code release and an empty output folder. Focus was tested with T3 Code 0.1.17 on Linux.

```bash
node frontends/focus/build.mjs <t3-client-dir> <out-dir>
```

Rebuild it when T3 Code updates, because the output contains a copy of the client.

T3 Code is under the MIT license in [src/t3code-LICENSE.txt](src/t3code-LICENSE.txt). The font is Newsreader, under the license in [src/focus-serif-LICENSE.txt](src/focus-serif-LICENSE.txt).
