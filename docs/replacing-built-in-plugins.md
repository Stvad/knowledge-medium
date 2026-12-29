# Your own version of a built-in plugin

> **Status:** Proposed. Design only, nothing built. Replaces the October draft in PR #1452, and answers #481. Last verified against code: 2026-12-29 (master `692a1528f81`).
> **[read]** means seen in the code, **[measured]** means run, and **[reasoned]** means inferred.

## 1. The short version

You take one file of a built-in plugin, edit it, and the app uses your version everywhere it used the original.

- **A fork is your edited copy of one plugin file, stored as a block.** On a device where you approved it, everything that uses the file gets the fork: the plugin list, other plugins, extensions.
- **What runs is the app's current file plus your change, not the copy you made.** The fork block keeps the text you started from. When an app update changes the built-in file, each device merges your change onto the new text. Fixes to the built-in reach you without your doing anything.
- **When your change no longer fits, the built-in loads and the app says so.** An agent or you merge it once, and it comes back. A fork never falls behind silently.
- **Only devices that use a fork pay for forking.** They run a second build of the app, made for this. Everyone else keeps today's.
- **It works in a trial.** A throwaway build ran the whole app with a forked Todo in place of the original (§4).

Worked example: you fork `src/plugins/todo/index.tsx` and delete `line-through` from one class string, so finished todos are only dimmed. Next week the checkbox in that file gets a fix. Your phone updates, merges, and shows the fixed checkbox with your dimming. If the release had instead rewritten the line you edited, you'd see the built-in Todo and a "your change to Todo needs merging" notice.

## 2. What happens when the built-in changes

### How often it happens

**[measured]** I took every non-test file under `src/plugins/` (example sources included) at three past dates and compared it with today's master.

| Copied | Files | Changed since | A frozen copy no longer links | A 1-line edit still merges | A 5-line edit still merges |
|---|---|---|---|---|---|
| 1 week ago (12-22) | 666 | 97 (15%) | 14 | 87% | 77% |
| 1 month ago (11-29) | 659 | 156 (24%) | 34 | 84% | 72% |
| 2 months ago (10-25) | 514 | 276 (54%) | 87 | 75% | 60% |

The last three columns are about the changed files only. "No longer links" means the old copy imports a name that is gone, or lacks an export that another file now needs, so the app would not start with it. The merge columns try an edit at five positions in each changed file. A few files were also deleted: 2, 3 and 6.

Three things follow:

1. **A frozen copy is not an option.** Within two months, half of all copies would be missing changes. Most of those (189 of 276) would still link, so nothing would show it.
2. **Merging usually works.** Multiplying the columns, a 5-line fork needs a person or an agent about 3% of the time after a week, 7% after a month and 22% after two months. Real edits cluster where the code is interesting, so expect somewhat worse.
3. **Merging also fixes linking.** A merged file carries today's imports and exports. No copy of an unchanged file had a link problem either.

### The rule

The fork block holds **yours** (its content) and **base** (the built-in text you started from, in a child block). The device has **shipped**, the text of that file in the build it is running. The device computes a three-way merge:

| Case | What loads |
|---|---|
| shipped is the same as base | Yours |
| shipped changed, and the merge is clean | shipped plus your change |
| The merge conflicts | The built-in, with "your change to Todo needs merging" |
| You haven't edited the fork yet | The built-in |
| The app now contains your change, so the result equals shipped | The built-in, with an offer to remove the fork |
| The base is from a newer app than this device runs | The built-in, with "update the app". No merge and no offer, since this device can't judge either |
| The file is gone, the base is missing, or two forks claim one file | The built-in, with a notice naming the blocks |

**The merge is computed on each device and never written to the graph.** The October draft said updates could never be automatic, because several devices would race to write the same synced change. That reason goes away when nothing is written. It also suits devices on different app versions, since each merges onto the file it actually has. In the old draft, one device updating the block would have handed newer source to a device still on the older app.

**It needs little machinery.** One three-way text merge (a small library, since the diff package we ship only compares two texts) and the shipped source, which slice 1 publishes anyway. Without it, every upstream change to the file would switch your version off until someone merged: about 15% of files a week, against about 3% with it.

**Resolving a conflict is the only write.** An agent run, or you, writes the merged text and moves the base to the version it was merged with, in one transaction. Other devices then see an ordinary "update available".

**A clean merge can still be wrong.** Two edits can touch different lines and disagree. The check (§5) and the startup guard (§4) catch crashes, not changed behaviour. Settings therefore shows when the file last changed under your fork, with a diff.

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
       extension:upstream-build  the app version it came from, with its timestamp, so builds can be ordered
