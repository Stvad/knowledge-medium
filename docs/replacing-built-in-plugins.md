# Your own version of a built-in plugin

> **Status:** Proposed. Design only, nothing built. Replaces the October draft in PR #1452, and answers #481. Last verified against code: 2026-12-29 (master `692a1528f81`).
> **[read]** means seen in the code, **[measured]** means run, and **[reasoned]** means inferred.

## 1. The short version

You take one file of a built-in plugin, edit it, and the app uses your version everywhere it used the original.

- **A fork is your edited copy of one plugin file, stored as a block.** On a device that approved it, everything that imports the file gets the fork: the plugin list, other plugins, extensions.
- **What runs is the app's current file plus your change, not the copy you made.** The fork block keeps the text you started from. When an app update changes the built-in file, each device merges your change onto the new text. Fixes to the built-in reach you without your doing anything.
- **When your change no longer fits, the built-in loads and the app says so.** An agent or you merge it once, and it comes back. A fork never falls behind silently.
- **Only devices that use a fork pay for forking.** Everyone else keeps today's single bundled file at startup.

Worked example: you fork `src/plugins/todo/index.tsx` and delete `line-through` from one class string, so finished todos are only dimmed. Next week the checkbox in that file gets a fix. Your phone updates, merges, and shows the fixed checkbox with your dimming. If the release had instead rewritten the line you edited, you'd see the built-in Todo and a "your change to Todo needs merging" notice.

## 2. What happens when the built-in changes

### How often it happens

**[measured]** I took every non-test file under `src/plugins/` at three past dates and compared it with today's master.

| Copied | Files | Changed since | A frozen copy no longer links | A 1-line edit still merges | A 5-line edit still merges |
|---|---|---|---|---|---|
| 1 week ago (12-22) | 666 | 97 (15%) | 14 | 87% | 77% |
| 1 month ago (11-29) | 659 | 156 (24%) | 34 | 84% | 72% |
| 2 months ago (10-25) | 514 | 276 (54%) | 87 | 75% | 60% |

The last three columns are about the changed files only. "No longer links" means the old copy imports a name that is gone, or lacks an export that another file now needs, so the app would not start with it. The merge columns try an edit at five positions in each changed file. A few files were also deleted: 2, 3 and 6.

Three things follow:

1. **A frozen copy is not an option.** Within two months, half of all copies would be missing changes. Most of those (189 of 276) would still link, so nothing would show it.
2. **Merging usually works.** Multiplying the columns, a 5-line fork needs a person or an agent about 3% of the time after a week, 7% after a month and 22% after two months. Real edits cluster where the code is interesting, so expect somewhat worse.
3. **Merging also fixes linking.** Every clean merge in the test was exactly today's file plus the edit, so it carries today's imports and exports. And no copy of an unchanged file had a link problem.

### The rule

The fork block holds **yours** (its content) and **base** (the built-in text you started from, in a child block). The device has **shipped**, the text of that file in the build it is running. The device computes a three-way merge:

