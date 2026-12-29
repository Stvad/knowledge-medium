# Spike: can a fork replace a built-in plugin file inside a bundled build?

> **Status:** Throwaway evidence for [replacing-built-in-plugins.md](../replacing-built-in-plugins.md) §4. Run 2026-12-29 on master `692a1528f81`. Not maintained, and not meant to become the production build step.

**Answer: yes.** `plugin.ts` is one extra Vite plugin. It wraps every module under `src/plugins/` in a function, keyed by its `@/plugins/…` path, using Vite's own `moduleRunnerTransform`. Modules get each other from that table, and an entry in `globalThis.__kmForks` takes the place of the built-in.

## Run it

```bash
pnpm run build                                                      # the normal build, in dist/
npx vite build --config docs/plugin-table-spike/vite.config.ts      # the table build
node docs/plugin-table-spike/run.mjs                                # starts both, then a fork, then a broken fork
```

`N=1` does one start per case. `WEBKIT=<path to Playwright's pw_run.sh>` uses WebKit.

## Results

| | Normal | Table | Table with a forked Todo | Table with a fork that throws |
|---|---|---|---|---|
| Login screen, Chromium 159, ms (six starts, first dropped) | 284–296 | 351–357 | 357–384 | 365–399 |
| Login screen, WebKit 27.2, ms (four starts, first dropped) | 387–400 | 411–446 | 427–437 | 410–428 |
| A done todo | struck through | struck through | the fork's class, not struck through | struck through |

- 681 files transformed, 671 in use at startup.
- App chunk: 4,606,165 bytes normal, 5,506,704 table. Compressed: 1,477,268 and 1,660,859.
- In WebKit only the login screen was reached, with the normal build too, so the todo row is Chromium only.

## What it leaves out

- The fork is compiled here in Node, not in the app.
- A fork can only import what the original file imports. The design needs core's full exports and the npm names built-ins use.
- `export *` in a plugin file is refused. No plugin file uses it today.
- Nothing was done about the size or time cost, and nothing ran on a phone.