```

- **The text is stored as it is in the repo**, relative imports included. The October draft stored a rewritten form. Imports are now resolved when the fork is compiled, using the paths the build recorded for that file. That makes merging a plain text merge. It also means your change is an ordinary patch, so an agent can offer it back to the project as a PR.
- **The base has to be stored.** A deploy replaces the previous build's files, so the text can't be fetched later.
- The ordinary extension loader skips blocks that have `extension:serves`. A fork replaces a module; it isn't a list of contributions.
- One fork per file per workspace. Changing three files is three fork blocks under one page.
- The base is a block of its own because you'd want to open it and compare. The same `extension-base` shape serves #1427 (updates to shared extensions). That issue can use this merge too.
- These property names and type ids are frozen once shipped, so they go in `src/data/seedIdentityLedger.ts`.

Device-local state, never synced: the approval with the exact texts it covers (§5), and the compiled result for the current build and compiler version. Both are kept per app address, so a PR preview on the same origin never affects the real app.

## 4. How the fork takes the original's place

**Today nothing can replace a built-in [measured].** The build links all plugins inside one 4.6 MB file. The per-module files at `src/plugins/**.js` only re-export from it, so remapping one reaches extensions and nothing else.

**The app is built a second time, with plugins kept replaceable.** It is the same source and the same build, plus one build step for files under `src/plugins/`. The step wraps each plugin file in a function and puts it in a table under its path, and plugin files get each other from the table:

```
table['@/plugins/todo/index.js'] = your fork, if this device has one ready
                                   otherwise the built-in
```

Every importer asks the table, so every importer gets the fork. The original isn't used, though it runs once per build for the check in §5. Everything still loads as one file.

**[measured]** I built this as a throwaway and ran it in headless Chromium:

| | Result |
|---|---|
| The whole app on the table | Starts and opens a workspace. 671 plugin files go through the table |
| Todo forked with a one-line style change | The todo renders with the changed style. An extension-style import of the module also works |
| A fork that throws while loading | The built-in is used instead, in the same startup |
| App file size | 5.5 MB instead of 4.6 MB (1.66 MB instead of 1.48 MB compressed) |
| Time to the login screen on a Mac | About 355 ms instead of 290 ms in Chromium, and about 430 ms instead of 390 ms in WebKit |

The trial is in [plugin-table-spike](plugin-table-spike/). **Not tested:** an iPhone, a fork compiled in the app itself, and the page switch below. In WebKit only the login screen was reached, with the normal build too.

### Choosing the build

- The second build sits in its own folder with its own page. Its import map points `@/` at its own files, so extensions share its modules.
- **The service worker decides which page to serve.** When a device has an approved fork, the app records that in IndexedDB, where the worker can read it. The worker then also caches the second build on each update, with the same check that refuses mixed builds, and serves its page once the set is complete. Nobody else's page, startup or downloads change.
- The second page reads the ready forks for the workspace being opened, hands them to the table, and starts the app. A forced reload bypasses the worker, so it always gives the plain app.

### When things go wrong

- **A fork fails while loading:** the table uses the built-in, in the same startup.
- **A fork breaks the app later:** a flag set before startup and cleared at the first screen marks the forks as suspended if the start never finished. They stay suspended until you turn them back on. The startup error screen gets "Start without my versions", since a home-screen app has no address bar for `?safeMode`.
- **An app update changed your file:** the merge and compile run after the app has painted, then it offers "Reload to use your version". Until then you see the built-in. Forks whose file didn't change keep working through updates.
- **The wrong workspace opened:** forks belong to a workspace, like every extension. If the workspace that opens isn't the one whose forks were loaded, the page reloads once, before anything is written. A one-time marker prevents a loop.

## 5. Approval

Per-device approval works as it does today: a fork syncs, and does nothing on a device until someone approves it there. The existing review dialog already shows a diff when given an original (`SourceReview`, #1979). These rules are specific to forks.

1. **The review shows what will run against the built-in this device ships.** The October draft compared a first approval with the stored base. The base is a synced block, so anyone who can edit the workspace could put bad code in both the base and the fork, and the review would show only a harmless line. The shipped file is the one text that can't be edited that way.
2. **The approval covers your change: the lines it adds to the built-in and the lines it removes.** It also keeps the fork's text, its base and its path, and the device goes on using those until a new version is approved. Today's approval record covers one text only, so forks need an extended one.
3. **A merge onto a new build doesn't ask again if your change is still the same lines.** If the merge would add or remove anything else, it asks. Checking only for a clean merge isn't enough: a doctored base can make a clean merge quietly drop a line the app has just added, such as a permission check. This is one of the two decisions in §8.
4. **Nothing to approve, no approval.** An unedited fork is never used, and a conflicting one can't be approved until it's merged.

An agent run can write a fork but can't approve one. The paired CLI can, by naming the hash of what it reviewed, as `enable-extension --hash` does now.

**The check.** The first time a fork is used on a build, the table runs the original beside it once and compares. The fork is dropped for the built-in, with the reason in settings, unless:

- it exports everything the original does, and everything it imports exists;
- it declares every property and type the original declares, with the same keys and encodings;
- anything it adds uses the fork's own namespace. A fork can't claim a `system:` key, because a later release that uses the key would read the fork's values as its own.

Forks that depend on each other need no special handling. If one is dropped, whatever it added is missing, so a fork that imports it is dropped too.

## 6. What can't be forked at first

- **Core.** Only plugin files go through the table.
- **The six plugins that can't be switched off**: settings, keybindings, command palette, properties migration, workspace header, app intents. You need them to recover from a bad fork.
- **Files that decide how data is stored**: codecs, derived ids, local database schema, backfills. A device with the fork and one without would write different data for the same thing. A fork can't add new ones either.
- **Files that use build-only syntax**: `import.meta.env`, raw text, file lists, or CSS imports. There are eight today.

By a text search, that leaves roughly 600 of 681 plugin files **[measured, approximate]**. The build marks the exact set, and forking a marked file explains why it can't.

A fork should be able to import anything core exports, which the second build has to expose **[reasoned]**; the trial only covered what the original file already imports. From npm packages it gets what built-in plugins already use, which matters mainly for icons: a new `lucide-react` icon needs an app change first.

**The headless host runs the built-ins.** It loads only code named in its own config ([headless-extensions.md](headless-extensions.md) §4), so a synced fork never reaches it. If you fork something that reacts to edits, the host keeps the original behaviour, as does any device that hasn't approved the fork.

**The dev server runs the built-ins too.** There you can edit the file itself.

A fork has the same access the original had. This adds no sandbox (#1425).

## 7. Build order

**Slice 1: one fork, end to end, never silently behind.** Three PRs.

1. *Second build.* The table step, the second page, and each plugin's source text with a hash per file. CI starts the second build and renders a test fork. A manual switch lets you open it on the iPhone and compare cold launches. **This is the go or no-go:** if it's too slow there, stop before building the rest.
2. *Serving.* The worker caches and serves the second build on devices that need it, plus the suspend flag and the workspace check.
3. *Fork.* `kmagent fork-plugin src/plugins/todo/index.tsx` creates the block and its base. The compile step, the review against the shipped file, and the check. If the shipped file has changed since the base, the built-in loads and the app says so.

At the end you can dim your finished todos from a block, on every device where you approve it.

**Slice 2: keep up with the app.** The merge from §2, "Merge with agent" for conflicts, and preparing forks while an update is waiting, so the built-in never flashes up first.

**Slice 3: do it from the app.** "Make my own version" on a plugin, a settings row ("modified", "use the original"), and the tool that lets agent runs without a shell read a built-in's source (#1435). Slice 1 already publishes what the tool needs. Where an ordinary extension could do the job, "Make my own version" should say so first.

**Later:** "Change this…" from a block (#1432), offering your change back as a PR, and the same merge for shared extensions (#1427).

## 8. Decisions for Vlad

1. **When your change no longer fits, what should load?** Recommended: the built-in, with a notice. You lose your change until it's merged, but the app is always whole and current. The alternative keeps your last working version. About a third of the files that changed within two months wouldn't link from an old copy, so it often couldn't run, and when it did it would miss fixes.
2. **Should your change carry over to a new app version without asking again?** Recommended: yes, as long as it adds and removes exactly the lines you approved. Asking each time is stricter, but the prompt would mostly repeat what you've already seen, and approving would become a reflex.

## 9. What changed from the October draft

| October draft (#1452) | Now | Why |
|---|---|---|
| The fork takes the original's module path, so every importer gets it | **Kept** | Nothing else reaches the 111 plugin-to-plugin import pairs |
| Done with the page's import map, and plugins split into separate files for everyone | A second build with a lookup table, only on devices using a fork | Splitting would have cost everyone startup time, and plugin files grew from 514 to 689 in two months. It also needed a second module graph sharing one core, dynamic import maps and entries for 30 npm paths |
| Never update a fork automatically | Merge on each device, write nothing | The reason was a race between synced writes, and there is no synced write |
| Store the file with rewritten imports | Store it as it is in the repo | Plain merges, and a change you can send back |
| Review a first approval against the stored base | Review against the shipped file | Anyone in the workspace can edit the base |
| Forking approves the generated text | An unedited fork needs no approval | Every approval now follows a review |

**Already shipped since October:** diffs in the approval prompt (#1979), React served by the app itself, and installs that refuse to mix two builds. **New since October:** the headless host.

**Considered and dropped:** unbundling plugins only on devices with a fork. The import map trick it relies on works in Chromium and WebKit, but it would load about 1,000 files at startup and need core and plugins separated in the build. If the second build proves too slow on the iPhone, this is not a faster fallback.
