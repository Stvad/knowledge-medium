#!/usr/bin/env node
/**
 * beads↔GitHub sync with the documented traps guarded (docs/beads.md;
 * memory reference_bd_github_sync_close_ordering):
 *
 * 1. A GitHub-side close (hand-close or a merged "Fixes #N") is CLOBBERED by
 *    the next sync — the still-open bead pushes over it and re-opens the
 *    issue. So GitHub-side closes are adopted into beads BEFORE syncing, and
 *    a failure to read or adopt ABORTS the run: proceeding with a partial
 *    view is exactly the clobber this step exists to prevent.
 * 2. A pull flattens bead priority to P2 when the issue lacks a priority::*
 *    machine label. A linked bead is never flattened — the pull is not handed
 *    one whose priority it would default (guard 5) — so this only concerns a
 *    bead the pull CREATES from a GitHub-filed issue: it takes the value its
 *    hand-applied labels spell (planPriorityFixes), and is pushed back.
 * 3. A closed bead's issue can still be open: reopened on GitHub alone, or
 *    minted open by a push whose follow-up close failed (GitHub's create call
 *    cannot set a state). The push does not carry the close while GitHub is
 *    the newer side, so after syncing, closed beads whose issue is open get
 *    the issue closed via gh. gh-closing is safe in exactly this direction because the
 *    bead is already closed: the states agree afterwards, so the next sync
 *    has nothing to revert.
 *    Note the deliberate asymmetry with (1): GitHub-side CLOSES are adopted
 *    (they come from PR merges), and a reopen on one side alone does not
 *    stick: step 1 re-closes an open bead whose issue is CLOSED, step 3
 *    re-closes the issue of a closed bead. Reopen BOTH before syncing:
 *    `bd reopen <id>` (+ `bd comments add` with the reason), then
 *    `gh issue reopen <N>`, then `pnpm bd:sync`.
 * 4. The pull applies a strictly OLDER GitHub copy over newer local rows —
 *    text edits, claims and closes alike — despite the documented
 *    prefer-newer default (#647). So a bead whose local row is newer than its
 *    issue is never handed to the pull (planPullSet): the push carries that
 *    direction, run BEFORE the pull (after close-adoption, so an un-adopted
 *    open bead cannot re-open its issue) over the beads planPrePullPush
 *    selects; a push that did not land holds back that bead's comment
 *    mirror (mirrorComments).
 *
 * 5. The pull re-applies a GitHub copy onto a bead and drops what GitHub does
 *    not carry back: the assignee (bd's push never sets one), the close date
 *    (the status write restamps it, and no bd verb can put it back), and a
 *    type the labels do not spell uniquely (#955). So the pull is never given
 *    such a bead. It runs BY IDENTIFIER (planPullSet + syncIssues) over the
 *    issues with no bead and the beads it would carry faithfully, which takes
 *    doPull's other branch: it fetches each issue by number, with no
 *    `last_sync` window, and never hydrates (bd's skip-locally-modified guard
 *    still applies). Both of a bulk pull's routes to a bead —
 *    the incremental window, and fetchPrelinkedIssues bypassing the
 *    skip-locally-modified guard for a row edited since the stamp — are
 *    therefore out of reach, and a withheld bead simply cannot be written.
 *
 *    That is what keeps the mirror BIDIRECTIONAL. A bulk pull cannot: bd
 *    stamps `last_sync` a second into the future at the end of every
 *    non-dry-run sync, a `--push-only` one included, so any pre-pull push
 *    leaves the following bulk pull an empty window — it would import nothing
 *    at all, new GitHub-filed issues included. Protecting a bead and importing
 *    an edit are the same window, and only a pull by identifier has neither.
 *
 *    A withheld bead is REPORTED, with the fields that also differ on GitHub:
 *    the bead's next push sends the local value over them, and nothing here
 *    can say which side was edited last.
 * 6. bd's sync leaves its writes out of any Dolt commit, so `bd dolt push`
 *    cannot carry them. Every sync is followed by a commit (syncIssues).
 * Accepted:
 *  - An issue closed or edited on GitHub DURING the sync window can be
 *    re-opened or overwritten by the in-flight push, which compares content
 *    against the issue, not timestamps, and was selected from a listing taken
 *    at the start of the run. A reopen is then the state every later fetch
 *    sees, so no later run re-adopts the close. Inherent to a push-based
 *    mirror; close the bead instead if it happens. The pull is planned on a
 *    read taken just before it, so of the local edits made during a run only
 *    one landing while bd's pull itself runs can be taken by it.
 *  - bd's push skips a bead whose content equals what bd last saw on the
 *    issue (its last push or pull), without fetching the issue — a clone-local
 *    cache no bd verb clears in embedded mode. So a GitHub edit not yet pulled,
 *    followed by a local touch that changes no pushed field, is neither
 *    imported nor overwritten: GitHub keeps its copy, reported each run as a
 *    push that did not land, until the bead's next pushed change overwrites it
 *    or a GitHub-side touch makes the pull take it; the bead's comments, and
 *    comments naming it, wait with it. Forcing the write through gh instead
 *    would make the wrapper a second implementation of bd's push mapping.
 *  - `bd label add`/`remove` do not move a bead's updated_at, so a label-only
 *    local edit goes to the pull. bd keeps it when that same cache shows
 *    GitHub's labels unchanged, and GitHub gets it with the bead's next change
 *    to another field. With no usable cache entry (a new clone, or an upgrade
 *    that changes the entry's format) the pull reverts it.
 *  - A local edit that was never pushed can lose to a later GitHub-side touch
 *    (a comment, a label, a cross-reference): once GitHub is the newer side
 *    the bead goes to the pull, and bd's guard stops covering the edit as
 *    soon as any sync — this wrapper's pre-pull push included — stamps
 *    `last_sync` past it. Direction is decided by timestamps, not by content
 *    against a last-synced base.
 *
 * Beyond the guards, the wrapper carries what bd's sync does not: bead
 * COMMENTS are mirrored onto their issues, one way and append-only
 * (mirrorComments), after the push and after the pull. GitHub-side comments
 * are never pulled into beads.
 *
 * Modes:
 *   node scripts/bd-github-sync.mjs               # full sync (manual / SessionEnd)
 *   node scripts/bd-github-sync.mjs --quiet       # only report when something changed
 *   node scripts/bd-github-sync.mjs --dry-run     # print plans, mutate nothing
 *   node scripts/bd-github-sync.mjs --hook-pre-pr # Claude Code PreToolUse(Bash) hook:
 *       fast-exits unless the command PUBLISHES text on GitHub (gh pr
 *       create/edit/comment/review/merge, gh issue create/edit/comment/close,
 *       gh release create/edit, gh api mutations, and `pnpm pr:reply`, this
 *       repo's review-reply command — matched only outside quoted text, so a
 *       commit message MENTIONING these does not trip it). A read publishes
 *       nothing, in a loop, a pipe or a substitution alike: each gh api call
 *       is judged by its own flags (apiCallPublishes). Published text is read back after publication by
 *       bd-publish-verify.mjs (PostToolUse), which echoes the real title of
 *       every #N it published — so this gate scans the raw command string
 *       and deliberately does NOT chase stdin/expansion/--recover bodies;
 *       that body-reading surface is FROZEN (#672 — decline coverage
 *       findings here). Bead ids (km-…) BLOCK (exit 2) with the km→#N substitution
 *       table, looked up but never MINTED — the detectors deliberately
 *       over-match, so a verb sitting in ordinary argv reads as a publish,
 *       and a mint there would create a public issue for a command that is
 *       about to be blocked and never runs. The block names `pnpm bd:sync`
 *       for an id with no issue yet. The #N echo-gate stays
 *       pre-publish for publishes the read-back does NOT cover, decided by
 *       a WHITELIST: one gh command with no shell operator in its skeleton
 *       (past a leading `cd <dir> &&`), aimed at this repo, whose verb and
 *       flags leave a fetchable URL in the output. Everything else is
 *       uncovered — so a spelling this gate
 *       fails to recognize costs an attested re-run instead of a silent
 *       gap, which is the whole reason for the direction. Uncovered
 *       publishes take ONE coarse rule (#683: B): readable command text
 *       gets the tables; text living OUTSIDE the command (file/payload
 *       flags, api @-references, expansion) blocks outright and the escapes
 *       attest — no body-file reading, no per-channel detection (which does
 *       not converge; decision record: #683). A body file another session
 *       could have written — in the shared /tmp/claude-<uid>/ outside this
 *       session's scratchpad, or older than the session — is refused
 *       whatever the command's shape, by its path and age alone, and no
 *       escape lifts that (staleBodyFiles). Plus git commit close keywords
 *       (commit text never becomes a GitHub object; the commit leg runs
 *       INDEPENDENTLY of the publish legs), and the merge COMMIT of a
 *       merged PR, read back post-merge by bd-publish-verify.
 *       Escape hatches: KM_ALLOW_BEAD_IDS=1 / KM_ISSUE_REFS_OK=1 prefixes. A
 *       number KM_ISSUE_REFS_OK=1 attested once passes later commands of the
 *       same session with its title as context (attestationMemo); a bead id
 *       is never attested.
 *       The FULL sync does not run here: even converged it costs several
 *       seconds (an issue listing and one tracker read) plus the lock,
 *       which is too slow to sit in front of every PR. SessionEnd and manual
 *       runs carry it. This mode writes NOTHING, so
 *       it needs no dry-run valve: it reads, and it blocks or allows.
 *
 * Every path no-ops silently when the beads DB is missing (a fresh clone, a
 * cloud session) — and no bd command runs before the DB's existence is
 * confirmed, because the FIRST bd command in a fresh clone creates an empty
 * DB that then refuses to pull. A checkout that HAS a DB but no runnable bd
 * or no gh token skips the sync too, and its run log records a failed run. The hook's bead-id block still fires without
 * a DB: an unmappable reference is worth blocking even where the sync can't
 * run.
 *
 * bd prints `Error:` and exits 0, sometimes on stderr — failure is detected
 * from both streams, never from the exit code alone.
 */

import { spawn, spawnSync } from 'node:child_process'
import { accessSync, appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isMainModule } from './is-main-module.mjs'
import { pidAlive } from './pid-alive.mjs'
import { shellCommandsWithDepth, shellSegmentsWithDepth, withoutLiteralHeredocs } from './shell-segments.mjs'

export const REPO = 'Stvad/knowledge-medium'
const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const REPO_PATTERN = escapeRegExp(REPO)

// ---------------------------------------------------------------------------
// Pure logic (unit-tested in bd-github-sync.test.ts)
// ---------------------------------------------------------------------------

// A DETECTOR shared by the gate, the verifier and the comment mirror, so a
// shape it misses is published unchecked by all three. It takes the shapes bd
// mints — the long form a GitHub import creates, a hash sized to the tracker
// (4 up to 8 characters, growing with it) with an optional wisp/mol/proto
// kind, and a child's `.N` suffixes — whole, and nothing a hyphen continues:
// no id has a hyphenated suffix, so `km-<id>-body.md` or `km-agent-dispatch`
// is a file or bin name. A plain word bd could mint as a hash (`km-vendor`)
// still matches. Only a branch under an agent prefix (`claude/km-…`,
// `codex/km-…`) is excluded: it names the branch, not a bead.
export const BEAD_ID = /(?<![\w-])(?<!\b(?:claude|codex)\/)km-(?:\d{13}-\d+-[0-9a-f]{8}|(?:(?:wisp|mol|proto)-)?[a-z0-9]{4,8})(?:\.\d+)*(?!\w|-\w|\.\d)/g

/** Unique bead ids referenced in a blob of text, in first-seen order. */
export const extractBeadIds = text => [...new Set(text.match(BEAD_ID) ?? [])]

// A PR's head and base branches are its address, not text it publishes, so
// their values leave the command text the gate scans — only for a flag that
// starts its own word. Quoted spans match first and come back whole, so a
// flag spelled inside a body is still body text, and one glued into a value
// (`--body=--head=…`, `body=--head=…`) is not a flag at all. Removing text from
// the scan is an allow: it under-matches.
const BRANCH_FLAG_VALUE = /'[^']*'|"(?:\\.|[^"\\])*"|((?<=^|\s)(?:--head|--base)(?:=|\s+)|(?<=^|\s)-[HB](?:=|\s+)?)(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'";&|<>()]+)/g
const withoutBranchValues = cmd => cmd.replace(BRANCH_FLAG_VALUE, (m, flag) => flag ?? m)

// gh must sit in COMMAND position — matching it anywhere in the text lets a
// commit message that merely mentions "gh pr comment" trip the gate and mint
// issues as a side effect of a local command. Position alone is not enough:
// quoted prose can contain `;`/newlines that fake a segment start, so the
// positional regexes run against a SKELETON of the command with quoted spans
// removed. ONE left-to-right pass decides span ownership — the shell's rule
// for balanced input; sequential per-quote passes let an apostrophe inside
// one double-quoted arg pair with one in a later arg and swallow a genuine
// publish between them. Single-quoted text never executes and is dropped;
// command substitutions DO execute, even inside double quotes, so their
// bodies are lifted out as segments of their own; double-quoted remainders
// blank. Heredoc bodies are left in place — an ACCEPTED false-positive
// surface: a heredoc line that starts with a publish verb fakes command
// position and blocks, and the escape hatch covers it; parsing heredocs is
// more surface than this guard warrants. (Commands arrive from the Bash
// tool, so quotes are balanced; this is a guard, not a shell parser.)
// The predicates below each re-derive the same whole-command views, several
// times per hook call; remembering the last input keeps that linear.
const lastCall = fn => {
  let last
  return cmd => {
    if (last?.cmd !== cmd) last = { cmd, value: fn(cmd) }
    return last.value
  }
}
// The command's own skeleton (`main`) and the bodies lifted out of it.
const skeletonParts = lastCall(cmd => {
  const lifted = []
  const liftSubstitutions = span => {
    for (const m of span.matchAll(/\$\(([^)]*)\)/g)) lifted.push(m[1])
    for (const m of span.matchAll(/`([^`]*)`/g)) lifted.push(m[1])
  }
  // Comments are part of the SAME pass as quotes and substitutions, not a
  // sweep after it. `\\.` consumes an escaped character as one atom, so the
  // space in `printf x \\ #literal` is spoken for and the `#` after it is an
  // argument rather than a comment — a following `; gh …` then survives. A
  // second pass cannot see that, which is how the sweep this replaces
  // deleted a real publish.
  const skeleton = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\$\(([^)]*)\)|`([^`]*)`|\\.|(?:^|\s)#[^\n]*/g, (m, dollarBody, tickBody) => {
    if (m.startsWith('\\')) return m
    // Only the comment alternative can start with `#` or whitespace — every
    // other one starts with its own delimiter — so the first character is an
    // exact dispatch. A leading space belongs to the argument before it.
    if (m.startsWith('#')) return ''
    if (/^\s/.test(m)) return m[0]
    if (dollarBody !== undefined) {
      lifted.push(dollarBody)
      return '$()'
    }
    if (tickBody !== undefined) {
      lifted.push(tickBody)
      return '``'
    }
    if (m.startsWith('"')) {
      liftSubstitutions(m)
      return '""'
    }
    return "''"
  })
  return { main: skeleton, lifted }
})
const commandSkeleton = lastCall(cmd => {
  const { main, lifted } = skeletonParts(cmd)
  return [main, ...lifted].join('\n')
})

// The DETECTORS below scan the skeleton for their verb wherever it occurs.
// They deliberately do NOT require it to sit at a recognized command
// position, because that test could only be written as a list — of
// separators, of control keywords, of wrapper commands (env, xargs, timeout,
// sudo, …) — and the failure mode of an incomplete list here is the worst one
// available: an indented, `\`-continued or unlisted-wrapper `gh` matched
// nothing, so the gate fast-exited AND the read-back skipped it, leaving the
// publish examined by neither. Over-matching a detector costs one echo round.
//
// What kept prose out was never the position test but commandSkeleton, which
// blanks quoted spans: `git commit -m "gh pr merge was the fix"` has no verb
// left to find. Heredoc bodies do survive into the skeleton, so a heredoc
// line CAN trip a detector — an accepted false positive (see
// commandSkeleton), and the reason the ESCAPES anchor differently below.
// Global options (-R/--repo, --hostname) may sit between `gh` and the
// subcommand, same shape as git's (the value-optional branch over-matches
// harmlessly).
const GLOBAL_OPTS = String.raw`(?:-\S+\s+(?:[^-\s]\S*\s+)?)*`
// The prefix every gh matcher shares, spelled once: a fix to it cannot land
// on one matcher and miss the others.
const GH = String.raw`(?:\S*\/)?\bgh\s+` + GLOBAL_OPTS
const GH_PUBLISH = new RegExp(
  GH +
    String.raw`(?:pr\s+(?:create|new|edit|comment|review|merge|close|reopen)|issue\s+(?:create|new|edit|comment|close|reopen)|release\s+(?:create|new|edit))\b`,
  'm',
)

/** Does this shell command publish PR/issue/release text on GitHub? */
export const matchesPrCommand = cmd => GH_PUBLISH.test(commandSkeleton(cmd))

// The repo's own review-reply publisher, scripts/pr-reply.mjs: one command
// that posts a body file and prints the reply's URL, so the read-back covers
// it like a single gh publish. Its gh call runs in a child process no hook
// sees, so this detector is the only way either hook learns of the publish.
// It reads real command segments, where quotes are already removed, so every
// spelling of the invocation counts: the script name after any package
// manager (`pnpm "pr:reply"`, `npm run pr:reply`), the file after any
// runner, or the file as the command itself. Naming the file to a reader
// (`sed`, `cat`, `git log`) is not an invocation. What it still misses is
// caught by the script, which refuses bead ids itself.
const PACKAGE_MANAGER = /(?:^|\/)(?:pnpm|npm|yarn|bun|npx)$/
// Interpreters that execute the file; a tool that merely takes it as an
// argument (a linter, a test runner, launched through npx or pnpm) does not.
const SCRIPT_RUNNER = /(?:^|\/)(?:node|bun|deno|tsx)$/
const REPLY_FILE = /(?:^|\/)pr-reply\.mjs$/
// Where the reply's own arguments start in a command's tokens, or -1 when the
// command does not invoke it.
const replyArgsAt = tokens => {
  let afterManager = false
  let afterRunner = false
  for (const [i, t] of tokens.entries()) {
    if ((t === 'pr:reply' && afterManager) || (REPLY_FILE.test(t) && (i === 0 || afterRunner))) return i + 1
    afterManager ||= PACKAGE_MANAGER.test(t)
    afterRunner ||= SCRIPT_RUNNER.test(t)
  }
  return -1
}
const invokesReply = tokens => replyArgsAt(tokens) !== -1
const matchesReplyCommand = cmd => shellCommandsWithDepth(cmd).some(s => !s.heredoc && invokesReply(s.tokens))
// Publishers other than `gh api`, whose output names the object they made.
export const matchesCliPublish = cmd => matchesPrCommand(cmd) || matchesReplyCommand(cmd)