| Case | What loads |
|---|---|
| shipped is the same as base | Yours |
| shipped changed, and the merge is clean | shipped plus your change |
| The merge conflicts | The built-in, with "your change to Todo needs merging" |
| The result equals shipped (you haven't edited yet, or the app adopted your change) | The built-in. The app offers to remove the fork if it was edited |
| The file is gone from this build | The built-in plugin as it is now, with a notice |

**The merge is computed on each device and never written to the graph.** The October draft said updates could never be automatic, because several devices would race to write the same synced change. That reason goes away when nothing is written. It also handles devices on different app versions: each merges onto the file it actually has. In the old draft, one device updating the block would have handed newer source to a device still on the older app.

**Resolving a conflict is the only write.** An agent run, or you, writes the merged text and moves the base to the version it was merged with, in one transaction. Other devices then see an ordinary "update available".

**A clean merge can still be wrong.** Two edits can touch different lines and disagree. The check before serving (§5) and the startup guard (§4) catch crashes, not changed behaviour. Settings therefore shows when the file last changed under your fork, with a diff.

### Why merge text, and not something smarter

- **Wrapping or overriding one function** survives more upstream changes, but only works where the plugin already exposes the piece. Where it does, an ordinary extension is still the better tool: "make my own version" should say so when a facet covers it.
- **A list of patches** is the same thing as base plus yours, with a worse editing experience. You'd edit a diff instead of a file.

## 3. What is stored

The fork block, for the Todo example:

```
My todo                                      type: extension
  content             the file as you edited it, exactly as it would look in the repo
  extension:serves    @/plugins/todo/index.js
  └─ Base                                    type: extension-base
       content                   the repo file you started from
       extension:upstream-path   src/plugins/todo/index.tsx
       extension:upstream-build  the app version it came from
```

- **The text is stored as it is in the repo**, relative imports included. The October draft stored a rewritten form. The rewrite moves to compile time, which makes merging a plain text merge. It also means your change is an ordinary patch, so an agent can offer it back to the project as a PR.
- **The base has to be stored.** A deploy replaces the previous build's files, so the text can't be fetched later.
- One fork per file per workspace. Changing three files is three fork blocks under one page.
- The base is a block of its own because you'd want to open it and compare. The same `extension-base` shape serves #1427 (updates to shared extensions). That issue can use this merge too.
- These property names and type ids are frozen once shipped, so they go in `src/data/seedIdentityLedger.ts`.

Device-local state, never synced: the approval (§5), the compiled result, and a small index of which forks are ready for which build.

## 4. How the fork takes the original's place

The mechanism is the one already chosen for #1452: the page's import map sends `@/plugins/todo/index.js` to the fork, so every importer gets it. What changes is who pays.

**Today no built-in is reachable that way [measured].** The build links all plugins inside one 4.6 MB app chunk. The files at `src/plugins/**.js` only re-export from it, so the import map affects extensions and nothing else.

**The October draft would have unbundled plugins for everyone.** That was about 500 files, and it is 671 at startup now. The bundling exists because about 1,500 files cost about 0.5 s of an iPhone cold launch, so this would give back roughly 0.2 s on every phone, and more with each new plugin **[reasoned, assuming the cost is linear]**.

**Instead, the build ships plugins twice:**

| | Loads at startup | Used when |
|---|---|---|
| Bundled | core chunk + one chunk with all plugins | No fork is ready here. Nearly everyone |
| By file | core chunk + one module per plugin file (`plugin-modules/**`) | At least one fork is ready here |

Both share the same core chunk. In the by-file shape, the import map sends `@/plugins/` to `plugin-modules/`, plus one entry per fork.

What this needs:

- **Core must stop importing the plugin lists.** Five modules do today **[read]**: `context/repo.tsx`, `data/internals/initializeClientDatabase.ts`, `bootstrap/workspaceBootstrap.ts`, `extensions/AppRuntimeProvider.tsx`, and the settings plugin's `useToggleTree.ts`. The entry file passes the lists in instead. A build check fails if the core chunk contains plugin code.
- **One spelling for plugin imports in `plugin-modules/`**, `@/plugins/<name>/<file>.js`, lazy imports included, because import map keys match exactly.
- **npm packages need an import map entry**, so a fork gets the app's own copy. Plugin files import 28 package paths. React is done; PR #359 covers most of the rest, but leaves out `lucide-react` and `lodash-es` for size, and plugins use both (`lucide-react` in 78 places). Those two need entries limited to the names plugins use.
- **The by-file modules are cached only on devices with an approved fork.** If the set for this build isn't complete, the bundle loads. This keeps other devices from downloading about 690 extra files on every deploy, and keeps one page from mixing two builds.

### Startup

An inline script replaces the page's static import map and module script:

1. Read this workspace's fork index from `localStorage`. If it's empty, continue exactly as today. This is the common path and it waits for nothing.
2. Keep the forks that are switched on and were prepared for *this build's* version of their file.
3. Read their compiled output from IndexedDB, with a time limit. On a timeout, use the bundle.
4. Write the import map, then start the app.

**[measured]** Choosing the import map after an IndexedDB read, then loading modules through it, works in Chromium 159 and desktop WebKit 27.2, for static, cross-file and lazy imports. The original stays reachable at its own URL, which the check in §5 needs. **Not tested on an iPhone.**

**A fork that breaks startup costs one load.** The script sets a flag before starting and the app clears it on its first screen. If the flag is still set at the next launch, the forks are skipped and the notice says which ones. `?safeMode` skips them too.

**Preparing a fork happens after the app has painted**: fetch the shipped text, merge, compile, check, store, then offer "Reload to use your version". So the first load after an update that changed your file shows the built-in. A later step can prepare the fork before the update is applied, since the app already knows when one is waiting.

**Workspaces.** Forks belong to a workspace, like every extension. If the workspace that opens has different forks from the ones loaded, the page reloads before anything is written.

## 5. Approval

Per-device approval works as it does today: a fork syncs, and does nothing on a device until someone approves it there. Since October the app also shows updates as a diff (#1979). Four rules are specific to forks.

1. **The review shows what will run against the built-in this device ships.** The October draft compared a first approval with the stored base. The base is a synced block, so anyone who can edit the workspace could put bad code in both the base and the fork, and the review would show only a harmless line. The shipped file is the one text that can't be edited that way.
2. **The approval covers the fork's text, its base and the path it serves.** Changing any of them asks again. Until then the device keeps using the texts it approved.
3. **A clean merge onto a new build doesn't ask again.** Every line of it comes either from the text you approved or from the app itself, which you already run. This is one of the two decisions in §8.
4. **An unedited fork needs no approval**, because it is identical to the built-in and is never served.

An agent run can write a fork but can't approve one. The paired CLI can approve, by naming the hash of what it reviewed, as `enable-extension --hash` does now.

**The check before serving.** After approval, and again after each merge, the app loads the result once on its own and compares it with the original. It must export everything the original does and declare the same properties and types under the same keys and encodings. Otherwise the built-in stays, and settings says why.

## 6. What can't be forked at first

- **Core**, which stays bundled, and **the plugins that can't be switched off** (settings, keybindings, command palette, properties migration, workspace header, app intents). These are how you'd recover from a bad fork.
- **Files that decide how data is stored**: codecs, ids derived from content, local database schema, backfills. Two devices, one with the fork and one without, would write different data for the same thing.
- **Files that import raw text or a file list from the build.**

By a text search, that leaves roughly 610 of 681 plugin files **[measured, approximate]**. The build marks the exact set, and forking a marked file explains why it can't.

**The headless host runs the built-ins.** It loads only code named in its own config ([headless-extensions.md](headless-extensions.md) §4), so a synced fork never reaches it. If you fork something that reacts to edits, the host keeps the original behaviour, as does any device that hasn't approved the fork.

A fork has the same access the original had. This adds no sandbox (#1425).

## 7. Build order

**Slice 1: one fork, end to end, never silently stale.** Two PRs.

1. *Build.* Core stops importing the plugin lists. The build emits both shapes, plus each plugin's source text and a hash per file. No visible change. It ends with cold-launch numbers for both shapes on the iPhone.
2. *Fork.* `kmagent fork-plugin src/plugins/todo/index.tsx` creates the block and its base. The startup script, the review against the shipped file, the check and the crash flag. If the shipped file has changed since the base, the built-in loads and the app says so.

At the end you can dim your finished todos from a block, on every device you approve, and a stale fork is impossible. It also settles the two things this design assumes: that the startup script works on iOS, and that the by-file shape is fast enough there. If it isn't, the fallback is to group modules by plugin, or to keep one bundle whose plugin modules are looked up in a table a fork can override.

**Slice 2: keep up with the app.** The merge from §2, "Merge with agent" for conflicts, and preparing forks before an update is applied.

**Slice 3: do it from the app.** "Make my own version" on a plugin, the settings row ("modified", "use the original"), and the source tool that lets agent runs without a shell read a built-in (#1435). Slice 1's build already emits what the tool needs.

**Later:** "Change this…" from a block (#1432), offering your change back as a PR, and the same merge for shared extensions (#1427).

## 8. Decisions for Vlad

1. **When your change no longer fits, what should load?** Recommended: the built-in, with a notice. You lose your change until it's merged, but the app is always whole and current. The alternative keeps your last working version. Among files that changed within two months, about a third of old copies wouldn't start at all, and the rest would miss fixes.
2. **Should a clean merge run without asking again?** Recommended: yes. Asking each time is stricter, but the prompt would mostly show the app's own changes, and approving would become a reflex.

## 9. What changed from the October draft

| October draft (#1452) | Now | Why |
|---|---|---|
| Serve the fork at the original's module path | **Kept** | Still the only approach that reaches every importer. I count 111 plugin-to-plugin import pairs today; the draft counted 75 |
| Never update a fork automatically | Merge on each device, write nothing | The reason was a race between synced writes, and there is no synced write |
| Unbundle plugins for everyone | Only on devices using a fork | Plugin files grew from 514 to 689 in two months, and so did the startup cost |
| Store the file with rewritten imports | Store it as it is in the repo | Plain merges, and a change you can send back |
| Review a first approval against the stored base | Review against the shipped file | The base can be edited by anyone in the workspace |
| Forking approves the generated text | An unedited fork needs no approval | Approval now always follows a review |
| Seven PRs, forks load at the fourth | A working fork after two | |

**Already shipped since October:** diffs in the approval prompt (#1979), React served by the app itself, and installs that refuse to mix two builds. **New since October:** the headless host.