// `gh api` mutations (explicit -X/--method POST|PATCH|PUT, or field/input
// flags, which make gh default to POST) — the channel review replies actually
// go out through, which the publish matcher above cannot see. No endpoint
// filter: the post-publish verifier's URL extraction is the real filter, and
// a mutation aimed at a text-free endpoint just yields no target. Reads stay
// out so the verifier does not fetch-and-echo after every read.
//
// Each call is judged by its OWN argv words (shellCommandsWithDepth keeps a
// call whole across a substitution), so a read stays a read in a loop, a pipe
// or a substitution, beside a redirect, and beside another call's flags.
// Heredoc data is read as calls too: `bash <<EOF` runs it.
const GH_COMMAND = /(?:^|\/)gh$/
// The argv of the api call `gh` opens at tokens[i], or null. gh takes `api`'s
// own flags ahead of the word `api` as well (`gh -X POST -f body=… api …`), so
// they are the call's too, in argv order.
const apiArgsAt = (tokens, i) => {
  if (!GH_COMMAND.test(tokens[i])) return null
  let j = i + 1
  while (tokens[j]?.startsWith('-')) j += waitsForValue(tokens[j]) ? 2 : 1
  return tokens[j] === 'api' ? [...tokens.slice(i + 1, j), ...tokens.slice(j + 1)] : null
}
const ghApiCalls = lastCall(cmd =>
  shellCommandsWithDepth(cmd).flatMap(({ tokens }) =>
    tokens.flatMap((_, i) => {
      const args = apiArgsAt(tokens, i)
      return args ? [args] : []
    }),
  ),
)
// gh api's flags (its --help is the table): `-i` the one boolean shorthand,
// the rest taking a value.
const API_BOOLEAN_SHORT = new Set(['i'])
const API_VALUE_SHORT = new Set(['X', 'H', 'f', 'F', 'q', 't', 'p'])
const API_VALUE_LONG = new Set(['--method', '--header', '--raw-field', '--field', '--jq', '--template', '--input', '--preview', '--hostname', '--cache'])
// Whether pflag takes the NEXT word as this one's value: a value flag with
// nothing attached, alone or ending a short cluster (`-iF`).
const waitsForValue = t =>
  t.startsWith('--') ? API_VALUE_LONG.has(t) : /^-[a-zA-Z]+$/.test(t) && API_VALUE_SHORT.has(t.at(-1)) && [...t.slice(1, -1)].every(c => API_BOOLEAN_SHORT.has(c))
/**
 * A gh api call's argv as pflag reads it, so every check below sees one
 * spelling: a short cluster (`-iFbody=x`) and an attached or `=` value
 * (`-F=query=@x`, `--field=body=x`) come apart into a flag and its value. Each
 * word is a flag, a flag's value, the endpoint (the first positional) or an
 * extra positional; a flag this table does not know is kept whole.
 * Redirections are already gone: the segmenter drops them with their targets.
 */
const parseCall = args => {
  const call = []
  let endpoint = false
  for (let i = 0; i < args.length; i++) {
    const t = args[i]
    if (!t.startsWith('-') || t === '-') {
      call.push({ word: t, role: endpoint ? 'extra' : 'endpoint' })
      endpoint = true
      continue
    }
    const eq = t.indexOf('=')
    const long = t.startsWith('--') && API_VALUE_LONG.has(eq === -1 ? t : t.slice(0, eq))
    let k = 1
    while (!long && API_BOOLEAN_SHORT.has(t[k])) call.push({ word: `-${t[k++]}`, role: 'flag' })
    if (!long && k === t.length) continue
    if (!long && !API_VALUE_SHORT.has(t[k])) {
      call.push({ word: k === 1 ? t : `-${t.slice(k)}`, role: 'flag' })
      continue
    }
    const flag = long ? (eq === -1 ? t : t.slice(0, eq)) : `-${t[k]}`
    const attached = long ? (eq === -1 ? '' : t.slice(eq + 1)) : t.slice(k + 1).replace(/^=/, '')
    call.push({ word: flag, role: 'flag' })
    if (attached) call.push({ word: attached, role: 'value' })
    else if (i + 1 < args.length) call.push({ word: args[++i], role: 'value' })
  }
  return call
}
// An expansion may fill a VALUE — a flag's value, the endpoint past its first
// character (`issues/$n`) — and nothing else: in a word of its own, or one it
// starts or completes (`-"$flag"`), it can expand to flags. Unquoted, a
// value's expansion could still word-split into flags. Accepted: that takes a
// variable holding flag text, and requiring quotes would gate the loop reads
// (`comments/$id`).
const expansionMayAddFlags = call =>
  call.some(({ word, role }) => word.includes('$') && !(role === 'value' || (role === 'endpoint' && !word.startsWith('$'))))
// Brace expansion makes words of its own, each beginning with the text ahead
// of the first brace. So a word with a list adds flags wherever it stands
// when it holds a `-` and starts with one (`-{F,i}body=x`), with a brace
// (`{,}-i`, `{{,}-F,z}`), or with an expansion that can be empty
// (`${x}{,-XPOST}`); a jq filter (`.[] | {id, path}`) starts with text of its
// own. A `$` counts as a `-`: it is where the reader left an expansion or an
// escape it does not decode (`$'\x2d'` is `-`).
const BRACE_EXPANSION = /\{.*(?:,|\.\.).*\}/s
const braceMakesFlag = word => BRACE_EXPANSION.test(word) && /^[-{$]/.test(word) && /[-$]/.test(word)
// gh keeps the LAST -X/--method — measured against the installed gh: `-X POST
// -X GET /rate_limit` answers as a GET, and the reverse order 404s as a POST.
// Another flag's value (`--template --method=GET`) is text. An explicit GET
// sends its fields as query parameters and publishes nothing.
const methodOf = call => {
  let method
  call.forEach(({ word, role }, i) => {
    if (role === 'flag' && (word === '-X' || word === '--method')) method = (call[i + 1]?.role === 'value' ? call[i + 1].word : '').toUpperCase()
  })
  return method
}
// A field or --input makes gh send a body, and default to POST to do it.
const BODY_FLAGS = ['-f', '-F', '--field', '--raw-field', '--input']
// A graphql document the gate cannot read: from a file or stdin (`@…`), or an
// expansion — and any document --input sends.
const UNREAD_QUERY = /^query=[@$]/
// The operation keyword is looked for in the call's argv words as the shell
// builds them — quotes removed, escapes and line continuations applied — so no
// shell spelling that splits it (`'mut''ation'`, `mu\tation`, a
// backslash-newline) reads as a read. Any occurrence counts, a `$mutation`
// variable or a search string included: misreading a read as a write costs one
// attested re-run, and telling the keyword's position apart after shell
// unquoting is parsing this avoids.
const MUTATION = /\bmutation\b/
/**
 * Whether one gh api call can publish text: when an expansion can add flags
 * to it; else, for graphql, through a `mutation` in a document the gate can
 * read; and for REST through a writing method — an expanded one included —
 * or, absent one, a body.
 */
const apiCallPublishes = args => {
  const call = parseCall(args)
  if (expansionMayAddFlags(call) || call.some(w => braceMakesFlag(w.word))) return true
  const flags = new Set(call.filter(w => w.role === 'flag').map(w => w.word))
  if (call.find(w => w.role === 'endpoint')?.word === 'graphql')
    return MUTATION.test(call.map(w => w.word).join(' ')) || flags.has('--input') || call.some(w => w.role === 'value' && UNREAD_QUERY.test(w.word))
  const method = methodOf(call)
  if (method === 'GET' || method === 'HEAD') return false
  return ['POST', 'PATCH', 'PUT'].includes(method) || Boolean(method?.includes('$')) || BODY_FLAGS.some(f => flags.has(f))
}

// The detectors' skeleton sees every `gh … api` there is, comments and quotes
// handled in one pass; the call reader can still misread a quoting it does
// not know and swallow a call whole. A call the skeleton sees that no examined
// call accounts for is unread, so the command counts as a publish. Defence in
// depth: the reader handles the quotings it is known to have missed (`#`
// comments, `$'…'`); this catches the next one. Totals, not positions: a call
// only the reader sees (a quoted `"gh"` word) could mask a swallowed one,
// which takes two misreadings in one command; strict matching would block
// heredoc notes whose quoted prose mentions a call. A quoted-delimiter
// heredoc's data is left out of the count: the shell never runs it, and the
// skeleton would read its markdown backticks as substitutions.
const GH_API_CALL = new RegExp(GH + String.raw`api\s`, 'gm')
export const matchesApiPublish = cmd => {
  const calls = ghApiCalls(cmd)
  return calls.length < (commandSkeleton(withoutLiteralHeredocs(cmd)).match(GH_API_CALL)?.length ?? 0) || calls.some(apiCallPublishes)
}

/**
 * Which target kinds this command's CLI publish verbs can have produced.
 * Bounds the post-publish verifier's surface: the Bash tool merges the whole
 * invocation's output, so a compound command can print URLs of objects it
 * never touched — a kind no verb here produces must not even be fetched.
 * (gh api mutations are not consulted: their output names the exact object.)
 */
export const publishableKinds = cmd => {
  const sk = commandSkeleton(cmd)
  const kinds = new Set()
  if (/\bpr\s+(?:create|new|edit|merge)\b/.test(sk)) kinds.add('pr')
  if (/\bpr\s+(?:close|reopen)\b/.test(sk)) kinds.add('pr').add('comment')
  if (/\bissue\s+(?:create|new|edit)\b/.test(sk)) kinds.add('issue')
  if (/\bissue\s+(?:close|reopen)\b/.test(sk)) kinds.add('issue').add('comment')
  if (/\b(?:pr|issue)\s+comment\b/.test(sk)) kinds.add('comment')
  if (/\bpr\s+review\b/.test(sk)) kinds.add('review').add('review-comment')
  if (/\brelease\s+(?:create|new|edit)\b/.test(sk)) kinds.add('release')
  if (matchesReplyCommand(cmd)) kinds.add('review-comment')
  return kinds
}

// Commit messages become public and their close keywords act when the commit
// reaches the default branch, so `git commit` gets the narrow leg of the
// reference gate: close-keyword refs only, scanned from the raw command
// (the message lives inside quotes the skeleton blanks). Plain mentions and
// ordinary commits pass untouched — zero subprocesses.
// Git global options (-C <path>, -c k=v, --git-dir=…) may sit between `git`
// and the subcommand; the value-optional branch over-matches harmlessly —
// a false positive only costs a zero-subprocess keyword scan.
const GIT_COMMIT = new RegExp(String.raw`(?:\S*\/)?\bgit\s+` + GLOBAL_OPTS + String.raw`commit\b`, 'm')
export const matchesCommitCommand = cmd => GIT_COMMIT.test(commandSkeleton(cmd))

// Wrappers and assignments that can precede the real verb. BARE words only —
// a wrapper carrying options is not skipped past, because its options decide
// whether it execs at all: `command -v git commit -F x` PRINTS a description
// and runs nothing, while `env -u FOO git commit -F x` does run. Telling
// those apart needs a per-flag arity and mode table for every wrapper, which
// would have to be complete to be correct. Stopping at the first option
// instead fails the safe way for a check that authorizes a FILE READ: the
// `-v` form is refused, and the `env` form is an accepted under-match whose
// only cost is that one message file goes unscanned (the raw command is
// checked either way).
const VERB_PREFIX = new Set(['command', 'env', 'nohup', 'time', 'xargs'])
// git's global options that take a separate value, which would otherwise be
// mistaken for the subcommand.
const GIT_OPT_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])
const isGitCommitSegment = tokens => {
  let i = 0
  while (i < tokens.length && (/^[A-Za-z_]\w*=/.test(tokens[i]) || VERB_PREFIX.has(tokens[i]))) i++
  if (!/(?:^|\/)git$/.test(tokens[i] ?? '')) return false
  for (let j = i + 1; j < tokens.length; j++) {
    if (tokens[j] === 'commit') return true
    if (!tokens[j].startsWith('-')) return false
    if (GIT_OPT_WITH_VALUE.has(tokens[j])) j++
  }
  return false
}

/**
 * Is `git commit` in an actual command position? The detectors above
 * deliberately over-match, because over-matching a DETECTOR costs one echo
 * round — but the commit leg is the one place a match opens a FILE named in
 * argv, and `printf '%s\n' git commit -F .env` is not a commit. So the file
 * read gets evidence the scan does not need: real segmentation, which also
 * keeps a heredoc body from passing for a command position.
 *
 * Under-matching here costs only the file scan — the raw command is scanned
 * for close keywords either way — so this stays a plain verb check rather
 * than growing a vocabulary of every way a shell can reach git.
 *
 * ACCEPTED, not overlooked: a wrapper carrying ANY option — `env -u FOO git
 * commit -F msg.txt`, `xargs -n1 git commit -F msg.txt` — leaves that message
 * file unscanned, because the skip stops at the first option (see
 * VERB_PREFIX for why it must). Declined 2026-08-21; the command's own text
 * is still checked, and the alternative is a per-wrapper flag table that
 * would have to be COMPLETE to be correct.
 */
export const commitsInCommandPosition = cmd =>
  shellSegmentsWithDepth(cmd).some(s => !s.heredoc && isGitCommitSegment(s.tokens))

// There is deliberately NO foreign-repo (-R/--repo) shortcut: three review
// rounds each found a way to make its target parse lie (quoted values,
// expansions, multi-segment payloads), and every miss switched the gate OFF.
// A publish aimed at another repo simply runs the gate against this repo's
// issue space — its refs come back not-found and the escape hatch covers the
// (essentially unused) case. A never-exercised convenience is not worth a
// recurring bypass surface. THIS_REPO_TARGET (below) parses a target the other
// way round: naming this repository decides only coverage, so a misread there
// costs a reported unkept claim, never a gate switched off.

// The verbs whose output names no URL the read-back could fetch: `gh pr
// merge` text lands in the merge commit, and review/close/reopen print
// `repo#N`, never a link to the review or the -c comment. gh's verb table
// is closed and documented, which is what makes listing it sound where
// listing shell syntax is not. Their file-fed bodies are NOT read — the
// coarse rule blocks those until both escapes attest.
// Comment-less closes pass for free — no refs in the text, nothing to echo.
const GH_UNVERIFIABLE = new RegExp(
  GH + String.raw`(?:pr\s+(?:merge|review|close|reopen)|issue\s+(?:close|reopen))\b`,
  'm',
)
export const matchesUnverifiableCommand = cmd => GH_UNVERIFIABLE.test(commandSkeleton(cmd))

// Expansion is checked against the command with only SINGLE-quoted spans
// blanked, which is the exact set the shell never expands. The full skeleton
// is the wrong string here — it blanks double-quoted spans too, so a real
// `--body "$(cat notes.md)"` would read as operator-free — and the raw
// command is equally wrong in the other direction, since a literal `$5` or a
// markdown code span in a single-quoted body is text, not an argument.
const EXPANSION = /[$`]/
// ONE left-to-right pass, like commandSkeleton and for the same reason: a
// naive single-quote sweep lets an apostrophe inside one double-quoted
// argument pair with one in a later argument and swallow everything between
// them — including a real expansion. Double-quoted spans are matched so they
// claim their own apostrophes, and returned verbatim, since the shell DOES
// expand inside them.
const expandable = cmd => cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, m => (m.startsWith("'") ? "''" : m))
// The two above are only ever correct together, so only the pair has a name.
// Testing EXPANSION against the raw command or against the full skeleton are
// both wrong (see above), and both spellings have had to be corrected by hand
// at a call site; there is now no call site to get wrong.
const hasExpansion = cmd => EXPANSION.test(expandable(cmd))
// Every shell operator — pipes, redirects, substitutions, separators,
// multi-line — ends in one character class, so there is no per-operator
// spelling to keep complete and no positional heuristic to defeat. The
// longer alternatives ahead of it only group what the block message names.
// `!` is bash's status-negating reserved word, not punctuation: under it the
// tool's success/failure — and so which post-hook event fires — is INVERTED,
// which is the one thing the read-back reasons from that it cannot check.
// Tested on the skeleton, so an exclamation mark in a quoted body is blanked
// and costs nothing.
const SHELL_OPERATOR = /\$\(\)|``|\$\{[^}$]*\}|\$\w+|<<-?|(?<!\d)\d*>>?(?:&\d*-?)?|&>>?|\|\||&&|[|;&<>$`\n!]/g
const operatorName = t => {
  if (t === '\n') return 'a second command line'
  const kind = /^[$`]/.test(t) ? 'expansion' : t.startsWith('<<') ? 'heredoc' : /[<>]/.test(t) ? 'redirect' : t === '|' ? 'pipe' : t === '!' ? 'negation' : 'separator'
  return `the ${kind} \`${t === '$()' || t === '$(' ? '$(…)' : t === '``' ? '`…`' : t}\``
}
// The shell syntax that takes a command out of the covered shape, named, or
// none. Operators come off the command's own skeleton, where a substitution
// shows as its placeholder; an expansion inside double quotes, which the
// skeleton blanks, off the text the shell expands.
const shellSyntaxIn = cmd => {
  const tokens = [...new Set(skeletonParts(cmd).main.match(SHELL_OPERATOR) ?? [])]
  if (!tokens.some(t => /^[$`]/.test(t)) && hasExpansion(cmd)) tokens.push(expandable(cmd).match(/\$\(|\$\{[^}]*\}|\$\w+|[$`]/)[0])
  return tokens.map(operatorName)
}
// Repository or host selection away from this one, by flag or by
// environment. The read-back's URL pattern is pinned to this repo on
// github.com, so a foreign publish has no post-check at all. No separator
// required: gh takes -Rowner/repo.
const FOREIGN_TARGET = /(?<![\w-])(?:-R|--repo|--hostname)|\bGH_(?:REPO|HOST)=/
// This repository named explicitly, in any spelling gh accepts, selects
// nothing foreign, so it is removed before FOREIGN_TARGET looks. A misread
// can only claim coverage for a publish that went elsewhere, and the
// read-back reports a claim it could not keep.
const SAME_REPO = String.raw`(?:(?:https?:\/\/)?github\.com\/)?${REPO_PATTERN}`
const THIS_REPO_TARGET = new RegExp(
  String.raw`(?:(?<![\w-])(?:-R|--repo)(?:=|\s+)?|\bGH_REPO=)(?:'${SAME_REPO}'|"${SAME_REPO}"|${SAME_REPO})(?=$|[\s;&|<>()])`,
  'gi',
)
// A leading `cd <dir> &&` only moves where the command runs: a cd that fails
// runs nothing after it, and a cd prints nothing. The directory must be
// literal; an expanded one is text this gate cannot see. A cd into another
// repository's checkout publishes there, like a session already sitting in
// one: accepted, since the read-back finds no URL of this repo and reports
// the claim it could not keep.
const CD_PREFIX = /^\s*cd\s+('[^']*'|"[^"$`\\]*"|[^\s'"$`\\;&|<>()!#]+)\s*&&\s*/
const withoutCdPrefix = cmd => cmd.replace(CD_PREFIX, '')
const cdPrefixDir = cmd => CD_PREFIX.exec(cmd)?.[1].replace(/^(['"])(.*)\1$/s, '$2')
// Flags that leave no fetchable object in the output. `-t` is --template's
// short form; consulted only for `gh api`, where it formats the response,
// never for `gh pr create -t <title>`.
const OPAQUE_OUTPUT = /(?<![\w-])(?:--(?:silent|jq|template)\b|-[tq])/
// The api's graphql endpoint answers with no object URL to read back.
const GRAPHQL = /\bgraphql\b/

// The coarse rule's signals of text living outside the command, besides
// expansion: any *file long flag (body-file, file, notes-file, …),
// --template, --input, -F/-T (matched bare — the CLI accepts ATTACHED values
// like -Fmsgfile) and an @-reference. Tested command-wide, never by command
// kind: splitting them by kind is what let a compound mixing api with CLI
// read the wrong signal. Owned here for the coarse rule and the graphql
// recognizer below. Tilde, glob and brace expansion are not counted: markdown
// in a heredoc beside a publish reads as globs, and #672 declines expansion
// coverage.
const OUTSIDE_TEXT = /(?<![\w-])--(?:[a-z-]*file|input|template)\b|@|(?<![\w-])-[FT]/

// A graphql call keeps its document, and so everything it can publish, in the
// command. graphqlResidue takes a WHOLE invocation whose graphql calls are its
// only gh commands and removes the parts of them that carry nothing from
// outside the command; when nothing outside is left in what remains, a
// document the gate can read speaks for all of it. It is an ALLOW: it
// recognizes a shape positively, and anything else falls back to the coarse
// rule on the whole command.
//
// Every `gh` word in the raw text must open a recognized graphql call. Counted
// broadly — quoted, continued or unusually spaced spellings the publish
// detectors miss all count — so the recognizer cannot vouch for a command
// holding a gh call it did not examine.
const GH_WORD = /(?<![\w.-])gh(?![\w.-])/g
const GH_GRAPHQL_CALL = new RegExp(GH + String.raw`api\s+graphql(?![\w-])`, 'gm')
// The pieces of a graphql invocation that carry nothing from outside the
// command, removed from the RAW text before the leftover is checked, so a
// flag or file marker inside quotes still reaches OUTSIDE_TEXT the way it
// reaches gh:
//  - a field whose whole value is inline: a literal, quoted or bare, or a
//    typed `-F name=value`. A value starting with `@` stays in place, in any
//    quoting: on -F it is a file or stdin (`@path`, `@-`); on -f it is a
//    literal, over-blocked by the same rule rather than split by flag.
//  - a --jq filter in quotes, whose `@sh` or `@csv` is a jq format, not a
//    file. A bare one (`--jq @sh`) is not recognized and over-blocks.
const FIELD_FLAG = String.raw`(?<![\w-])(?:-[fF]|--(?:raw-)?field)(?:=|\s+)?`
const FIELD_NAME = String.raw`[A-Za-z_][\w.[\]-]*`
const SINGLE_QUOTED_LITERAL = String.raw`'(?!@)[^']*'`
const DOUBLE_QUOTED_LITERAL = String.raw`"(?!@)[^"$\`\\]*"`
const INLINE_FIELD = new RegExp(
  FIELD_FLAG +
    String.raw`(?:${FIELD_NAME}=(?:${SINGLE_QUOTED_LITERAL}|${DOUBLE_QUOTED_LITERAL}|(?![@'"\\])[^\s'"$\`;&|<>()]*)|'${FIELD_NAME}=(?!@)[^']*'|"${FIELD_NAME}=(?!@)[^"$\`\\]*")(?=[\s;&|)]|$)`,
  'g',
)
const JQ_FILTER = /(?<![\w-])(?:--jq|-q)(?:=|\s+)(?:'[^']*'|"[^"$`\\]*")/g
// GraphQL's own scalars that cannot hold prose: an ID is a node id GitHub
// validates, the rest are numbers and flags. String, custom scalars (URI,
// HTML, …) and input objects can all carry text.
const NON_TEXT_SCALARS = new Set(['ID', 'Int', 'Float', 'Boolean'])
// Only a bare scalar type is read. A list (`[ID!]`) stays unrecognized, which
// keeps the allow narrow at the cost of a list-typed variable's expansion.
const VARIABLE_DECLARATION = /\$(\w+)\s*:\s*(\w+)/g
// Declarations are read from the documents as GraphQL reads them — the argv
// words the shell builds, with GraphQL's ignored tokens (comments, commas)
// turned into whitespace — so no real declaration hides from the scan. Text
// that only looks like one (in a comment, in a string) can only ADD a
// declaration, and a name is non-text only when every declaration of it is.
// A `#` inside a string literal ends that line early too; that can only hide
// a declaration, which leaves its variable unrecognized.
const nonTextVariables = words => {
  const graphqlView = words.replace(/#[^\n]*/g, ' ').replace(/,/g, ' ')
  const types = new Map()
  for (const [, name, type] of graphqlView.matchAll(VARIABLE_DECLARATION)) types.set(name, [...(types.get(name) ?? []), type])
  return new Set([...types].filter(([, ts]) => ts.every(t => NON_TEXT_SCALARS.has(t))).map(([name]) => name))
}
// The two places an expansion can sit and publish nothing, both matched on
// the raw command (a match inside single quotes removes only literal text):
//  - a whole double-quoted field value (`-f t="$t"`), one argv word that
//    becomes one variable — harmless when the variable is a non-text scalar.
//    Never the `query` field, which is the document itself.
//  - inside a double-quoted document, a whole string literal given to an id
//    argument (`threadId:\"$t\"`). GitHub names node references `id` or
//    `…Id`; the few `…Id` arguments that take a free string
//    (clientMutationId, a check run's externalId) are identifiers nobody
//    reads as prose either.
// Accepted, not overlooked: a value that closes its own string literal could
// still rewrite the document around it, and a GraphQL string escape
// (`#`) decodes to a `#` after the gate has read the text, as it already
// did under the coarse rule. This guard defends against accidents; an agent
// does not smuggle GraphQL through a thread id or encode a reference.
const WHOLE_EXPANSION = String.raw`\$(?:\w+|\{\w+\})`
const VARIABLE_FIELD = new RegExp(FIELD_FLAG + String.raw`(\w+)="${WHOLE_EXPANSION}"`, 'g')
const DOUBLE_QUOTED_DOCUMENT = new RegExp(FIELD_FLAG + String.raw`query="(?:\\.|[^"\\])*"`, 'g')
const ID_ARGUMENT_EXPANSION = new RegExp(String.raw`\b(?:id|[a-z]\w*Id)\s*:\s*\\"${WHOLE_EXPANSION}\\"`, 'g')
// A pr:reply beside the graphql calls publishes a file this recognizer never
// sees, so it is refused here too. Defence in depth: the coarse rule checks
// for a reply first, so no caller reaches this clause today.
const graphqlResidue = cmd => {
  const calls = commandSkeleton(cmd).match(GH_GRAPHQL_CALL)?.length ?? 0
  if (!calls || calls !== (cmd.match(GH_WORD)?.length ?? 0) || matchesReplyCommand(cmd)) return null
  const nonText = nonTextVariables(shellSegmentsWithDepth(cmd).flatMap(s => s.tokens).join(' '))
  return cmd
    .replace(DOUBLE_QUOTED_DOCUMENT, doc => doc.replace(ID_ARGUMENT_EXPANSION, ''))
    .replace(VARIABLE_FIELD, (m, name) => (name !== 'query' && nonText.has(name) ? '' : m))
    .replace(INLINE_FIELD, '')
    .replace(JQ_FILTER, '')
}

// Where an uncovered publish's text comes from when this gate cannot read it
// in the command, named — or null when it can. A pr:reply always takes its
// text from a file. A graphql-only invocation is judged on its residue.
const textOutsideCommand = cmd => {
  if (matchesReplyCommand(cmd)) return 'the pr:reply body file'
  const text = graphqlResidue(cmd) ?? cmd
  const flag = text.match(OUTSIDE_TEXT)?.[0]
  if (flag) return flag === '@' ? 'an `@` file reference' : `\`${flag}\``
  return hasExpansion(text) ? 'shell expansion' : null
}

// Modes that print or hand off instead of creating anything: --dry-run shows
// what would be sent, --web opens the browser. They make a command UNCOVERED
// rather than not-a-publish, and the difference is the whole point. Exempting
// the command from publishing entirely fails OPEN — the token is found
// anywhere in the skeleton, so a dry-run beside a real publish in one
// invocation ("gh pr create --dry-run; gh issue comment …") would exempt the
// real one too, and `--dry-run=false` would exempt itself. Uncovered fails
// CLOSED in every one of those cases: the text is checked before it ships,
// and the read-back stays quiet because nothing claimed it was covered.
// Scoping the token to its own segment instead would be shell parsing.
const NON_PUBLISHING_MODE = /(?<![\w-])--(?:dry-run|web)\b/

/** Any command that may publish text on GitHub. */
export const matchesAnyPublish = cmd => matchesCliPublish(cmd) || matchesApiPublish(cmd)

// Text-bearing flags and api fields. A publish with none of them — a label
// change, a reaction, a comment DELETION, a merge-method call — has no
// reference to check, so a read-back that finds nothing there is not a broken
// promise and must not be reported as one.
//
// This is the same shape as the flag allowlist that once vetoed the deleted
// repair path, and it is safe HERE for the reason it was not there: it
// decides only whether to WARN. Being wrong costs a missing or an extra note,
// never a wrong write. Missing a spelling is therefore the cheap direction,
// which is why it is written as a small list rather than defended as one.
const TEXT_FLAG = /(?<![\w-])(?:--(?:body|title|notes|message)(?:-file)?\b|--input\b|-[btm](?=[\s=]|$))/
// A CREATE always publishes text, so the VERB answers the question and no
// flag has to. A PR, issue or release cannot exist without a title, and its
// body may arrive with no flag naming it at all: --fill from the branch's
// commits, --recover from a failed run, a repository template, $EDITOR, or an
// interactive prompt. Enumerating those cost one round of review each and the
// list grows once per gh release; the verb does not. EDIT keeps the flag list
// — an edit really can carry no text (a label change, a reviewer).
const GH_CREATE = new RegExp(GH + String.raw`(?:pr|issue|release)\s+(?:create|new)\b`, 'm')
// Every payload-field spelling gh accepts, so a field is never missed and
// then read as "carries no text" — which would suppress the warning rather
// than add one, the direction that actually hurts. What the field CARRIES is
// decided by its name.
const FIELD_ANY = new RegExp(FIELD_FLAG + String.raw`['"]?([A-Za-z_][\w.[\]-]*)=`, 'g')
// Matched as a SUBSTRING, not an exact name: the api's compound fields
// (commit_title, commit_message on the merge endpoint) carry text every bit
// as much as `body` does, and an exact list would have to grow once per
// endpoint. Over-matching a field name adds a warning; missing one suppresses
// the warning entirely, which is how an unchecked close keyword reaches a
// merge commit that acts on it immediately.
// `content` covers the nested-field forms gh documents (files[a.md][content]
// on gists, the contents API) — FIELD_ANY already captures the bracketed name
// whole, so only this list had to learn the word.
const TEXT_FIELD_NAME = /body|title|message|name|description|text|note|comment|content/i

/** Whether this command publishes text that could contain a reference at all. */
export const carriesPublishableText = cmd => {
  if (matchesReplyCommand(cmd)) return true
  const sk = commandSkeleton(cmd)
  if (GH_CREATE.test(sk) || TEXT_FLAG.test(sk)) return true
  // Field names come off the raw command as well as the skeleton: `-f
  // 'commit_title=…'` quotes the WHOLE argument, which the skeleton blanks,
  // and a field that vanishes reads as "no text published" — suppressing the
  // warning rather than adding one.
  const fields = [...sk.matchAll(FIELD_ANY), ...cmd.matchAll(FIELD_ANY)].map(m => m[1])
  if (fields.length) return fields.some(name => TEXT_FIELD_NAME.test(name))
  // No payload field at all: a bare `-F` is then a body FILE, which only the
  // CLI has — on the api every `-F` carries a name and was handled above.
  return !matchesApiPublish(cmd) && /(?<![\w-])-F(?=[\s=]|$)/.test(sk)
}

/**
 * Whether the post-publication read-back covers this publish. A WHITELIST:
 * recognize the covered shape and treat everything else as uncovered, so a
 * command this gate fails to recognize costs an attested re-run instead of
 * passing unchecked. Enumerating the ways output escapes the hook would have
 * to be COMPLETE over shell syntax to be correct, and cannot be.
 *
 * Two layers, different in kind on purpose:
 *  - SHELL: past a leading `cd <dir> &&`, the skeleton must hold no
 *    operator at all, and the raw text no expansion.
 *  - GH: a closed, documented vocabulary — the verbs whose output names no
 *    URL, foreign targets (naming this repository is none), graphql,
 *    response-hiding flags. A gap here is
 *    bounded by one tool's manual rather than by the shell's grammar, and
 *    bd-publish-verify reports a coverage claim it could not honour, so a
 *    gap surfaces instead of passing silently.
 *
 * Membership words are tested on the raw text too: a quoted "--silent" or
 * "graphql" still reaches gh unquoted. Prose hits cost one echo round.
 *
 * A heredoc carries `<` and so attests. That is the deliberate cost of not
 * parsing heredocs (see commandSkeleton): write the body to a file and
 * publish it with --body-file, which is a single covered command.
 */
export const isPostVerifiable = cmd => matchesAnyPublish(cmd) && uncoveredBy(cmd) === null

// Why the read-back does not cover this publish, as the token that decided it
// — `shell` when it is shell syntax, which one bare command avoids — or null
// when it does.
const uncoveredBy = cmd => {
  const body = withoutCdPrefix(cmd)
  const syntax = shellSyntaxIn(body)
  if (syntax.length) return { shell: true, why: syntax.slice(0, 3).join(', ').replace(/, ([^,]*)$/, ' and $1') }
  const sk = commandSkeleton(body)
  // The "raw text too" rule of the docstring, named once instead of spelled
  // out per membership word.
  const found = re => sk.match(re)?.[0] ?? body.match(re)?.[0]
  const mode = found(NON_PUBLISHING_MODE)
  if (mode) return { shell: false, why: `\`${mode}\`, which creates nothing for the read-back to find` }
  if (FOREIGN_TARGET.test(body.replace(THIS_REPO_TARGET, '')))
    return { shell: false, why: 'a repository or host other than this one (`-R`, `--repo`, `GH_REPO`, `GH_HOST`, `--hostname`), which the read-back does not look in' }
  if (matchesApiPublish(cmd)) {
    if (found(GRAPHQL)) return { shell: false, why: 'the `graphql` endpoint, whose answer names no object to read back' }
    const opaque = found(OPAQUE_OUTPUT)
    return opaque ? { shell: false, why: `\`${opaque}\`, which hides the response the read-back reads` } : null
  }
  const verb = GH_UNVERIFIABLE.exec(sk)?.[0].match(/(?:pr|issue)\s+\w+$/)?.[0]
  return verb ? { shell: false, why: `\`gh ${verb}\`, whose output names no URL to read back` } : null
}


// An escape is honored only as a prefix assignment of a real command: one of
// the leading NAME=value words of a command segment. Quoted prose stays
// inside its token, so a body QUOTING the marker neither bypasses the gate
// nor attests; heredoc bodies come back as data segments and never count, so
// neither does a line of data (a markdown table's `| KM_… |` cell included).
// A newline-separated command line is a real command and counts. Over-matching
// a detector is cheap; over-matching a bypass is not.
// The NAME=value words before a segment's command; none when nothing follows
// them, since a bare assignment prefixes no command.
const leadingAssignments = tokens => {
  const command = tokens.findIndex(t => !/^[A-Za-z_]\w*=/.test(t))
  return command === -1 ? [] : tokens.slice(0, command)
}
const escapeAssigned = (cmd, assignment) =>
  shellSegmentsWithDepth(cmd).some(s => !s.heredoc && leadingAssignments(s.tokens).includes(assignment))
export const allowsBeadIds = cmd => escapeAssigned(cmd, 'KM_ALLOW_BEAD_IDS=1')

// GitHub-style issue references in publishable text. Guessed numbers are the
// top hallucination since the #N-not-bead-id policy: a wrong number usually
// RESOLVES to a real, unrelated issue and reads as correct to every reviewer,
// so each reference is echoed back with its actual title once (exit 2) and
// the re-run confirms with KM_ISSUE_REFS_OK=1. The lookbehind kills HTML
// entities (&#39;) and glued word chars; the lookahead kills hex colors.
// Capped at 5 digits: 6-digit all-numeric tokens are far more likely CSS hex
// colors (#123456, #000000) than issue numbers in a repo three orders of
// magnitude away from #100000. A 3-digit shorthand color (#123) stays
// ambiguous and costs one confirm round — accepted.
const ISSUE_MENTION = /(?<![&\w#])#(\d{1,5})(?!\w)/g
// GitHub's qualified closing forms for THIS repo — `owner/repo#N` and full
// issue/PR URLs — normalize to #N so both extractors see them; qualified
// refs into foreign repos stay out (they cannot be verified in our issue
// space and our close keywords cannot act on them from here anyway).
const QUALIFIED_REF = new RegExp(
  String.raw`(?:https?:\/\/)?github\.com\/${REPO_PATTERN}\/(?:issues|pull)\/(\d{1,5})\b|` +
    String.raw`(?<![\w\/])${REPO_PATTERN}#(\d{1,5})(?!\w)`,
  'gi',
)
const normalizeQualifiedRefs = text => text.replace(QUALIFIED_REF, (_, a, b) => `#${a ?? b}`)
export const extractIssueRefs = text =>
  [...new Set([...normalizeQualifiedRefs(text).matchAll(ISSUE_MENTION)].map(m => Number(m[1])))]

// GitHub's auto-close keywords: a wrong number here CLOSES an unrelated
// issue on merge, so these references get the loudest warnings.
const CLOSE_KEYWORD = /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?):?\s+#(\d{1,5})(?!\w)/gi
export const closeKeywordRefs = text =>
  [...new Set([...normalizeQualifiedRefs(text).matchAll(CLOSE_KEYWORD)].map(m => Number(m[1])))]

export const allowsIssueRefs = cmd => escapeAssigned(cmd, 'KM_ISSUE_REFS_OK=1')

/**
 * The echo table: one line of ground truth per referenced number, warnings
 * on the shapes that are wrong regardless of intent. `refs` is
 * [{number, info}] where info is {title, state, isPr} | 'not-found' | null
 * (null = the lookup itself failed).
 */
// A reference whose lookup gave a real title, rather than a 404 or a failure.
const isResolved = ({ info }) => info !== null && info !== 'not-found'
// The shapes wrong regardless of intent, for a resolved reference.
const referenceWarnings = ({ number, info }, closeNums) => [
  ...(closeNums.has(number) && info.isPr ? ['⚠ close keyword targets a PR'] : []),
  ...(closeNums.has(number) && !info.isPr && info.state !== 'open' ? ['⚠ close keyword on an already-closed issue'] : []),
]

export const buildIssueRefsMessage = (refs, closeNums, mode = 'pre') => {
  const lines = refs.map(ref => {
    const { number, info } = ref
    if (info === 'not-found') return `  #${number} → NO SUCH ISSUE OR PR — a guessed number?`
    if (!info) return `  #${number} → COULD NOT VERIFY (gh lookup failed)`
    const kind = info.isPr ? 'PULL REQUEST' : 'issue'
    const warns = referenceWarnings(ref, closeNums)
    return `  #${number} → "${info.title}" (${kind}, ${info.state})${warns.length ? ` ${warns.join(' ')}` : ''}`
  })
  // The bypass footer appears only when every reference resolved to a real
  // title: advertising it over a failed lookup or a nonexistent number would
  // invite bypassing a reference no one has read.
  const anyUnresolved = !refs.every(isResolved)
  if (mode === 'attested')
    return [
      'Issue references this session already attested with KM_ISSUE_REFS_OK=1, so this command was not blocked. Their titles now:',
      ...lines,
      'If a title above is not the issue you meant, fix the text after this command runs.',
    ].join('\n')
  const footer =
    mode === 'post'
      ? anyUnresolved
        ? 'Some references could not be verified — a number that does not resolve in PUBLISHED text is almost certainly a guess; fix the published body now.'
        : 'This text is already published — if any reference above is not the one you meant, fix it now (gh pr edit / gh issue edit / gh api PATCH).'
      : anyUnresolved
        ? 'Some references could not be verified (failed lookups or nonexistent numbers) — fix them and re-run; do not bypass unverified references.'
        : 'If every reference above is the one you mean, re-run with KM_ISSUE_REFS_OK=1 prefixed.'
  return [
    mode === 'post'
      ? 'Issue references in the published text — check each against the issue you meant:'
      : 'Issue-reference check — verify each number against its real title before publishing:',
    ...lines,
    footer,
    'If the numbers are wrong, fix them first: `bd show <bead-id>` → External:, or `gh issue list --search "<words>"`. Never write a number you have not read this session.',
  ].join('\n')
}

/**
 * Message/body-file values for the ONE leg that still reads files
 * pre-publish: solo `git commit -F/--file` (commit text never becomes a
 * GitHub object). Blind publishes never read files — the coarse rule blocks
 * them until both escapes attest. A real flag sits OUTSIDE quotes,
 * so it must survive into the skeleton — a quoted mention ("use -F x next
 * time") is prose, and with the fail-closed missing-file check a prose
 * mention would block the command outright. Values are still extracted from
 * the raw text (quoted paths are blanked in the skeleton). Not full shell
 * parsing.
 */
const messageFileValues = cmd => {
  // Deliberately BROAD, and paired with the caller standing down whenever the
  // invocation also publishes (see the commit leg). Narrowing this instead —
  // git's own flags only, minus values holding an `=` — was tried and made
  // things worse: a filename containing `=` and a process substitution both
  // stopped being SEEN, turning two fail-closed cases into fail-open ones.
  // Anything unrecognized here must still resolve to a path that fails to
  // read, which blocks; a value that silently disappears does not. Only true
  // separators are kept out of the value, so a trailing `; …` is not glued
  // onto the filename — `<` is deliberately NOT excluded, so a process
  // substitution still resolves to an unreadable path and blocks instead of
  // vanishing.
  if (!/(?<![\w-])(?:--body-file|--file|-F)/.test(commandSkeleton(cmd))) return []
  return [...cmd.matchAll(/(?<![\w-])(?:--body-file|--file|-F)(?:=|\s+)?("[^"]*"|'[^']*'|[^\s'";&|]+)/g)].map(m =>
    m[1].replace(/^(["'])(.*)\1$/, '$2'),
  )
}

// Stdin in disguise: the hook reading these would consume its OWN stdin (an
// empty, already-drained stream), not what the shell pipes in. Classified
// from the RAW values — a quoted sentinel (-F "-") is blanked in the
// skeleton, and missing it means the hook scans nothing while the pipe
// carries the text.
const STDIN_PATH = /^(?:-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/
export const bodyFilePaths = cmd => messageFileValues(cmd).filter(p => !STDIN_PATH.test(p))
export const hasStdinBody = cmd => messageFileValues(cmd).some(p => STDIN_PATH.test(p))

/** Resolve a body-file path the way the shell would have: ~, then cwd. */
const isHomePath = p => p === '~' || p.startsWith('~/')
export const resolveBodyPath = (p, cwd, home) => (isHomePath(p) ? join(home, p.slice(1)) : resolve(cwd, p))

/**
 * The files a publish takes its text from, as the command names them: a CLI
 * verb's --body-file, --notes-file, -F, or --template/-T (the starting body),
 * alone or ending a short cluster (`-dF`); an api call's --input and its
 * `name=@file` fields, a graphql document's included (a mutation's can carry
 * text), read by parseCall; and pr:reply's body file. Stdin is no file.
 */
const CLI_PAYLOAD_FLAG = /^(?:--(?:body-file|notes-file|template)(?:=|$)|-[a-zA-Z]*?[FT])/
const apiPayloadFiles = args => {
  const call = parseCall(args)
  return call.flatMap(({ word, role }, i) => {
    const flag = role === 'value' ? call[i - 1].word : null
    if (flag === '--input') return [word]
    return flag === '-F' || flag === '--field' ? (/^[^=]*=@(.*)$/s.exec(word)?.slice(1) ?? []) : []
  })
}
const publishPayloadFiles = cmd =>
  shellCommandsWithDepth(cmd)
    .filter(s => !s.heredoc)
    .flatMap(({ tokens }) => {
      const reply = replyArgsAt(tokens)
      if (reply !== -1) return [tokens.slice(reply).filter(t => !t.startsWith('--'))[2]]
      const calls = tokens.flatMap((_, i) => [apiArgsAt(tokens, i)].filter(Boolean))
      if (calls.length) return calls.flatMap(apiPayloadFiles)
      if (!tokens.some(t => GH_COMMAND.test(t))) return []
      return tokens.flatMap((t, i) => {
        const flag = t.match(CLI_PAYLOAD_FLAG)?.[0]
        // on a CLI verb the value is the path, `=` and all
        return flag ? [t.slice(flag.length).replace(/^=/, '') || tokens[i + 1]] : []
      })
    })
    .filter(p => p !== undefined && !STDIN_PATH.test(p))

/**
 * Priority 0–4 from GitHub label names. The machine label (`priority::high`,
 * upstream's PriorityMapping vocabulary) wins over the hand label (`P1`).
 * Only consulted for beads that did not exist before this run — see header.
 */
// A Map, not an object: a label may be named anything a human can type, and a
// plain object answers `constructor`, `__proto__` or `toString` with an
// inherited member rather than undefined — so `priority::constructor` would
// read as a real priority, and a bare `constructor` as a real type.
const PRIORITY_WORDS = ['critical', 'high', 'medium', 'low', 'none'] // index === bd priority
const PRIORITY_BY_WORD = new Map(PRIORITY_WORDS.map((word, priority) => [word, priority]))
export const deriveLabelPriority = labels => {
  for (const name of labels) {
    const m = name.match(/^priority::(\w+)$/i)
    if (m && PRIORITY_BY_WORD.has(m[1].toLowerCase())) return PRIORITY_BY_WORD.get(m[1].toLowerCase())
  }
  for (const name of labels) {
    const m = name.match(/^[pP]([0-4])$/)
    if (m) return Number(m[1])
  }
  return null
}

// Pinned to THIS repo: an external_ref pointing anywhere else (another repo's
// issue, a PR URL) must never contribute an issue number here — a number
// collision would close the wrong public issue.
const ISSUE_REF = new RegExp(`^https://github\\.com/${REPO}/issues/(\\d+)$`)
export const issueNumberFromRef = ref => {
  const m = ISSUE_REF.exec(ref ?? '')
  return m ? Number(m[1]) : null
}

/** Non-closed beads (open/in_progress/blocked/deferred) whose issue is closed. */
export const planCloseReconciliation = (beads, issueByNumber) =>
  beads
    .filter(b => b.status !== 'closed')
    .map(b => ({ id: b.id, number: issueNumberFromRef(b.external_ref) }))
    .filter(({ number }) => number !== null && issueByNumber.get(number)?.state === 'CLOSED')

/**
 * Closed beads whose GitHub issue is still open. An issue absent from the map
 * counts as open only when its number is BEYOND the highest fetched one — the
 * map predates the sync, so an issue minted DURING this run for a closed bead
 * (open if its follow-up close failed) is above that line; an absent number
 * below it means the issue was deleted or transferred and must not be gh-closed.
 */
export const planClosePushes = (beads, issueByNumber, maxKnownIssueNumber) =>
  beads
    .filter(b => b.status === 'closed')
    .map(b => ({ id: b.id, number: issueNumberFromRef(b.external_ref) }))
    .filter(({ number }) => {
      if (number === null) return false
      const known = issueByNumber.get(number)
      return known ? known.state === 'OPEN' : number > maxKnownIssueNumber
    })

// Beads whose FIRST issue this run minted: external_ref appearing between two
// listings. A row ABSENT from the pre listing counts too: no pull runs
// between the two listings at either call site, so a fresh-only row is a
// concurrent local creation (worktrees share the DB) whose issue this push
// may still have minted — excluding it loses the mapping forever, while
// including it costs at most a redundant line.
export const planMintedRefs = (preBeads, postBeads) => {
  const preRefs = new Map(preBeads.map(b => [b.id, b.external_ref ?? null]))
  return postBeads.flatMap(b => {
    const number = issueNumberFromRef(b.external_ref)
    return number !== null && (preRefs.get(b.id) ?? null) === null ? [{ id: b.id, number }] : []
  })
}

// Linked beads whose issue, re-read after the push, still differs in a pushed
// field — the push did not land.
export const planUnlandedPushes = (beads, issueByNumber) =>
  beads.flatMap(b => {
    const number = issueNumberFromRef(b.external_ref)
    const issue = number === null ? undefined : issueByNumber.get(number)
    return issue && pushWouldChange(b, issue) ? [{ id: b.id, number }] : []
  })

// Which side of a linked bead changed last: true when the local row is
// strictly newer than its GitHub copy, false when GitHub is same-or-newer,
// null when a timestamp is missing and neither side can be claimed.
const localNewer = (bead, issue) =>
  issue?.updatedAt && bead.updated_at ? Date.parse(bead.updated_at) > Date.parse(issue.updatedAt) : null

// ---- what bd's pull would write ----
// The pull overwrites a bead from its GitHub copy, and the decision to let it
// happen has to be made BEFORE it runs — so these replicate bd's
// GitHub→beads mapping (internal/github/mapping.go).
// Both ways of being wrong are bounded: reading a divergence bd would not see
// costs a no-op pull of that issue or a spurious withheld report, and missing
// one leaves today's behaviour.
// bd splits a label on the FIRST `::`, compares the prefix case-sensitively
// and the value case-insensitively.
// A Map for the same reason as PRIORITY_WORDS above.
const TYPE_LABELS = new Map([
  ['bug', 'bug'],
  ['feature', 'feature'],
  ['enhancement', 'feature'],
  ['task', 'task'],
  ['epic', 'epic'],
  ['chore', 'chore'],
  ['decision', 'decision'],
  ['spike', 'spike'],
  ['story', 'story'],
  ['milestone', 'milestone'],
])
const SCOPED_PREFIXES = ['priority', 'status', 'type']
const splitLabel = name => {
  const i = name.indexOf('::')
  return i < 0 ? ['', name] : [name.slice(0, i), name.slice(i + 2)]
}
// Every label-derived field yields the SET of values the labels could produce,
// never one value: bd takes the FIRST match in GitHub's own label order, and
// the order this listing reports is not the order bd fetches. Two labels that
// map to different values therefore have no answer to rely on — which is not a
// corner case but the shape of the bug, since a bare `enhancement` is weighed
// exactly like a scoped `type::chore`.
const mappedValues = (labels, map) => {
  const values = new Set()
  for (const name of labels) {
    const [prefix, value] = splitLabel(name)
    const mapped = map(prefix, value.toLowerCase())
    if (mapped !== undefined) values.add(mapped)
  }
  return values
}
const pullTypes = labels => mappedValues(labels, (prefix, value) => (prefix === 'type' || prefix === '' ? TYPE_LABELS.get(value) : undefined))
const pullPriorities = labels => mappedValues(labels, (prefix, value) => (prefix === 'priority' ? PRIORITY_BY_WORD.get(value) : undefined))
const LABEL_STATUSES = ['in_progress', 'blocked', 'deferred']
const pullStatuses = (labels, state) =>
  state === 'CLOSED'
    ? new Set(['closed'])
    : mappedValues(labels, (prefix, value) => (prefix === 'status' && LABEL_STATUSES.includes(value) ? value : undefined))
const pullLabels = labels => labels.filter(name => !SCOPED_PREFIXES.includes(splitLabel(name)[0]))
// bd's label comparison: trimmed, empties dropped, deduplicated, sorted.
const normalizedLabels = labels => [...new Set((labels ?? []).map(l => l.trim()).filter(Boolean))].sort().join('\n')

/**
 * The label-derived fields: what the issue's labels could make of each, bd's
 * default when they make nothing of it, and the bead's own value. One owner
 * for all three — the rule below is the same rule everywhere, and the version
 * that had it only for the type let an ambiguous priority label read as
 * converged and let a claim be reverted to `open` unnoticed.
 */
const LABEL_FIELDS = [
  ['issue_type', (bead, issue) => [pullTypes(issue.labels), 'task', bead.issue_type]],
  ['priority', (bead, issue) => [pullPriorities(issue.labels), 2, bead.priority]],
  ['status', (bead, issue) => [pullStatuses(issue.labels, issue.state), 'open', bead.status]],
]

/**
 * What the pull would do to one label-derived field. Three ways to disagree,
 * and only two of them are losses:
 *   - `ambiguous`: two labels map to different values and bd takes whichever
 *     it reaches FIRST in GitHub's own order, which this listing's order does
 *     not predict. Unrestorable, because nothing here knows what got written.
 *   - `default`: no label states the value, so bd writes its own default over
 *     the bead's — the flattening guard (2) exists for, two fields wider.
 *   - `imports`: exactly one label, disagreeing with the bead. That is GitHub
 *     deliberately saying something, and carrying it over is what the pull is
 *     FOR. Defusing it would overwrite the edit with the stale local value, so
 *     a taxonomy edit could never reach beads at all.
 */
const labelVerdict = (bead, issue, read) => {
  const [values, fallback, mine] = read(bead, issue)
  if (values.size > 1) return 'ambiguous'
  if (values.size === 0) return mine === fallback ? 'agrees' : 'default'
  return values.has(mine) ? 'agrees' : 'imports'
}
const LOSING_VERDICTS = ['ambiguous', 'default']
const labelFieldsWhere = (bead, issue, keep) =>
  LABEL_FIELDS.filter(([, read]) => keep(labelVerdict(bead, issue, read))).map(([field]) => field)

/**
 * Whether a bead's text is what the listing shows for it. gh rewrites C0/C1
 * control characters in every API response to caret notation (ESC → `^[`, its
 * terminal-injection sanitizer), while bd reads the API raw — so the bead side
 * is put through the same rewrite. \b and \f are left alone because GitHub
 * writes them as short escapes, which the sanitizer does not match.
 */
const GH_SANITIZED = /[\x00-\x07\x0e-\x1f\x80-\x9f]/g
const asGhPrints = text => text.replace(GH_SANITIZED, c => `^${String.fromCharCode((c.charCodeAt(0) & 0x1f) + 0x40)}`)
// Accepted: a control character and its literal caret spelling read as equal — gh's transport rewrites every response, so no read through gh tells them apart.
const sameText = (local, listed) => asGhPrints(local ?? '') === (listed ?? '')

/**
 * Whether a push would CHANGE the issue — the question bd's push asks itself
 * (PushFieldsEqual) after fetching the issue, asked here from the listing so a
 * bead bd would skip is never handed over.
 * Mirrors bd's BeadsIssueToGitHubFields — title, body, open/closed, and the
 * whole label set, scoped labels derived from the bead plus its own.
 */
const pushedLabels = bead => [
  ...(bead.issue_type ? [`type::${bead.issue_type}`] : []),
  `priority::${PRIORITY_WORDS[bead.priority] ?? 'medium'}`,
  ...(LABEL_STATUSES.includes(bead.status) ? [`status::${bead.status}`] : []),
  ...(bead.labels ?? []),
]
const pushWouldChange = (bead, issue) =>
  !sameText(bead.title, issue.title) ||
  !sameText(bead.description, issue.body) ||
  (bead.status === 'closed') !== (issue.state === 'CLOSED') ||
  normalizedLabels(pushedLabels(bead)) !== normalizedLabels(issue.labels)

/** Whether bd's pull would write this bead at all (its pullIssueEqual, negated). */
export const pullWouldWrite = (bead, issue) =>
  !sameText(bead.title, issue.title) ||
  !sameText(bead.description, issue.body) ||
  (bead.assignee ?? '').trim() !== (issue.assignee ?? '').trim() ||
  normalizedLabels(bead.labels) !== normalizedLabels(pullLabels(issue.labels)) ||
  labelFieldsWhere(bead, issue, verdict => verdict !== 'agrees').length > 0

/**
 * Splits the linked beads into the ones the pull may be handed and the ones it
 * may not. A re-apply LOSES what GitHub does not carry back:
 *   - `closed_at`, restamped by the status write, with no bd verb to put it back
 *   - `assignee`, cleared because bd's push never sets a GitHub assignee
 *   - a label-derived field the labels do not uniquely spell (labelVerdict)
 * A bead with none of those is carried FAITHFULLY, and is exactly what the
 * bidirectional mirror is for, so it goes in the pull's id list.
 *
 * `overwrites` names the faithfully-carried fields that also diverge on a
 * bead being withheld — the push sends the local value over them. Nothing here
 * knows which side was edited last (no per-field history on either side, and
 * an issue timestamp moves for a comment as readily as an edit), so the report
 * names the divergence and a human decides; beads is the source of truth, so
 * the local value is what ships.
 */
export const planLossyReapplies = (beads, issueByNumber) =>
  beads.flatMap(b => {
    const number = issueNumberFromRef(b.external_ref)
    const issue = number === null ? undefined : issueByNumber.get(number)
    if (!issue || !pullWouldWrite(b, issue)) return []
    const losses = [
      ...(b.status === 'closed' && b.closed_at ? ['closed_at'] : []),
      ...((b.assignee ?? '').trim() && (b.assignee ?? '').trim() !== (issue.assignee ?? '').trim() ? ['assignee'] : []),
      ...labelFieldsWhere(b, issue, verdict => LOSING_VERDICTS.includes(verdict)),
    ]
    const overwrites = [
      ...(!sameText(b.title, issue.title) ? ['title'] : []),
      ...(!sameText(b.description, issue.body) ? ['description'] : []),
      ...(normalizedLabels(b.labels) !== normalizedLabels(pullLabels(issue.labels)) ? ['labels'] : []),
      ...labelFieldsWhere(b, issue, verdict => verdict === 'imports'),
    ]
    return losses.length ? [{ id: b.id, number, losses, overwrites }] : []
  })

// Beads to hand the pre-pull push. bd's push PATCHes a handed bead whenever
// its pushed fields differ, whichever side changed last — so this filter is
// what keeps the push from overwriting a newer GitHub-side edit:
//   - GitHub is same-or-newer: left for the pull.
//   - the push would change nothing: bd would at most spend a GET to skip it.
// A bead with no ref, a foreign ref or an issue missing from the listing goes
// to bd unjudged (the first mints its issue); a missing timestamp is judged on
// content alone.
export const planPrePullPush = (beads, issueByNumber) =>
  beads
    .filter(b => {
      const issue = issueByNumber.get(issueNumberFromRef(b.external_ref))
      if (!issue) return true
      if (localNewer(b, issue) === false) return false
      return pushWouldChange(b, issue)
    })
    .map(b => b.id)

/**
 * Beads this run's pull created from GitHub-filed issues (no pre-sync row) and
 * left at P2, which bd gives any issue without a `priority::*` machine label:
 * they take the value their hand-applied labels spell, if any. A linked bead
 * is never flattened — the pull is not handed one whose priority it would
 * default (planLossyReapplies).
 */
export const planPriorityFixes = (preById, postBeads, issueByNumber) =>
  postBeads
    .filter(b => b.status !== 'closed' && b.priority === 2 && !preById.has(b.id))
    .map(b => {
      const issue = issueByNumber.get(issueNumberFromRef(b.external_ref))
      return { id: b.id, to: issue ? deriveLabelPriority(issue.labels) : null }
    })
    .filter(({ to }) => to !== null && to !== 2)

// ---- comment mirror ----
// A mirrored comment opens with an HTML comment naming its bead comment id:
// invisible when rendered, and the only link between the two — bd keeps no
// per-comment external ref, so the issue's own bodies are the ledger of what
// has been mirrored, and re-running never duplicates. Only the OPENING
// position counts: a marker quoted mid-body (a human reply pasting raw
// markdown, a bead comment discussing one) is text.
const MIRROR_MARKER = /^<!--\s*bd-comment\s+([0-9a-f-]{36})\s*-->/
export const mirroredCommentIds = bodies => new Set(bodies.map(b => b.match(MIRROR_MARKER)?.[1]).filter(Boolean))

// Bead ids are opaque to a GitHub reader (AGENTS.md: public text carries issue
// numbers), so a mapped id is rewritten — code included, deliberately:
// nothing inside code links on GitHub either way, and sparing it needs a
// Markdown tokenizer whose edge cases (fences, spans, indented blocks, HTML)
// never end. What cannot be rewritten splits by whether waiting fixes it: an
// id in `holdIds` (a bead whose issue is still to be minted, or one held out
// of this run's mirror) resolves by itself, so the comment is held
// (`unmapped`); one matching no bead at all
// (a fixture in a quoted test line, a typo) or whose ref points at no issue
// never will, and a bead comment cannot be edited — so those go out and are
// reported (`leftover`), since the GitHub copy is the one a human can fix.
// Holding them would hide the whole comment for good.
export const rewriteBeadIds = (text, numberByBeadId, holdIds) => {
  const unmapped = new Set()
  const rewritten = text.replace(BEAD_ID, id => {
    if (numberByBeadId.has(id)) return `#${numberByBeadId.get(id)}`
    if (holdIds.has(id)) unmapped.add(id)
    return id
  })
  const leftover = [...new Set(rewritten.match(BEAD_ID) ?? [])].filter(id => !unmapped.has(id))
  return { text: rewritten, unmapped: [...unmapped], leftover }
}

// GitHub caps an issue comment at this many characters, and a bead comment
// can be as long. Cut deterministically and say so: an oversized body would
// fail its POST on every run and stall every later comment of the bead.
const GITHUB_COMMENT_MAX = 65_536
export const mirrorCommentBody = (comment, numberByBeadId, holdIds) => {
  const when = comment.created_at.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d).*$/, '$1 $2 UTC')
  const { text, unmapped, leftover } = rewriteBeadIds(comment.text, numberByBeadId, holdIds)
  const head = `<!-- bd-comment ${comment.id} -->\n_Mirrored from a beads tracker comment of ${when}._\n\n`
  let body = head + text
  if (body.length > GITHUB_COMMENT_MAX) {
    const note = `\n\n_[cut by the mirror: the bead comment is ${text.length} characters, GitHub caps a comment at ${GITHUB_COMMENT_MAX}]_`
    body = head + text.slice(0, GITHUB_COMMENT_MAX - head.length - note.length) + note
  }
  return { body, unmapped, leftover }
}

export const planCommentMirror = (comments, mirrored) =>
  comments.filter(c => !mirrored.has(c.id)).sort((a, b) => a.created_at.localeCompare(b.created_at))

// The refusal for bead ids found in text about to be published, with each
// id's issue number where the tracker has one. Looked up, never MINTED: the
// gate's detectors deliberately over-match — a verb in ordinary unquoted argv
// (`printf … gh pr create km-new`) reads as a publish — and while an extra
// check costs a round, an extra mint creates a public issue for a command
// that is about to be blocked and never runs. The message tells the agent to
// sync instead. No bd command runs without a DB (see the header).
export const beadIdDenial = ids => {
  const byId = initializedDbRoot() ? beadIssueLookup(ids) : new Map()
  const mapped = ids.filter(id => byId.get(id)).map(id => ({ id, number: byId.get(id) }))
  return buildDenyMessage(mapped, ids.filter(id => !byId.get(id)))
}

export const buildDenyMessage = (mapped, unmapped) => {
  const lines = [
    'BLOCKED: this text references bead ids (km-…), which GitHub readers cannot resolve.',
    'Reference the GitHub issue numbers instead:',
    ...mapped.map(({ id, number }) => `  ${id} → #${number} (https://github.com/${REPO}/issues/${number})`),
    ...(unmapped.length
      ? [
          `No GitHub issue found for: ${unmapped.join(', ')} — run \`pnpm bd:sync\` to mint one (it prints the km→#N mapping), or check \`bd show <id>\`. A real bead with no issue gets one on the next sync (every unlinked bead is pushed), so one that stays unlinked is failing to push — read the sync output; if the sync cannot run here, find the issue via \`gh issue list --search\`.`,
        ]
      : []),
    'Rewrite the references as #N and re-run with KM_ISSUE_REFS_OK=1 prefixed — these numbers come from the tracker, so the issue-reference check needs no separate confirmation.',
    'Close keywords ("Fixes #N") are the right pattern: when the PR merges and GitHub closes #N, the next sync\'s reconcile step closes the bead to match. Do not hand-close either side before the merge.',
    'If the bead id mention is deliberate (not an issue reference), re-run with KM_ALLOW_BEAD_IDS=1 prefixed.',
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Process plumbing
// ---------------------------------------------------------------------------

/** Bulk `bd` output grows with the tracker, so spawnSync's 1 MiB default is a
 *  ceiling every reader here crosses eventually — and crossing it aborts the
 *  whole sync with a bare `ENOBUFS` that names no command. Hence one ceiling on
 *  the shared helper, not on whichever call site crosses first. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024

// When each verb's spawns ran, for the run log (openRunRecord): nearly all of
// a sync's cost is subprocesses, so this is where a regression shows. Keyed
// by the verb, not its operands, so repeated calls aggregate.
const spawnTimes = new Map()
const spawnVerb = (file, args) => {
  const words = args.filter(a => /^[a-z][a-z-]*$/.test(a) && !a.startsWith('km-')).slice(0, 2)
  const direction = args.find(a => a === '--push-only' || a === '--pull-only')
  return [file, ...(words.length ? words : args.slice(0, 1)), ...(direction ? [direction] : [])].join(' ')
}
// Time spent waiting on purpose — pacing posts, queueing on another run's
// lock. The run log records it apart, and the budget does not count it.
let idleMs = 0
const pause = ms => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  idleMs += ms
}
// Issues this run minted plus comments it posted, which widen its budget
// (BUDGET_PER_MINT_OR_POST_MS).
let mintsAndPosts = 0

const noteSpawn = (verb, started) => spawnTimes.set(verb, [...(spawnTimes.get(verb) ?? []), [started, performance.now()]])
// The wall time the intervals cover, not their sum: concurrent spawns of one
// verb would otherwise report several times the time the run spent on them.
export const coveredMs = intervals => {
  let total = 0
  let end = -Infinity
  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (to <= end) continue
    total += to - Math.max(from, end)
    end = to
  }
  return total
}
// spawnSync's result shape, without blocking: for reads that do not depend on
// each other. `maxBuffer` is spawnSync's too, so the async readers keep the
// same ceiling (MAX_OUTPUT_BYTES): past it the child is killed and the result
// carries the error. `verb` names the spawn in the run log where its
// arguments would lump it with another read.
export const spawnAsync = (file, args, { maxBuffer = MAX_OUTPUT_BYTES, verb = spawnVerb(file, args), ...opts } = {}) =>
  new Promise(resolve => {
    const started = performance.now()
    const out = { stdout: '', stderr: '' }
    let bytes = 0
    let overflow
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
    const collect = stream => chunk => {
      if (overflow) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > maxBuffer) {
        overflow = new Error(`${file} ${args[0]}: output exceeded ${maxBuffer} bytes`)
        child.kill()
      } else out[stream] += chunk
    }
    child.stdout.setEncoding('utf8').on('data', collect('stdout'))
    child.stderr.setEncoding('utf8').on('data', collect('stderr'))
    child.on('error', error => resolve({ ...out, error }))
    child.on('close', status => {
      noteSpawn(verb, started)
      resolve({ ...out, status, ...(overflow && { error: overflow }) })
    })
  })

// Concurrent work here is child processes, and a rejection that leaves its
// siblings running lets them outlive the lock and the run's timing record. So
// both helpers settle everything they started before failing.
export const settleAll = async promises => {
  const results = await Promise.allSettled(promises)
  const failed = results.find(r => r.status === 'rejected')
  if (failed) throw failed.reason
  return results.map(r => r.value)
}

// At most `width` of `items` in flight at once; after a failure, nothing new
// starts and the first failure is thrown once the rest have settled.
export const inPool = async (items, width, fn) => {
  let next = 0
  let failure = null
  const worker = async () => {
    while (!failure && next < items.length) {
      try {
        await fn(items[next++])
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker))
  if (failure) throw failure.error
}

const checkedStdout = (file, args, r) => {
  if (r.error) throw r.error
  const combined = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  if (r.status !== 0) throw new Error(`${file} ${args[0]} exited ${r.status}: ${combined.trim().slice(0, 500)}`)
  // bd reports failures as `Error…` with exit 0 — on either stream.
  if (file === 'bd' && /^Error/m.test(combined)) throw new Error(`bd ${args[0]}: ${combined.trim().slice(0, 500)}`)
  return r.stdout ?? ''
}
const run = (file, args, opts = {}) => {
  const started = performance.now()
  let r
  try {
    r = spawnSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_OUTPUT_BYTES, ...opts })
  } finally {
    noteSpawn(spawnVerb(file, args), started)
  }
  return checkedStdout(file, args, r)
}
const runAsync = async (file, args, opts) => checkedStdout(file, args, await spawnAsync(file, args, opts))

export const tryRun = (file, args, opts) => {
  try {
    return run(file, args, opts)
  } catch {
    return null
  }
}

/**
 * Multi-id `bd show`, parsed from stdout DIRECTLY: unknown ids go to stderr
 * as `Issue <id> not found` while found rows still print as JSON, exit 0 — a
 * PARTIAL result run()'s error-text check would read as total failure.
 * Returns the rows, or null when stdout is not a JSON array. Callers must
 * hold the DB-exists gate (initializedDbRoot) first — see header.
 */
const bdShowRows = ids => {
  const r = spawnSync('bd', ['show', ...ids, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // Scales with the request.
    timeout: Math.max(15_000, ids.length * 2_000),
    maxBuffer: MAX_OUTPUT_BYTES,
  })
  try {
    const rows = JSON.parse(r.stdout ?? '')
    return Array.isArray(rows) ? rows : null
  } catch {
    return null
  }
}

/** km-id → issue number for each bead that has an External link. */
export const beadIssueLookup = ids => new Map((bdShowRows(ids) ?? []).map(b => [b.id, issueNumberFromRef(b.external_ref)]))


// Both probes are bounded: these run inside hooks, where a stalled `git` or
// `bd` (a blocked filesystem, a hung binary) would hang the gate in front of
// the user's command, or burn the verifier's budget before it reports.
const PROBE_TIMEOUT = 5_000

const mainRepoRoot = () => {
  const commonDir = tryRun('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: PROBE_TIMEOUT })
  return commonDir ? dirname(commonDir.trim()) : null
}

// One spawn per process: the DB gate below and runSync's version gate read the
// same output.
let bdVersionOutput = null
const probeBdVersion = () => (bdVersionOutput ??= tryRun('bd', ['--version'], { timeout: PROBE_TIMEOUT }))

// The DB's PRIOR existence gates every bd invocation — see header. Kept apart
// from whether bd runs: no DB is a fresh clone or a cloud session, which stays
// silent, while a DB with no runnable bd is a broken install the run log and
// its alarm must see.
export const beadsDbRoot = () => {
  const root = mainRepoRoot()
  return root && existsSync(join(root, '.beads', 'embeddeddolt')) ? root : null
}
export const bdRunnable = () => probeBdVersion() !== null

// Exported for bd-prime-hook.mjs and bd-publish-verify.mjs, which share the
// same fresh-clone invariant.
export const initializedDbRoot = () => {
  const root = beadsDbRoot()
  return root && bdRunnable() ? root : null
}

export const preconditions = () => {
  const root = beadsDbRoot()
  if (!root) return { ok: false, reason: 'no initialized beads DB' }
  if (!bdRunnable()) return { ok: false, root, reason: 'bd is not runnable (not on PATH, or its version probe failed)' }
  const token = tryRun('gh', ['auth', 'token'], { timeout: PROBE_TIMEOUT })?.trim()
  if (!token) return { ok: false, root, reason: 'no gh token' }
  // BD_DOLT_AUTO_PUSH: bd pushes its Dolt remote from inside whichever command
  // is running when its push throttle lapses — a git+ssh push that measured
  // 15–20s, landing on a random step of this run. The sync opts out, and the
  // push waits for bd's next auto-push outside it.
  return { ok: true, root, env: { ...process.env, GITHUB_TOKEN: token, BD_NO_REMOTE_ADOPT: '1', BD_DOLT_AUTO_PUSH: 'false' } }
}

// A run holding the lock, or started and never finished, for longer than this
// is presumed dead whatever its pid says: pids are reused, and an orphan that
// no init reaps stays a zombie that reads as alive.
const STALE_RUN_MS = 10 * 60_000
// How long a run waits on another run's lock. The override is for the process
// tests.
const LOCK_WAIT_MS = Number(process.env.KM_BD_SYNC_LOCK_WAIT_MS) || 20_000


/**
 * One sync at a time across sessions/worktrees (they share the one DB). The
 * lock only serializes THIS script; bd itself may still run concurrently
 * elsewhere — which is why exportBeads failures abort instead of soft-failing.
 * The lock file holds the holder's pid, so the common leak — a holder killed
 * before its cleanup ran — self-heals on the next attempt via a dead-pid
 * check instead of waiting out a staleness window. A narrow TOCTOU remains
 * (two stealers can both unlink between one's read and the other's create,
 * sweeping a just-created live lock): accepted — the worst case is two
 * concurrent runs of converging operations, and closing it fully needs
 * primitives the filesystem doesn't offer.
 */
const withLock = async (root, fn) => {
  const lock = join(root, '.beads', 'github-sync.lock')
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' })
      break
    } catch {
      const holder = Number(tryRead(lock))
      // The deadline bounds EVERY loop path. Past it, a live holder is
      // contention and this run skips; a lock path nothing live holds that
      // still could not be taken (a stray directory, no permission) is broken,
      // and fails the run so its record says so.
      if (Date.now() > deadline) {
        if (holder && pidAlive(holder)) return { skipped: `lock at ${lock} held by pid ${holder} past the wait` }
        throw new Error(`could not take the sync lock at ${lock}, and nothing live holds it`)
      }
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if ((holder && !pidAlive(holder)) || age > STALE_RUN_MS) {
        try {
          unlinkSync(lock)
        } catch {}
        continue
      }
      pause(500)
    }
  }
  const unlock = () => {
    try {
      unlinkSync(lock)
    } catch {}
  }
  // A kill releases the lock and exits; the run's log record then stays as
  // one that did not finish. A signal that lands while a spawnSync child runs
  // is handled once the child returns. A SIGKILL leaks the lock, which the
  // dead-pid steal above heals.
  const onSignal = sig => {
    unlock()
    process.exit(sig === 'SIGINT' ? 130 : 143)
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  try {
    return await fn()
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
    unlock()
  }
}

const tryRead = p => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

// The ONE read of the tracker; throws on failure. Every stored status, and the
// only row that carries assignee, labels, closed_at and comments — a check
// reading a narrower row passes silently on exactly the divergence it exists
// to see. runSync re-reads only after a step that wrote. Callers slice by
// status; nothing here pre-filters.
const exportBeads = async env => {
  const out = await runAsync('bd', ['export'], { env: { ...env, BD_IGNORE_SCHEMA_SKEW: '1' } })
  return out
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
    .filter(r => r._type === 'issue')
}

// Every guard in this file is calibrated to ONE bd version's MEASURED
// behaviour: what the pull reaches and how, what makes the push PATCH, the
// close that only gh can carry, the close policy. An upgrade moves them
// together and silently, and a wrong guess loses an assignee and a close date
// without reporting it. So an unverified bd REFUSES to sync rather than
// syncing on stale reasoning.
const VERIFIED_BD_VERSIONS = ['1.4.2']
// The WHOLE token, prerelease and build metadata included: `1.2.2-rc.1` is a
// different engine from `1.2.2` (the retracted 1.2.1 was one such), and
// truncating it would let an unmeasured build through the allowlist.
export const bdVersion = out => out?.match(/\bversion\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?)/i)?.[1] ?? null

// One read of the repository over GraphQL. A number GitHub cannot resolve as
// an issue (a PR, a deleted or transferred issue) comes back as a null alias
// with a NOT_FOUND error, and a non-zero gh exit that still carries the data,
// so the parse reads stdout and ignores the status. Any OTHER error fails the
// read: it nulls its alias too, and every caller would take a real issue for
// an absent one.
const [OWNER, NAME] = REPO.split('/')
const graphqlRepository = async (fields, env, verb) => {
  const r = await spawnAsync('gh', ['api', 'graphql', '-f', `query=query { repository(owner: "${OWNER}", name: "${NAME}") { ${fields} } }`], { env, verb })
  // Names an overflow as one: its truncated stdout would fail the parse below
  // anyway, but reading as bad JSON.
  if (r.error) throw r.error
  let response
  try {
    response = JSON.parse(r.stdout)
  } catch {}
  const repo = response?.data?.repository
  const failure = response?.errors?.find(e => e.type !== 'NOT_FOUND')
  if (!repo || failure) throw new Error(`gh api graphql: ${(failure?.message || r.stderr || r.stdout || '').trim().slice(0, 300)}`)
  return repo
}

// The listing, read BY NUMBER: `gh issue list` pages 100 issues per request,
// one request after another, so it grew a second per 100 issues. Here every
// number is read as `issue(number:)` aliases, in chunks that run
// LIST_READS_AT_ONCE at a time; PRs share the sequence and read as absent.
// The range runs one chunk past the newest issue and the newest PR by
// creation date: a transferred-in issue keeps its creation date but takes the
// next number, so neither ordering reaches it, and what is numbered past both
// (transfers, discussions, deleted issues) stays well inside a chunk. An issue
// filed after that read is absent this run, as it would be from a listing.
// title/body/assignees are read only to say whether bd's pull would rewrite a
// bead (planLossyReapplies) — the alternative is one GET per candidate.
// With `numbers`, reads just those: the re-read of what a push was handed.
const LIST_CHUNK = 100
const LIST_READS_AT_ONCE = 8
const LISTING_VERB = 'gh api graphql (listing)'
const ISSUE_FIELDS = 'number state updatedAt title body labels(first: 100) { nodes { name } } assignees(first: 1) { nodes { login } } authorAssociation'
const fetchIssues = async (env, numbers = null) => {
  if (!numbers) {
    const newest = connection => `${connection}(first: 1, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number } }`
    const repo = await graphqlRepository(`${newest('issues')} ${newest('pullRequests')}`, env, LISTING_VERB)
    const bound = Math.max(0, ...[repo.issues, repo.pullRequests].map(c => c.nodes[0]?.number ?? 0)) + LIST_CHUNK
    numbers = Array.from({ length: bound }, (_, i) => i + 1)
  }
  const chunks = []
  for (let i = 0; i < numbers.length; i += LIST_CHUNK) chunks.push(numbers.slice(i, i + LIST_CHUNK))
  const rows = []
  await inPool(chunks, LIST_READS_AT_ONCE, async chunk => {
    const repo = await graphqlRepository(chunk.map(n => `i${n}: issue(number: ${n}) { ${ISSUE_FIELDS} }`).join(' '), env, LISTING_VERB)
    rows.push(...chunk.map(n => repo[`i${n}`]).filter(Boolean))
  })
  // This repo can never legitimately have zero issues — an empty 200 is an
  // API blip or token-scope problem, and absence-based decisions downstream
  // (close-adoption finding nothing, close-pushes seeing everything absent)
  // would all be wrong at once.
  if (rows.length === 0) throw new Error('issue listing came back empty — refusing absence-based decisions')
  return {
    issueByNumber: new Map(
      rows.map(i => [
        i.number,
        {
          state: i.state,
          labels: i.labels.nodes.map(l => l.name),
          updatedAt: i.updatedAt,
          title: i.title,
          body: i.body,
          // bd reads REST's singular `assignee`, which is the first of these.
          assignee: i.assignees.nodes[0]?.login ?? '',
          authorAssociation: i.authorAssociation,
        },
      ]),
    ),
    maxKnownIssueNumber: rows.reduce((max, i) => Math.max(max, i.number), 0),
  }
}

// The repo is public, and a bead shows no author: agents read it as work the
// maintainer filed. So a stranger's text becomes a bead, or edits one, only
// once someone with triage rights puts this label on the issue; GitHub lets
// nobody else label one. Never set it from an issue template, which would.
export const ADOPT_LABEL = 'beads:adopt'
// CONTRIBUTOR is anyone with a commit on the default branch, which someone
// reviewed and merged. The Actions bot, whose fuzz-nightly.yml files issues, is one.
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'])
const mayImport = issue =>
  TRUSTED_ASSOCIATIONS.has(issue.authorAssociation) || issue.labels.includes(ADOPT_LABEL)

// Issues to hand the pull, BY IDENTIFIER (header 5 says why):
//   - an issue with no bead yet: the GitHub→beads direction, where a
//     hand-filed issue becomes a bead.
//   - a bead the pull would carry faithfully: the edit import.
// Both only from an author mayImport accepts; `unadopted` lists the rest.
// A bead the pull would damage is simply never named, so it cannot be written.
// Nor is a bead whose local row is newer: the push carries that direction,
// and where bd's push skips it (its push cache) a pull would revert the very
// row the push did not send. `excludedIds` is every bead another step owns
// (see runSync).
export const planPullSet = (beads, issueByNumber, excludedIds) => {
  const linked = new Set()
  const faithful = []
  for (const b of beads) {
    const number = issueNumberFromRef(b.external_ref)
    if (number === null || !issueByNumber.has(number)) continue
    linked.add(number)
    const issue = issueByNumber.get(number)
    if (!excludedIds.has(b.id) && !localNewer(b, issue) && pullWouldWrite(b, issue)) faithful.push(number)
  }
  const unlinked = [...issueByNumber.keys()].filter(n => !linked.has(n))
  const wanted = [...new Set([...unlinked, ...faithful])].sort((a, b) => a - b)
  return {
    pull: wanted.filter(n => mayImport(issueByNumber.get(n))),
    unadopted: wanted.filter(n => !mayImport(issueByNumber.get(n))),
  }
}

// bd takes the ids as a single --issues argument, which has a per-argument
// ceiling (128 KiB on Linux), so a large set is split across invocations
// instead of failing the spawn before bd starts.
const ISSUES_PER_CALL = 200
const pullBatches = numbers =>
  Array.from({ length: Math.ceil(numbers.length / ISSUES_PER_CALL) }, (_, i) => numbers.slice(i * ISSUES_PER_CALL, (i + 1) * ISSUES_PER_CALL))

/**
 * The calls that push these beads. bd links the issues of parent-child and
 * `blocks` pairs pushed in ONE call (sub-issue, blocked-by), even when a
 * bead's own update failed. The link touches the issue, so GitHub would read
 * as the newer side and the next pull would revert the edit that never landed.
 * bd has no switch for it, so such a pair never shares a call.
 */
const LINKED_DEPENDENCIES = ['parent-child', 'blocks']
export const pushBatches = (ids, beads) => {
  const related = new Map(ids.map(id => [id, new Set()]))
  for (const b of beads)
    for (const d of b.dependencies ?? []) {
      if (!LINKED_DEPENDENCIES.includes(d.type)) continue
      related.get(b.id)?.add(d.depends_on_id)
      related.get(d.depends_on_id)?.add(b.id)
    }
  const batches = []
  for (const id of ids) {
    const open = batches.find(batch => batch.length < ISSUES_PER_CALL && !batch.some(other => related.get(id).has(other)))
    if (open) open.push(id)
    else batches.push([id])
  }
  return batches
}

// One owner for "push these beads out, or pull them in". Returns the
// concatenated bd output.
const syncIssues = (direction, batches, env, { dryRun = false } = {}) => {
  // No batch must never reach bd as a bare `--pull-only` — that would be a bulk pull.
  if (!batches.length) return ''
  let out = ''
  try {
    for (const ids of batches)
      out += run('bd', ['github', 'sync', direction, '--issues', ids.join(','), ...(dryRun ? ['--dry-run'] : [])], { env }) + '\n'
  } finally {
    // bd's sync writes refs and pulled rows without a Dolt commit, and `bd dolt
    // push` sends only commits. A clone of the remote would see a linked bead
    // as unlinked and mint it again. A failed sync may have written too.
    if (!dryRun) run('bd', ['dolt', 'commit', '-m', `bd-github-sync: ${direction.slice(2)}`], { env })
  }
  return out
}

// One GraphQL call per chunk reads the comment bodies of every commented
// bead's issue, up to COMMENT_READS_AT_ONCE chunks at a time: GitHub resolves
// the aliases of one query in turn, so a run costs about one chunk's time, not
// one request per issue or per chunk. An issue past the first page costs one
// more query per page. Returns number → { bodies } | null (not an issue).
const COMMENT_PAGE = 100
const GRAPHQL_CHUNK = 50
const COMMENT_READS_AT_ONCE = 8
const commentsField = after => `comments(first: ${COMMENT_PAGE}${after ? `, after: "${after}"` : ''}) { pageInfo { hasNextPage endCursor } nodes { body } }`
const fetchIssueComments = async (numbers, env) => {
  const byNumber = new Map()
  const size = Math.min(GRAPHQL_CHUNK, Math.ceil(numbers.length / COMMENT_READS_AT_ONCE))
  const chunks = []
  for (let i = 0; i < numbers.length; i += size) chunks.push(numbers.slice(i, i + size))
  const readChunk = async chunk => {
    const repo = await graphqlRepository(chunk.map(n => `i${n}: issue(number: ${n}) { ${commentsField()} }`).join(' '), env)
    for (const n of chunk) {
      const issue = repo[`i${n}`]
      if (!issue) {
        byNumber.set(n, null)
        continue
      }
      // Every page is read: a marker beyond the first would otherwise not
      // count, and a backfill that crosses the page boundary — which the
      // per-run post cap can produce — would re-post its oldest comments.
      const bodies = issue.comments.nodes.map(c => c.body)
      let page = issue.comments.pageInfo
      while (page.hasNextPage) {
        const more = (await graphqlRepository(`issue(number: ${n}) { ${commentsField(page.endCursor)} }`, env)).issue
        if (!more) throw new Error(`issue #${n} vanished between comment pages`)
        bodies.push(...more.comments.nodes.map(c => c.body))
        page = more.comments.pageInfo
      }
      byNumber.set(n, { bodies })
    }
  }
  await inPool(chunks, COMMENT_READS_AT_ONCE, readChunk)
  return byNumber
}

// Bead comments → issue comments, one way and append-only: bd's sync carries
// comments in neither direction (nothing in its GitHub client, mapper or
// tracker reads or writes them), so a mirrored comment never comes back as a
// new bead comment. The beads come from one `bd export`
// (exportBeads), so nothing is read per bead. Posts are paced under GitHub's
// content-creation limit (80/min), and a bead stops at its first failed post
// so the thread keeps bead order; the next run resumes where it stopped.
// Every failure is a report line, never a throw: a throw here would swallow
// the report of the steps before it.
//
// Accepted race: two clones syncing the same unmirrored comment inside one
// read-to-post window post it twice — the lock is per clone, and a duplicate
// is visible and deletable; a cross-device claim is more machinery than that
// warrants.
const POST_PAUSE_MS = 800
// Keeps a draining run's pacing to about 25s, well inside the SessionEnd
// hook's time limit; the rest resumes next run. The env override exists for
// the process tests.
const POST_CAP = Number(process.env.KM_MIRROR_POST_CAP) || 30
const mirrorComments = async ({ beads, reread, issueByNumber, mintedNumbers, skipIds, env, dryRun }) => {
  // A ref is trusted only where the run-start listing shows an issue, or
  // where this run's push minted it: a ref pointed at a PR or a deleted
  // issue would otherwise turn a bead id into a confidently wrong #N,
  // whether as a destination or a reference. PRs share the number sequence,
  // so a number beyond the listing's last proves nothing by itself.
  const isIssue = n => issueByNumber.has(n) || mintedNumbers.has(n)
  // A skipped bead is also held as a REFERENCE: a cross-reference touches
  // its issue as a post does.
  const numberByBeadId = new Map(
    beads.map(b => [b.id, issueNumberFromRef(b.external_ref)]).filter(([id, n]) => n && isIssue(n) && !skipIds.has(id)),
  )
  const holdIds = new Set([...beads.filter(b => !b.external_ref).map(b => b.id), ...skipIds])
  const report = []
  const commented = []
  for (const b of beads) {
    if (!b.comments?.length) continue
    // skipIds: beads whose push did not land this run. A post makes GitHub the
    // newer side, and the next pull would take GitHub's copy over that row.
    if (skipIds.has(b.id)) report.push(`SKIPPED comments of ${b.id}: GitHub does not hold its local row this run — a post would let the next pull overwrite it`)
    else if (numberByBeadId.has(b.id)) commented.push(b)
    else if (b.external_ref) report.push(`SKIPPED comments of ${b.id}: its external_ref does not point at an issue of this repo (a PR, or deleted) — fix the ref`)
  }
  if (!commented.length) return { report }
  let ghComments
  try {
    ghComments = await fetchIssueComments(commented.map(b => numberByBeadId.get(b.id)), env)
  } catch (e) {
    return { report: [...report, `FAILED to read GitHub comments (${e.message}) — comment mirror skipped this run`] }
  }
  let posts = 0
  let fresh = null
  for (const bead of commented) {
    if (posts >= POST_CAP) {
      report.push(`comment mirror stopped at ${POST_CAP} post(s) this run — the rest resumes next run`)
      break
    }
    const number = numberByBeadId.get(bead.id)
    const issue = ghComments.get(number)
    // Defence in depth behind isIssue: the listing is minutes old, and a
    // number minted this run is trusted unseen.
    if (!issue) {
      report.push(`SKIPPED comments of ${bead.id}: #${number} is not an issue (a PR, or deleted) — mis-pointed external_ref`)
      continue
    }
    // Exact, id by id: a marker-shaped comment that is not one of this bead's
    // comments (a pasted marker, two beads on one issue) counts for nothing.
    const pending = planCommentMirror(bead.comments, mirroredCommentIds(issue.bodies))
    if (!pending.length) continue
    // A bead stops at the first comment that cannot go (unpublishable, or a
    // failed post) so the thread keeps bead order; the rest wait for the next
    // run.
    const publishable = []
    for (const c of pending) {
      const { body, unmapped, leftover } = mirrorCommentBody(c, numberByBeadId, holdIds)
      if (unmapped.length) {
        report.push(`SKIPPED comment ${c.id} of ${bead.id}: it names bead(s) not referenceable this run (${unmapped.join(', ')}) — ${pending.length - publishable.length} left for the next run`)
        break
      }
      publishable.push({ id: c.id, body, leftover })
    }
    if (!publishable.length) continue
    if (dryRun) {
      report.push(`[dry-run] would mirror ${publishable.length} comment(s) of ${bead.id} to #${number}`)
      continue
    }
    // Re-read once, right before the first post: a bead another worktree
    // edited during the run holds a row GitHub does not have yet, and a post
    // would make GitHub the newer side for the next pull. It waits a run.
    // Accepted: an edit landing while the loop itself posts — a check before
    // every post would still leave the gap to that post, at a tracker read
    // apiece; it is the header's never-pushed-edit trade.
    if (!fresh)
      try {
        fresh = new Map((await reread()).map(r => [r.id, r]))
      } catch (e) {
        report.push(`FAILED to re-read the beads before posting (${e.message}) — comment mirror stopped this run`)
        break
      }
    if (fresh.get(bead.id)?.updated_at !== bead.updated_at) {
      report.push(`SKIPPED comments of ${bead.id}: edited during this run — they go out with the next run, after its push`)
      continue
    }
    let posted = 0
    for (const { id, body, leftover } of publishable) {
      if (posts >= POST_CAP) break
      if (posts++) pause(POST_PAUSE_MS)
      const ok =
        tryRun('gh', ['api', '-X', 'POST', `repos/${REPO}/issues/${number}/comments`, '--input', '-'], {
          env,
          input: JSON.stringify({ body }),
          stdio: ['pipe', 'pipe', 'pipe'],
        }) !== null
      if (!ok) {
        report.push(`FAILED to mirror comment ${id} of ${bead.id} to #${number} — ${pending.length - posted} left for the next run`)
        break
      }
      posted++
      mintsAndPosts++
      // The body is on GitHub now, which is the only copy anyone can edit —
      // so this is a report, not a refusal (see rewriteBeadIds).
      if (leftover.length)
        report.push(`posted comment ${id} of ${bead.id} to #${number} with bead id(s) it could not resolve (${leftover.join(', ')}) — in code, or unknown here; edit the GitHub comment if they should read as issue numbers`)
    }
    const capped = posted < publishable.length && posts >= POST_CAP
    if (posted) report.push(`mirrored ${posted} comment(s) of ${bead.id} to #${number}${capped ? ` — ${publishable.length - posted} left for the next run (post cap)` : ''}`)
  }
  return { report }
}

// ---------------------------------------------------------------------------
// Run log: the slow-sync alarm's input
// ---------------------------------------------------------------------------

// Each real run appends two lines to the main checkout's .beads/ (per device,
// gitignored as a *.log): a `start` as it begins, and as it ends either its
// record — whether it finished, how long it took, the slowest spawns — or a
// `skipped` when it never took the lock (a wait that was another run's).
// Appends only: runs in several worktrees start and end outside the sync lock,
// and appending is what keeps one from writing over another's line. Readers
// fold the pair by id (foldRunLog). SessionEnd output reaches nobody, so this
// log is the only place a failing or slowing sync shows; the SessionStart hook
// reads it (syncAlarm). What it cannot see is a sync that never starts — no
// hook fires, or the script cannot load — which leaves no line at all.
export const SYNC_RUN_LOG = join('.beads', 'github-sync-runs.log')
// Several times a converged run on the live tracker, leaving room for a run
// that also pushes, closes and re-reads. The override is for the process tests.
const SLOW_SYNC_MS = process.env.KM_BD_SYNC_BUDGET_MS ? Number(process.env.KM_BD_SYNC_BUDGET_MS) : 15_000
// Added per issue minted and per comment posted: each is a GitHub write, both
// arrive by the dozen (a filing session, a comment backlog), and each happens
// once per item, so no step that repeats work every run can hide behind the
// allowance.
export const BUDGET_PER_MINT_OR_POST_MS = 1_500
// About a month of runs: enough to see a step that grows with the tracker,
// which a few days of runs would not show.
const RUN_LOG_KEEP = 2_000
const DID_NOT_FINISH = 'did not finish (killed or crashed)'
const seconds = ms => `${(ms / 1000).toFixed(1)}s`
const budgetOf = record => `${Math.round(record.budgetMs / 1000)}s`
// The one definition, for the line a run prints and for the alarm: what the
// run spent working, against the budget it ran under.
const activeMs = record => record.ms - record.idleMs
const overBudget = record => activeMs(record) > record.budgetMs
const spawnSummary = spawns => spawns.map(s => `${s.cmd}${s.calls > 1 ? ` ×${s.calls}` : ''} ${seconds(s.ms)}`).join(', ')

const appendRunLog = (root, entry) => {
  try {
    appendFileSync(join(root, SYNC_RUN_LOG), JSON.stringify(entry) + '\n')
  } catch {
    // The log is telemetry: losing a line must never fail the sync it describes.
  }
}

// Called under the sync lock, and only once the log is twice the kept length.
// Accepted: a line another run appends while this rewrite runs is lost.
const trimRunLog = root => {
  try {
    const path = join(root, SYNC_RUN_LOG)
    const lines = tryRead(path).split('\n').filter(Boolean)
    if (lines.length > 2 * RUN_LOG_KEEP) writeFileSync(path, lines.slice(-RUN_LOG_KEEP).join('\n') + '\n')
  } catch {
    // Telemetry, as above.
  }
}

// Logs this run's start, and returns what logs its end: `{}` when the run
// finished, `{ failure }` when it failed, `{ skipped }` when it never took the
// lock. Timed from process start: what the user waits on includes node and
// the probes, not just the steps.
const openRunRecord = root => {
  const id = `${process.pid}-${Math.round(performance.timeOrigin)}`
  const at = new Date().toISOString()
  appendRunLog(root, { id, event: 'start', pid: process.pid, at, budgetMs: SLOW_SYNC_MS })
  return ({ failure, skipped }) => {
    if (skipped) return appendRunLog(root, { id, event: 'skipped' })
    const record = {
      id,
      event: 'end',
      at,
      budgetMs: SLOW_SYNC_MS + mintsAndPosts * BUDGET_PER_MINT_OR_POST_MS,
      mintsAndPosts,
      ms: Math.round(performance.now()),
      idleMs: Math.round(idleMs),
      ok: !failure,
      ...(failure && { failure }),
      spawns: [...spawnTimes]
        .map(([cmd, intervals]) => ({ cmd, calls: intervals.length, ms: Math.round(coveredMs(intervals)) }))
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 5),
    }
    if (!failure && overBudget(record))
      console.log(
        `bd-github-sync: slow run — ${seconds(activeMs(record))} against a ${budgetOf(record)} budget; ` +
          `slowest: ${spawnSummary(record.spawns)}${record.idleMs ? `; plus ${seconds(record.idleMs)} of deliberate waits` : ''}`,
      )
    appendRunLog(root, record)
  }
}

// Every run the log holds, as its end record, in the order the runs ENDED —
// runs queued on the lock start in one order and take it in another, and the
// alarm reads the sequence they actually ran in. A skipped run is dropped; a
// start with no end is a run still going while its process lives and it is
// not stale (left out), or one that was killed or crashed, placed where it
// started. A line with no id — an older build's — stands as a run of its own.
export const foldRunLog = (logText, isAlive = pidAlive, now = Date.now()) => {
  const slots = new Map()
  String(logText ?? '')
    .split('\n')
    .forEach((line, at) => {
      let r
      try {
        r = JSON.parse(line)
      } catch {
        return
      }
      if (!r || typeof r !== 'object' || Array.isArray(r)) return
      const key = typeof r.id === 'string' ? r.id : Symbol('unkeyed')
      if (!slots.has(key)) slots.set(key, {})
      const slot = slots.get(key)
      if (r.event === 'start') Object.assign(slot, { start: r, startAt: at })
      else Object.assign(slot, { end: r, endAt: at })
    })
  return [...slots.values()]
    .flatMap(({ start, startAt, end, endAt }) => {
      if (end) return end.event === 'skipped' ? [] : [{ record: end, at: endAt }]
      if (Number.isInteger(start.pid) && isAlive(start.pid) && now - Date.parse(start.at) < STALE_RUN_MS) return []
      return [{ record: { ...start, ms: 0, idleMs: 0, ok: false, failure: DID_NOT_FINISH, spawns: [] }, at: startAt }]
    })
    .sort((a, b) => a.at - b.at)
    .map(({ record }) => record)
}

// A record as the alarm may use it, or null: the log is per-device text that
// older builds and damaged writes also left behind, and formatting must only
// ever see the shape openRunRecord writes. `failure` is null for a run that
// finished.
const parseRunRecord = r => {
  if (typeof r?.ms !== 'number' || typeof r.budgetMs !== 'number') return null
  return {
    at: typeof r.at === 'string' ? r.at : 'unknown',
    ms: r.ms,
    idleMs: typeof r.idleMs === 'number' ? r.idleMs : 0,
    budgetMs: r.budgetMs,
    failure: r.ok === false ? (typeof r.failure === 'string' ? r.failure : 'failed') : null,
    spawns: (Array.isArray(r.spawns) ? r.spawns : []).filter(s => typeof s?.cmd === 'string' && typeof s.ms === 'number'),
  }
}

// Two bad runs in a row, not one: a single failure or slow run is as often
// GitHub having a bad minute as a regression. The latest run decides which of
// the two it reports. Total over any text — it runs at session start, which
// must never break.
export const syncAlarm = (logText, isAlive = pidAlive, now = Date.now()) => {
  const runs = foldRunLog(logText, isAlive, now).map(parseRunRecord).filter(Boolean)
  const lastTwo = runs.slice(-2)
  const bad = record => record.failure !== null || overBudget(record)
  if (lastTwo.length < 2 || !lastTwo.every(bad)) return ''
  const [previous, latest] = lastTwo
  if (latest.failure !== null)
    return (
      (previous.failure !== null
        ? `⚠ bd-github-sync has failed its last two runs (latest ${latest.at}): ${latest.failure}.`
        : `⚠ bd-github-sync's latest run failed (${latest.at}): ${latest.failure}, after one that took ` +
          `${seconds(activeMs(previous))} against its ${budgetOf(previous)} budget.`) +
      ` The beads↔GitHub mirror is not syncing until that is fixed — tell the user.`
    )
  return (
    `⚠ bd-github-sync is over budget: ` +
    (previous.failure === null
      ? `the last two runs took ${seconds(activeMs(previous))} and ${seconds(activeMs(latest))} against budgets of ` +
        `${budgetOf(previous)} and ${budgetOf(latest)}`
      : `the latest run took ${seconds(activeMs(latest))} against its ${budgetOf(latest)} budget, after one that failed ` +
        `(${previous.failure})`) +
    ` (latest ${latest.at}). Slowest spawns in the latest: ${spawnSummary(latest.spawns)}. A converged run is a fixed ` +
    `handful of reads (pinned by "makes only the fixed reads on a converged run" in scripts/bd-github-sync.test.ts), ` +
    `and a run's budget already grows by ${seconds(BUDGET_PER_MINT_OR_POST_MS)} for each issue it minted and comment ` +
    `it posted — tell the user, and find where the time went before runs start being cut off by the SessionEnd ` +
    `hook's time limit.`
  )
}

export const readSyncAlarm = root => syncAlarm(tryRead(join(root, SYNC_RUN_LOG)))

// ---------------------------------------------------------------------------
// The sync sequence
// ---------------------------------------------------------------------------

const refuseUnverifiedBd = () => {
  const version = bdVersion(probeBdVersion())
  // Exactly '1', like the two hook escapes, which match a literal `=1`:
  // read for truthiness, `KM_BD_VERSION_OK=0` would turn the refusal OFF.
  if (process.env.KM_BD_VERSION_OK !== '1' && !VERIFIED_BD_VERSIONS.includes(version))
    throw new Error(
      `refusing to sync: these guards were verified against bd ${VERIFIED_BD_VERSIONS.join(', ')}, and bd reports ` +
        `${version ?? 'a version this could not read'}. Re-verify them against the new engine before syncing (the bd ` +
        `upgrade issue carries the checklist), then add the version here. KM_BD_VERSION_OK=1 proceeds anyway.`,
    )
}

const runSync = async ({ quiet = false, dryRun = false } = {}) => {
  const pre = preconditions()
  // No beads DB here (a fresh clone, a cloud session): nothing to sync, and
  // nowhere to log it.
  if (!pre.root) {
    if (!quiet) console.log(`bd-github-sync: skipped (${pre.reason})`)
    return { skipped: pre.reason }
  }
  const { env } = pre

  const syncSteps = async () => {
    trimRunLog(pre.root)
    // Every read of the tracker is one `bd export` — the only row carrying
    // assignee, labels, closed_at and comments — taken again only after a step
    // that WROTE: a converged run reads it once. The first runs under the
    // issue listing, the run's longest read.
    const [{ issueByNumber, maxKnownIssueNumber }, preBeads] = await settleAll([fetchIssues(env), exportBeads(env)])
    const report = []
    // The km→#N mapping for every issue this run's push minted. Printed
    // IMMEDIATELY, not via the end-of-run report: any later step failing
    // would swallow the report, and by the next run the bead already carries
    // its ref, so the mapping would never be printed at all. Returns what it
    // printed, for the comment mirror.
    const printMinted = post => {
      const minted = planMintedRefs(preBeads, post)
      for (const { id, number } of minted) console.log(`bd-github-sync: minted: ${id} → #${number}`)
      return minted
    }

    // 1. Adopt GitHub-side closes BEFORE pushing (see header). A failed close
    // leaves an open bead that the push would use to re-open the issue, so
    // any failure here aborts the whole run.
    const closes = planCloseReconciliation(preBeads, issueByNumber)
    const closeFailures = []
    for (const { id, number } of closes) {
      if (dryRun) {
        report.push(`[dry-run] would close ${id} (issue #${number} was closed on GitHub)`)
      } else if (
        // --force: bd refuses to close a bead with an open child, an open
        // blocker or another actor's claim, and a GitHub close is
        // authoritative here, as it is for bd's own pull.
        tryRun('bd', ['close', id, '--force', '-r', `Closed on GitHub (issue #${number}); reconciled by bd-github-sync.`], { env }) !== null
      ) {
        report.push(`closed ${id} (issue #${number} was closed on GitHub)`)
      } else {
        closeFailures.push(id)
      }
    }
    if (closeFailures.length)
      throw new Error(
        `aborting before push: could not adopt GitHub closes for ${closeFailures.join(', ')}` +
          (report.length ? ` (already applied: ${report.join('; ')})` : ''),
      )
    // Re-read after the closes: a close bumps updated_at, and the pre-adoption
    // row would look converged to the push plan below. A dry run makes no
    // closes, so the rows it would have bumped are added to the push by hand.
    const exported = closes.length && !dryRun ? await exportBeads(env) : preBeads
    const dryRunBumped = dryRun ? closes.map(c => c.id) : []

    // 1.2 A bead whose re-apply would lose something is WITHHELD from the pull
    // (planLossyReapplies names it and why). Reported, but never counted as
    // news: withholding changes nothing on either side and recurs for as long
    // as the divergence does, so letting it answer "did anything change"
    // would un-quiet every SessionEnd run.
    const withheld = planLossyReapplies(exported, issueByNumber)
    const routine = new Set()
    for (const { id, number, losses, overwrites } of withheld) {
      const line =
        `withheld ${id} (#${number}) from the pull: it would lose ${losses.join(', ')} (#955)` +
        (overwrites.length
          ? `; its ${overwrites.join(', ')} also differ(s) on GitHub and the bead's next push sends the local value — compare them by hand`
          : '')
      // Only the content-identical withhold is routine. One that also names a
      // GitHub-side divergence is the warning that makes the trade visible —
      // a later push sends the local value over it — so it must survive --quiet.
      if (!overwrites.length) routine.add(line)
      report.push(line)
    }

    // 1.5 Push local-newer and not-yet-linked rows out (planPrePullPush). The
    // push and the pull get disjoint sets: the pull is never handed a bead the
    // push was — the local-newer rule in planPullSet covers most of them, and
    // the push set itself covers the rest (a bead with no timestamp goes to
    // the push unjudged).
    const pushSet = [...new Set([...planPrePullPush(exported, issueByNumber), ...dryRunBumped])]
    const pullExcluded = new Set([...withheld.map(w => w.id), ...pushSet])
    const pushed = pushSet.length > 0 && !dryRun
    const unlanded = new Set()
    let pushErr = null
    if (dryRun) {
      report.push(`[dry-run] would push ${pushSet.length} bead(s) out before the pull${pushSet.length ? `: ${pushSet.join(', ')}` : ''}`)
    } else if (pushed) {
      try {
        // Zero-count lines stay out of the report: they would flip `changed`
        // below and un-quiet every converged SessionEnd run.
        const pushOut = syncIssues('--push-only', pushBatches(pushSet, exported), env)
        report.push(...pushOut.split('\n').filter(l => /Pushed|Created|Updated/.test(l) && /[1-9]/.test(l)).map(l => `pre-pull: ${l.trim()}`))
      } catch (e) {
        pushErr = e
      }
    }
    // Re-read after a push: it mints refs — and a failed push may have minted
    // some too (an earlier chunk, or bd aborting midway). The km→#N mapping is
    // this run's only record of what it minted: once the next run's read shows
    // a ref as pre-existing it is unrecoverable, so it prints before anything
    // else can fail, a read that fails says so, and the push's own failure
    // outranks the read's.
    let freshBeads = exported
    if (pushed)
      try {
        freshBeads = await exportBeads(env)
      } catch (e) {
        console.error('bd-github-sync: could not re-read beads — any km→#N mapping this push minted is unprinted')
        throw pushErr ?? e
      }
    const minted = printMinted(freshBeads)
    mintsAndPosts += minted.length
    if (pushErr) throw pushErr

    // 1.55 Which pushes landed, judged by content on a fresh read: bd only
    // warns on a failed PATCH, and its push cache can skip a bead equal to its
    // last push. An unlanded row is held out of the comment mirror (skipIds).
    // A listing that cannot be read leaves every linked handed bead unlanded —
    // the direction that only delays a post.
    if (pushed) {
      const handed = new Set(pushSet)
      const linkedHanded = exported.filter(b => handed.has(b.id) && issueByNumber.has(issueNumberFromRef(b.external_ref)))
      let afterPush = null
      if (linkedHanded.length)
        try {
          afterPush = (await fetchIssues(env, linkedHanded.map(b => issueNumberFromRef(b.external_ref)))).issueByNumber
        } catch (e) {
          report.push(`FAILED to re-read the pushed issues (${e.message}) — treating ${linkedHanded.map(b => b.id).join(', ')} as unlanded this run`)
        }
      const notLanded = afterPush
        ? planUnlandedPushes(linkedHanded, afterPush)
        : linkedHanded.map(b => ({ id: b.id, number: issueNumberFromRef(b.external_ref) }))
      for (const { id, number } of notLanded) {
        unlanded.add(id)
        if (afterPush) report.push(`push did not land for ${id} (#${number}): GitHub still differs from the local row`)
      }
    }

    // Every step below that writes from a bead's state plans on a read taken
    // right before it, whenever it has anything to do: another worktree can
    // edit a bead at any point in the run, and a plan from an earlier read
    // acts on the old row. A step with nothing to do pays no re-read.
    let latest = freshBeads
    const planFresh = async plan => {
      if (dryRun || !plan(latest).length) return plan(latest)
      latest = await exportBeads(env)
      return plan(latest)
    }

    // 2. The pull: a bead another worktree edited since the push was planned
    // is newer locally by now, and planPullSet leaves it out.
    // Pull-only: a push leg would bypass planPrePullPush's selection.
    const pullSet = await planFresh(beads => planPullSet(beads, issueByNumber, pullExcluded).pull)
    const { unadopted } = planPullSet(latest, issueByNumber, pullExcluded)
    if (unadopted.length) {
      // Numbers only: this output reaches agents, and the titles are a stranger's text.
      const line = `not imported, filed by outside contributors: ${unadopted.map(n => `#${n}`).join(', ')} — label an issue ${ADOPT_LABEL} to let it in`
      routine.add(line)
      report.push(line)
    }
    const syncOut = syncIssues('--pull-only', pullBatches(pullSet), env, { dryRun })
    const syncSummary = syncOut
      .split('\n')
      .filter(l => /Pulled|Pushed|Created|Updated|dry-run/.test(l))
      .map(l => l.trim())
    report.push(...syncSummary)
    if (pullSet.length && !dryRun) latest = await exportBeads(env)
    const postBeads = latest

    // 3. Priorities for beads this run's pull created (header 2), pushed back.
    const preById = new Map(preBeads.map(b => [b.id, b]))
    if (dryRun) report.push('[dry-run] priority derivation not simulated — it needs the post-sync state')
    const fixes = planPriorityFixes(preById, postBeads, issueByNumber)
    for (const { id, to } of fixes) {
      if (!dryRun) run('bd', ['update', id, '-p', String(to)], { env })
      report.push(`priority ${id} → ${to} (derived from its labels)`)
    }
    if (fixes.length && !dryRun) syncIssues('--push-only', pushBatches(fixes.map(f => f.id), postBeads), env)

    // 4. Carry bead closes out to issues still open, via gh (header 3 says
    // how one stays open).
    // A bead reopened in another worktree meanwhile is no longer a candidate.
    const closePushes = await planFresh(beads => planClosePushes(beads, issueByNumber, maxKnownIssueNumber))
    for (const { id, number } of closePushes) {
      if (dryRun) {
        report.push(`[dry-run] would close issue #${number} to match closed bead ${id}`)
        continue
      }
      // Verify the target just before acting: issues and PRs share one number
      // sequence and `gh issue close` happily closes a PR, so a mis-pointed
      // ref (or the beyond-max inference) must never act blind. Also skips
      // targets that converged since the fetch.
      let target = null
      try {
        target = JSON.parse(tryRun('gh', ['api', `repos/${REPO}/issues/${number}`], { env }) ?? 'null')
      } catch {}
      if (!target) {
        report.push(`FAILED to inspect #${number} (bead ${id}) — leaving it alone`)
        continue
      }
      if (target.pull_request) {
        report.push(`SKIPPED #${number}: it is a pull request — bead ${id} carries a mis-pointed external_ref`)
        continue
      }
      if (target.state === 'closed') continue
      const ok = tryRun('gh', ['issue', 'close', String(number), '--repo', REPO, '--reason', 'completed'], { env }) !== null
      report.push(ok ? `closed issue #${number} to match closed bead ${id}` : `FAILED to close issue #${number} (bead ${id}) — close it by hand or re-run`)
    }

    // 5. Mirror bead comments onto their issues (mirrorComments). It runs
    // after the push, because a post bumps the issue past the local row and
    // the push is handed only local-newer rows; and after the pull, so a
    // GitHub-side edit waiting on a bead is imported before the post. A bead
    // whose local row GitHub does not hold this run is skipped (skipIds).
    // postBeads already carries this run's minted refs, and no step since it
    // touches a ref or a comment.
    const mirror = await mirrorComments({
      beads: latest,
      reread: () => exportBeads(env),
      issueByNumber,
      mintedNumbers: new Set(minted.map(m => m.number)),
      skipIds: unlanded,
      env,
      dryRun,
    })
    report.push(...mirror.report)

    // "Changed" means an action was reported — a close-push candidate that
    // turned out converged (silent continue above) must not un-quiet a run.
    const actionReported = report.some(l => !syncSummary.includes(l) && !routine.has(l))
    const changed = actionReported || syncSummary.some(l => /[1-9]/.test(l))
    if (!quiet || changed) console.log(['bd-github-sync:', ...report].join('\n  '))
    // FAILED is the report's word for a step it could not do (a post, a close,
    // a read); the run is on record as failed, since the report reaches nobody
    // and the same failure can recur every run. What the report states as
    // expected — a withheld bead, a push that did not land — is not a failure.
    return { failures: report.filter(l => l.startsWith('FAILED')) }
  }

  // Everything from here is on record, a refusal or a missing token included:
  // a sync that cannot run is the failure the alarm most needs to see.
  const closeRecord = dryRun ? () => {} : openRunRecord(pre.root)
  let outcome = { failure: DID_NOT_FINISH }
  try {
    if (!pre.ok) {
      outcome = { failure: pre.reason }
      if (!quiet) console.log(`bd-github-sync: skipped (${pre.reason})`)
      return { skipped: pre.reason }
    }
    refuseUnverifiedBd()
    const result = await withLock(pre.root, syncSteps)
    const failures = result.failures ?? []
    outcome = result.skipped
      ? { skipped: true }
      : failures.length
        ? { failure: `${failures[0].slice(0, 300)}${failures.length > 1 ? ` (+${failures.length - 1} more)` : ''}` }
        : {}
    if (result?.skipped && !quiet) console.log(`bd-github-sync: skipped (${result.skipped})`)
    return result
  } catch (e) {
    outcome = { failure: String(e.message ?? e).split('\n')[0].slice(0, 300) }
    throw e
  } finally {
    closeRecord(outcome)
  }
}

// ---------------------------------------------------------------------------
// PreToolUse(Bash) hook mode
// ---------------------------------------------------------------------------

// These stay `process.exit`: control-flow escapes from a nested call stack,
// with PreToolUse reading the code. Safe because truncation is a size
// question, not a stream one — measured on Linux node 26, one console.error
// survives to ~1200 lines, and a deny message is two orders under that. The
// sync path, which relays a whole run's mappings, is the one that converted.
const allow = () => process.exit(0)

// Why this hook cannot read a message path, as the fact it saw — or null when
// it can. One stat decides it, so the fact and the verdict cannot disagree,
// and nothing here throws: a throw out of the hook would allow the commit
// (see the entry point), where this must block.
const unreadableFact = p => {
  let stat
  try {
    stat = statSync(p)
  } catch (e) {
    return e?.code === 'ENOENT' ? 'does not exist at hook time' : `cannot be examined by this hook (${e?.code ?? 'error'})`
  }
  if (stat.isDirectory()) return 'is a directory'
  if (!stat.isFile()) return 'is not a regular file'
  try {
    accessSync(p, constants.R_OK)
    return null
  } catch {
    return 'is not readable by this hook'
  }
}
// The report prints what the hook found at each path and whether the
// command's own text redirects into it (a file it writes after this hook
// ran) — never a cause, which is the reader's to draw.
const commandWrites = (cmd, value) =>
  new RegExp(String.raw`(?:>|\btee(?:\s+-\S+)*\s+)\s*(['"]?)${escapeRegExp(value)}\1(?=[\s;&|)]|$)`).test(cmd)
const unreadableMessageFilesReport = (files, cmd, cwd) =>
  [
    'Commit message file(s) this gate reads before the commit runs, to check close keywords, and could not read:',
    ...files.map(({ value, path, fact }) => `  ${path}: ${fact}${commandWrites(cmd, value) ? '; this command writes it' : ''}`),
    ...(files.some(({ value }) => !isAbsolute(value) && !isHomePath(value))
      ? [`(relative paths resolved against ${cwd})`]
      : []),
    'A KM_ISSUE_REFS_OK=1 prefix attests the references and skips this read.',
  ].join('\n')

// When this session began: the earliest timestamp in its transcript's head —
// not the first, since a resumed transcript of some versions opens with a
// queue entry stamped at resume, ahead of the history it copies. Not the
// file's birth time either, which Linux can report as its ctime: for a
// transcript, the last append. A subagent's transcript sits in
// <session>/subagents/, and its session began with the main transcript beside
// that directory. Unknown without a readable transcript.
const TRANSCRIPT_HEAD_BYTES = 1024 * 1024
const sessionStartedMs = ({ transcript_path: p }) => {
  if (typeof p !== 'string' || !p) return undefined
  const main = basename(dirname(p)) === 'subagents' ? `${dirname(dirname(p))}.jsonl` : p
  let head
  try {
    const fd = openSync(main, 'r')
    try {
      const buf = Buffer.alloc(TRANSCRIPT_HEAD_BYTES)
      head = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
  const stamps = [...head.matchAll(/"timestamp":"([^"]+)"/g)].map(m => Date.parse(m[1])).filter(Number.isFinite)
  return stamps.length ? Math.min(...stamps) : undefined
}

// A body file another session could have written, as the fact found at its
// path. Every session writes to the shared /tmp/claude-<uid>/, so a name there
// outside this session's own scratchpad can hold another session's text; and
// a file older than this session was written by none of its calls. Either way
// it is what a retry of a blocked compound ships: the compound that would have
// rewritten it never ran. A payload naming no session is held to any
// session's scratchpad: <project>/<session-id>/ or the host's short s/<n>/.
const SHARED_TMP = /^\/(?:private\/)?tmp\/claude-[^/]+\//
const longScratchpad = sessionId => new RegExp(String.raw`^\/(?:private\/)?tmp\/claude-[^/]+\/[^/]+\/${sessionId}\/scratchpad\/`)
const withoutPrivate = path => path.replace(/^\/private(?=\/tmp\/)/, '')
// The short layout's <n> is not the session id, so this session's is the
// payload's scratchpad_dir: the path its system prompt names.
const isOwnScratchpadPath = (path, { session_id: sessionId, scratchpad_dir: dir }) => {
  if (!isPlainId(sessionId)) return longScratchpad('[^/]+').test(path)
  if (longScratchpad(sessionId).test(path)) return true
  return typeof dir === 'string' && dir !== '' && withoutPrivate(path).startsWith(`${withoutPrivate(dir)}/`)
}
// A variable, a substitution, a glob, a brace list, or a tilde form past `~`
// and `~/` (`~+`, `~-`, `~user`): the file it names is decided by the shell
// after this gate has run, so it is refused, never passed.
const SHELL_EXPANDED = /[$`*?[]|\{[^}]*(?:,|\.\.)[^}]*\}|^~(?!\/|$)/
// In a compound command another step can move to another directory, or make,
// relink or rewrite the body file (`cd`, `ln`, a write) before the publish
// reads it, and telling the steps that run first from the rest would be shell
// parsing. So a file-fed publish passes only as a command of its own; the
// leading `cd <dir> &&` is the one step this gate places.
const isCompound = cmd => shellCommandsWithDepth(withoutCdPrefix(cmd)).filter(s => !s.heredoc).length > 1
// The word a command without chained steps runs, past the leading `cd` and
// its assignments. gh reads a relative name from the directory the command
// runs in, and pr:reply from the one pnpm was started in; behind anything
// else (`env -C dir`, `sudo -D dir`) that directory is the wrapper's to set.
const commandWordOf = cmd =>
  shellCommandsWithDepth(withoutCdPrefix(cmd))
    .find(s => !s.heredoc)
    ?.tokens.find(t => !/^[A-Za-z_]\w*=/.test(t))
const runsInPlace = word => [GH_COMMAND, PACKAGE_MANAGER, SCRIPT_RUNNER, REPLY_FILE].some(re => re.test(word ?? ''))
// The path a body file really names: a symlink's target, so the shared-tmp
// rule judges what gh will read. As written when nothing is there yet.
const realPath = path => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}
const staleBodyFiles = (cmd, cwd, payload) => {
  const values = publishPayloadFiles(cmd)
  if (!values.length) return []
  const dir = cdPrefixDir(cmd)
  const base = dir === undefined ? cwd : resolveBodyPath(dir, cwd, homedir())
  const compound = isCompound(cmd)
  const word = commandWordOf(cmd)
  const startedMs = sessionStartedMs(payload)
  return values.flatMap(value => {
    if (SHELL_EXPANDED.test(value)) return [`${value}: a name the shell expands, so this gate cannot tell which file it names`]
    if (compound) return [`${value}: read by a publish with other commands chained to it, which can make, move or rewrite it first`]
    if (!runsInPlace(word) && !isAbsolute(value) && !isHomePath(value))
      return [`${value}: relative, behind \`${word}\`, which can run the publish in another directory`]
    const path = realPath(resolveBodyPath(value, base, homedir()))
    if (SHARED_TMP.test(path) && !isOwnScratchpadPath(path, payload))
      return [`${path}: in ${path.match(SHARED_TMP)[0]}, which every session shares, and outside this session's scratchpad`]
    if (startedMs === undefined) return []
    let mtimeMs
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch {
      return []
    }
    return mtimeMs < startedMs ? [`${path}: last written ${new Date(mtimeMs).toISOString()}, before this session started`] : []
  })
}

const NOTHING_RAN =
  'BLOCKED — nothing in this command ran: not the publish, and not any file write, git step or other command chained into it.'
// The one shape a file-fed publish passes in, as separate calls.
const COVERED_RECIPE = [
  'Do it as separate tool calls instead:',
  '  1. Write the body with the Write tool to a NEW file in your session scratchpad (the directory your system prompt names; outside Claude Code, any new file only this session writes). Do not reuse a file an earlier attempt meant to write: that call never ran.',
  '  2. Run any other step (git add, commit, push, an edit to the body) as a Bash call of its own.',
  '  3. Publish with ONE bare command and nothing chained to it, for example:',
  '       gh pr create --title "…" --body-file <scratchpad>/pr-body.md',
  '       gh pr comment <N> --body-file <scratchpad>/comment.md',
  '       pnpm pr:reply <pr> <comment-id> <scratchpad>/reply.md --resolve',
  '     A leading `cd <dir> &&` is fine; a trailing `2>&1 | tail` is not.',
].join('\n')
const BOTH_ESCAPES = 'after checking every #N and bead id in the text yourself, re-run with KM_ISSUE_REFS_OK=1 KM_ALLOW_BEAD_IDS=1 prefixed.'
const STALE_ADVICE =
  'Write the text afresh to a new file in your session scratchpad (the directory your system prompt names), in a call of its own — with the Write tool, or a plain `cp` (not `cp -p`) of a file you have checked — and publish that file in a command of its own.'
// `uncovered` is read only when `outside` names text the gate cannot see. The
// escapes never lift a stale file, so with one they come with a new file.
const blockedPublishMessage = ({ stale, uncovered, outside }) => {
  const recipe = Boolean(outside) && uncovered.shell
  const escapes = stale.length ? `with the text in a new file, ${BOTH_ESCAPES}` : BOTH_ESCAPES
  return [
    NOTHING_RAN,
    ...(stale.length
      ? [['Its text would come from a file this session may not have written:', ...stale.map(fact => `  ${fact}`), ...(recipe ? [] : [STALE_ADVICE])].join('\n')]
      : []),
    ...(outside
      ? [
          `This publish is not one the post-publication read-back covers, because of ${uncovered.why}. Its text comes from ${outside}, which this gate cannot read from the command either.`,
          recipe
            ? `${COVERED_RECIPE}\nOr, ${escapes}`
            : `No spelling of that is covered, so put the text inline (\`--body "…"\`, \`-f body=…\`) where this gate can read it, or, ${escapes}`,
        ]
      : []),
  ].join('\n\n')
}

/**
 * One issue/PR's ground truth, memoized per process — tolerant, and
 * distinguishing 'not-found' from null (gh itself broke). The memo matters
 * to the post-publish verifier, which may look the same numbers up for
 * mapping validation and again for the echo table, across several targets,
 * inside a killable hook timeout. Only definite answers are cached.
 */
const ISSUE_LOOKUP_TIMEOUT = 10_000
const issueInfoCache = new Map()
export const fetchIssueInfo = number => {
  if (issueInfoCache.has(number)) return issueInfoCache.get(number)
  const r = spawnSync('gh', ['api', `repos/${REPO}/issues/${number}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: ISSUE_LOOKUP_TIMEOUT,
  })
  let info = null
  try {
    const j = JSON.parse(r.stdout)
    info =
      r.status !== 0
        ? /not found/i.test(j?.message ?? '')
          ? 'not-found'
          : null
        : { title: j.title ?? '', state: j.state ?? '', isPr: Boolean(j.pull_request) }
  } catch {
    info = null
  }
  if (info !== null) issueInfoCache.set(number, info)
  return info
}

// The #N leg of the gate: echo every referenced number's ground truth;
// KM_ISSUE_REFS_OK=1 on the re-run confirms. Also used by
// bd-publish-verify.mjs (mode 'post', where the text already published).
const lookUpRefs = refs => refs.map(number => ({ number, info: fetchIssueInfo(number) }))

// How many references an echo after publication may look up in the time it
// has left. The text is already out by then, so an echo that overran would
// read as a failed publish. Each lookup may take ISSUE_LOOKUP_TIMEOUT, so the
// cap is what the time left divides into; the references past it are counted
// by moreRefsNote. It takes a duration, not a deadline: a caller holding a
// budget passes it whole, where a deadline built from one clock read and
// measured against another loses a lookup to any millisecond between them.
// REFS_CAP is defence in depth: every shipped budget binds first, and it
// keeps a larger one from uncapping the echo.
const REFS_CAP = 15
export const refsCap = msLeft => Math.min(REFS_CAP, Math.max(0, Math.floor(msLeft / ISSUE_LOOKUP_TIMEOUT) - 1))
export const moreRefsNote = (total, cap) => (total > cap ? `\n  …and ${total - cap} more references not echoed` : '')
export const issueRefsTable = (text, refs, mode = 'pre') => buildIssueRefsMessage(lookUpRefs(refs), new Set(closeKeywordRefs(text)), mode)

// Numbers an agent attested with KM_ISSUE_REFS_OK=1. Keyed by the host's
// session id, plus the subagent's id when the call comes from one (subagents
// share their parent's session id, and an attestation is the word of the
// agent that read the table). Kept under the OS temp dir rather than the
// host's own state (whose layout is not ours) or the repo (shared by every
// session in it). No other session reads it, because session ids are
// unique; a resumed session keeps its id and so its attestations; the file
// is left to the OS's temp cleanup. Two hooks racing on it can lose an
// attestation, which costs one extra block.
const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/
const isPlainId = id => typeof id === 'string' && PLAIN_ID.test(id)
const attestationMemo = ({ session_id: sessionId, agent_id: agentId }) => {
  if (!isPlainId(sessionId) || (agentId !== undefined && !isPlainId(agentId))) return null
  const path = join(tmpdir(), 'km-publish-gate', `${agentId === undefined ? sessionId : `${sessionId}.${agentId}`}.json`)
  let attested = new Set()
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'))?.attested
    if (Array.isArray(stored)) attested = new Set(stored.filter(Number.isInteger))
  } catch {
    // no memo yet, or one this hook cannot read: nothing is attested
  }
  const covers = numbers => numbers.every(n => attested.has(n))
  return {
    covers,
    add: numbers => {
      if (covers(numbers)) return
      for (const n of numbers) attested.add(n)
      const staged = `${path}.${process.pid}`
      try {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(staged, JSON.stringify({ attested: [...attested] }))
        renameSync(staged, path)
      } catch {
        // an unwritable memo only means the next repeat blocks as before
        try {
          unlinkSync(staged)
        } catch {
          // nothing was staged
        }
      }
    },
  }
}

// The echo round, unless the session already attested every number: then the
// titles go to the agent as context and the host's own permission flow
// decides. An attestation vouched for a number's identity, not for this use
// of it, so the pass also needs every number to resolve now and no close
// keyword here to draw a warning; otherwise the blocking table, from the
// same lookups.
const echoIssueRefs = (text, refs, memo) => {
  const infos = lookUpRefs(refs)
  const closeNums = new Set(closeKeywordRefs(text))
  if (memo?.covers(refs) && infos.every(ref => isResolved(ref) && referenceWarnings(ref, closeNums).length === 0)) {
    const additionalContext = buildIssueRefsMessage(infos, closeNums, 'attested')
    // writeSync: a pipe write queued behind exit() can be dropped
    writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }))
    allow()
  }
  console.error(buildIssueRefsMessage(infos, closeNums))
  process.exit(2)
}

const hookPrePr = () => {
  let payload = {}
  try {
    payload = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    allow()
  }
  const cmd = payload?.tool_input?.command ?? ''
  if (!cmd) allow()
  const cwd = payload?.cwd ?? process.cwd()
  const memo = attestationMemo(payload ?? {})

  // Message/body files, failing CLOSED on text this gate cannot see: a
  // stdin-fed body would need pipeline simulation (heredoc stdin passes — its
  // content sits in the raw command), and an unreadable file would carry its
  // references unverified. Called from ONE place: the commit leg, and only
  // when the invocation does not also publish.
  const guardedBodies = () => {
    if (hasStdinBody(cmd) && !cmd.includes('<<')) {
      console.error(
        'This command feeds commit text from stdin, which this gate cannot inspect. Use a heredoc (scanned), a file, or an inline flag — or, after verifying the references yourself, re-run with KM_ISSUE_REFS_OK=1 prefixed.',
      )
      process.exit(2)
    }
    const files = bodyFilePaths(cmd).map(value => {
      const path = resolveBodyPath(value, cwd, homedir())
      return { value, path, fact: unreadableFact(path) }
    })
    const unreadable = files.filter(f => f.fact)
    if (unreadable.length) {
      console.error(unreadableMessageFilesReport(unreadable, cmd, cwd))
      process.exit(2)
    }
    return files.map(f => readFileSync(f.path, 'utf8'))
  }

  // The legs below are INDEPENDENT — one invocation can both commit and
  // publish (`git commit -m "Fixes #N" && gh pr comment …`), and a publish
  // match must not swallow the commit check.

  // One flag, not two: every use below recombines them, and matchesPrCommand
  // is matchesAnyPublish's first disjunct — so splitting the api leg out again
  // would suggest a distinction the code does not make.
  const publishes = matchesAnyPublish(cmd)

  // Close keywords in commit messages act when the commit reaches the
  // default branch, and commit text never becomes a GitHub object — but the
  // file scan is command-wide, so when the invocation ALSO publishes, a
  // publish flag (an api field or a body-file) would be misread as a
  // commit-message path. In that case the commit leg scans the raw command
  // only; the files belong to the publish, which the verifier or the blind
  // rule owns. Residual: a commit's own -F file in such a compound goes
  // keyword-unchecked.
  const commitText =
    matchesCommitCommand(cmd) && !allowsIssueRefs(cmd)
      ? [cmd, ...(publishes || !commitsInCommandPosition(cmd) ? [] : guardedBodies())].join('\n')
      : ''
  const commitRefs = commitText ? closeKeywordRefs(commitText) : []

  // A positional target URL (`gh pr comment <url> --body …`) is the command's
  // addressee, not published text — stripped so it does not cost a
  // title-confirmation round. Two guards keep the strip away from published
  // text: the pattern is anchored on `gh` itself, and it only applies at all
  // when the SKELETON confirms an unquoted positional target exists — quoted
  // prose that merely resembles one must keep its refs verified. Residual:
  // prose spelling out a full `gh … <url>` alongside a real positional
  // target also gets stripped — accepted over parsing argument positions.
  const targetUrl = () => /((?:\S*\/)?gh\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*(?:pr|issue)\s+\w+\s+)https?:\/\/\S+/g
  const text = withoutBranchValues(targetUrl().test(commandSkeleton(cmd)) ? cmd.replace(targetUrl(), '$1') : cmd)
  // Uncovered publishes keep the pre-publish checks; covered ones are read
  // back after publication instead (isPostVerifiable, shared with that hook).
  const blind = publishes && !isPostVerifiable(cmd)

  // A KM_ISSUE_REFS_OK=1 run attests exactly what the echo it answers would
  // have shown: a commit's close keywords and every number in a blind
  // publish's scanned text. A message file goes unread under the escape, so
  // its keywords are not recorded; a covered publish echoes nothing.
  if (allowsIssueRefs(cmd))
    memo?.add([...new Set([...(matchesCommitCommand(cmd) ? closeKeywordRefs(cmd) : []), ...(blind ? extractIssueRefs(text) : [])])])

  if (!publishes) {
    if (commitRefs.length === 0) allow()
    return echoIssueRefs(commitText, commitRefs, memo)
  }

  // Two refusals that no escape lifts on its own, reported together so one
  // round fixes both. A body file another session could have written is
  // refused whatever the command's shape (a covered retry is exactly how a
  // stale one ships). An uncovered publish whose text lives OUTSIDE the
  // command blocks outright (#683) until both escapes attest; its readable
  // text gets the refs/ids tables below. The merge COMMIT of a merged PR is
  // read back post-merge by bd-publish-verify regardless, and that hook
  // reports any coverage claim it cannot honour.
  const stale = staleBodyFiles(cmd, cwd, payload ?? {})
  const outside = blind && !(allowsIssueRefs(cmd) && allowsBeadIds(cmd)) ? textOutsideCommand(cmd) : null
  if (stale.length || outside) {
    console.error(blockedPublishMessage({ stale, uncovered: outside ? uncoveredBy(cmd) : null, outside }))
    process.exit(2)
  }

  // Readable text of blind publishes gets the full pre-publish treatment:
  // #N refs echoed with their titles, bead ids denied with the km→#N table.
  // The two escapes stay independent: a command allowed to mention bead ids
  // can still carry a hallucinated issue number, and vice versa.
  const refs = [...new Set([...commitRefs, ...(blind && !allowsIssueRefs(cmd) ? extractIssueRefs(text) : [])])]
  const ids = allowsBeadIds(cmd) ? [] : extractBeadIds(text)
  if (ids.length === 0 && refs.length === 0) allow()
  const refsText = [blind ? text : '', commitText].filter(Boolean).join('\n') || text
  if (ids.length === 0) return echoIssueRefs(refsText, refs, memo)

  // The deny message licenses a KM_ISSUE_REFS_OK=1 re-run, so any #N already
  // present in the text must have its ground truth shown in THIS round —
  // otherwise the mixed case would publish unverified numbers under that
  // licence.
  const refsSection = refs.length ? `\n\n${issueRefsTable(refsText, refs)}` : ''
  console.error(beadIdDenial(ids) + refsSection)
  process.exit(2)
}

// ---------------------------------------------------------------------------

if (isMainModule(import.meta.url)) {
  const args = new Set(process.argv.slice(2))
  if (args.has('--hook-pre-pr')) {
    try {
      hookPrePr()
    } catch {
      // The gate must never fail on its OWN bug. PreToolUse treats a non-zero
      // exit it did not ask for as a hook error: it prints the stack trace
      // into the agent's context and runs the command ANYWAY — so a throw
      // here is not a safe default, it disables every check while looking
      // like a problem with the command. Allowing explicitly reaches the same
      // outcome without the noise or the false impression that the text was
      // examined. Deliberate blocks exit(2) and never reach this.
      allow()
    }
  } else {
    runSync({ quiet: args.has('--quiet'), dryRun: args.has('--dry-run') }).catch(e => {
      console.error(`bd-github-sync: failed — ${e.message ?? e}`)
      // `exitCode`, never `exit()`: a failed push may still have minted issues,
      // and the km→#N mappings printed above are this run's only record of
      // them, but `exit()` drops whatever is still queued on a piped stdout.
      process.exitCode = 1
    })
  }
}
