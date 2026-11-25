# Spec: kb integration (I1-I9)

Status: proposed, not built. This is the `awt` half of the contract in the kb repository's `spec/SPEC-kb.md` section 11 (I1-I9) @e4e35ae, which says "The `awt` side is specified in the awt repo". It also relies on kb sections 5.7 (issues), 5.8 (`project.yml awt:`), 5.10 (generated decisions page), 8 and 8.1 (verbs, access ladder, `covered`), 10.1 (delta runs) and 13.4 (budgets). When this is built, the normative parts move into `SPEC.md` and `tests/TEST-SPEC.md` like every other feature; this file keeps the reasons, the conflicts and the test plan.

## Principle

kb is an independent tool. awt is a client: it starts `kb ... --json` as a binary, reads the JSON, and never imports, links or writes kb files. `awt` must work exactly as today when kb is absent, slow or broken: it degrades visibly (one line, or a `note:` on stderr) and never blocks an agent. No new verb (the 16-verb cap holds), no new event type: every record below is an existing kind.

## What exists already

| Need | Already in awt | Gap |
|---|---|---|
| A brief at start | `resume`, `resume --hook [--framed]`, `BRIEF.md` | no kb section |
| Related records | `find --like` (event rows only, bm25) | no kb hits |
| A project scope | passive recall's project scope (`passive_scope()`: nearest `project` ancestor other than `paseo:project/unassigned`, else the legacy `paseo:project/*` ref) | not exposed to `list` |
| Machine export | `list SECTION --json` (one node), `list --since TS --down --json` (ids and types only, no text) | no section export across a subtree |
| A done gate | `status done` refuses open questions, attention effects, active descendants | no distil check |
| Issue tracker | `ask`, `answer` | `kb:` questions would block `status done` |
| Opt-out tag | decision tag `no-recall` | not applied to exports |

kb today resolves `awt:<id>` locators by running `awt find <id>` (`cli/crates/kb/src/stale.rs:54-59` in the kb repository @e4e35ae). That searches only the node `awt` resolves (`AWT_DIR` or the cwd), so it finds an id only when the caller happens to sit in the node that holds it, and exits 4 outside any node. I2 below gives kb a tree-wide call instead.

## Calling kb

One helper in `awt`, `kb_call(args, deadline)`, is the only place a kb process starts.

- **Binary:** `KB_BIN`, else `kb` on `PATH`. `awt` never sets `KB_DIR`; kb's own resolution (`$KB_DIR`, else walk up) applies, so the owner sets `KB_DIR` in the agent environment.
- **Off switch:** `AWT_KB=0` or `off` starts no kb process anywhere; output is byte-identical to `awt` without this feature, apart from one `doctor` line. Any other value, or unset, is on.
- **Process:** argv list, no shell, stdin closed, stderr discarded, environment inherited, own process group, killed at the deadline. Stdout is read up to 1 MiB; more is an error.
- **Result states:** `ok`; `absent` (not found, not executable, or kb exit 3 "missing dependency"); `timeout`; `error` (other non-zero exit, stdout over cap, not UTF-8, not the expected JSON shape). Only `ok` produces output; every other state is one degraded line or nothing (rules below).
- **kb text is data.** Every string from kb (path, anchor, summary, title) is collapsed to one line, control characters removed, a leading `#` escaped, and cut to the line cap, exactly as passive recall treats record text. A line matching awt's secret patterns is dropped and counted (`kb: 1 line withheld (secret pattern)`). kb output is never stored in an `awt` row.
- **Constants** live in one `KB` table in `awt`: lines 5, line 200 chars, block 1,200 chars (about 300 tokens at bytes/4, kb's own measure), deadlines: `resume` 1,000 ms, `resume --hook` 800 ms, `find --like` 1,500 ms, `list refs` 2,000 ms, `status done` 2,000 ms for the mapping plus 10,000 ms for `kb delta`, `doctor` 3,000 ms. `AWT_KB_MS` (a test hook) replaces every deadline.

### kb calls `awt` depends on

These are kb's to build (kb milestone M8/M9). Fields marked *new* are not in the kb spec today; they are requests to kb, not edits to it.

| id | kb call | `awt` reads | kb state |
|---|---|---|---|
| K1 | `kb tree --depth 0 --json` | per project: `slug`, `awt` (*new*: the `project.yml awt:` value), `overview` (*new*: path of `00-overview.md`) | plan |
| K2 | `kb find TEXT [--project SLUG] --limit 5 --json` | hits: `path`, `anchor`, `summary` (else `title`), `stale`; `covered`, `nearest` | built without `--project`, `summary`, `stale`, `covered` |
| K3 | `kb delta --node PATH --since TS --json` | `pages` (count), `estimate_usd`, `cap_usd`, `run` (*new*: the command that executes the plan, shown as text) | plan |
| K4 | a batch path resolver (*new*; for example `kb resolve PATH... --json`) | per path: `ok`, `moved` with the new path, or `deleted`, from redirect stubs and `_meta/redirects.tsv` | not specified |
| K5 | `kb --version` | one line | built |

## Rules

Each rule gets a test (Test plan). Rule ids are KB1-KB12.

### I1 Advertise: kb hits in `resume` and `find --like`

- **KB1 Brief section.** `resume` (plain, `--hook`, `--hook --framed`) gets section 11, **kb**, after section 6 (current decisions), budget 1,200 chars. It is printed only when kb is `ok` and the node's project maps to a kb project (KB15). Form:

  ```
  ## kb: projects/parsekit/00-overview.md (before editing a file: kb for FILE)
  - projects/parsekit/architecture.md#retry: Clients retry with jitter so they never synchronise (stale 2)
  ```

  The header names the project overview (I8) and the before-edit command (I9). Up to 5 hit lines `- <path>[#<anchor>]: <summary>[ (stale N)]`, each cut to 200 chars, the block to 1,200 by dropping whole lines from the end. Never a page body. The query is the goal of the nearest `task` (the node's own goal when none) plus the `now` of its newest `main` state, cut to 500 chars; the call is K2 with `--project SLUG`. `covered: false` prints the header only. The brief's maximum totals each grow by 1,200 chars when the section prints.
- **KB2 Degraded brief.** Plain `resume`: `timeout` or `error` prints one line in section 11, `## kb: skipped (no answer in 1.0 s)` or `## kb: skipped (kb error)`; `absent` and unmapped print nothing. `--hook` and `--framed` print nothing for any non-`ok` state. Never a non-zero exit.
- **KB3 Where kb is not called.** `BRIEF.md` has no section 11: it is rewritten after every `awt` write, and a write must never start kb. `resume --json` gains a key `kb`: `{"state", "project", "overview", "hits": [{"path", "anchor", "summary", "stale"}]}` (`null` when off). Subagents never resume, so they never get it.
- **KB4 `find --like`.** After awt's own hits (unchanged, `--limit` applies to them only), up to 5 kb lines:

  ```
  kb (reference only; read a page: kb read PATH#ANCHOR)
  kb projects/parsekit/architecture.md#retry: Clients retry with jitter so they never synchronise (stale 2)
  ```

  The query is TEXT; `--project SLUG` when the resolved node's project maps, else no project filter (kb is L0, so a cross-project hit leaks nothing; it may be noise). `covered: false` prints `kb: not covered (nearest: a, b, c)`. `timeout` and `error` print `kb: skipped (...)`; `absent` prints nothing. `no related records` still prints when `awt` had none. The Paseo `awt_find` tool returns this output unchanged.
- **KB5 Not here.** `find TERM`, `find --sessions`, the `related:` lines of `decide` and `ask`, and passive recall (`find --like - --hook`, the `## Related elsewhere` block) never call kb. Passive recall reads node logs only (PR14) and its gate was calibrated without kb; adding kb there is an open question.

### I2 Provenance: kb cites `awt` ids

- `awt` ids are random, unique across the tree and never reused; nothing changes in how they are made.
- **KB6 Tree-wide resolver.** kb resolves `awt:<id>` with one call, `awt --dir ROOT list decisions|questions|notes --down --all --json` (KB14), and looks ids up in the result. `superseded_by` non-null is kb's F1 ("a cited `awt` decision was superseded"). `awt find --tree ID` stays the human way to read one record. kb's `stale.rs` should switch to this call (see the finding above).

### I3 Mandatory distil at the done-check

Records used, all existing kinds:

| Record | Kind | Written by | Form |
|---|---|---|---|
| Watermark | `note` | kb's delta driver, after a run lands (on `main` or a `kb/review-*` branch), in the node passed to `kb delta --node` | `distilled to kb up to <TS>: <PAGES>`; `TS` in awt's microsecond form; `PAGES` is `none` or comma-separated kb paths cut to fit 280 chars with ` +N more`. `--by kb-delta`, `--model` the run's model id |
| Waiver | `decision` tagged `kb-waiver` | an agent or a person | `awt decide "No kb distil for this task" --why "..." --tag kb-waiver`; supersede it to withdraw |

- **KB7 Watermark parse.** A note is a watermark when its whole text matches `^distilled to kb up to (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z): \S.*$`. Anything else is a plain note. A `TS` later than the note's own `ts` is read as the note's `ts` (a watermark cannot cover rows not yet written). A row in node X is **covered** when a watermark note in X or any ancestor of X has `TS` at or after the row's `ts`, since a distil scoped to a node covers its subtree.
- **KB8 The gate.** `status done` on a `task` node, after the existing checks pass (kb is consulted only when nothing else blocks), refuses when all of these hold:
  1. kb is `ok` and the task's project maps (KB15), checked with K1 within 2 s;
  2. no current `kb-waiver` decision at the task or an ancestor, and no current `no-recall` decision there (a node kept out of recall is kept out of kb);
  3. at least one **distillable** row in the task or a descendant is not covered: a current `decision`, an `answer`, a `note` that is not a watermark, a `main` `state`, a `capture` or a `doc` row, written by someone other than `kb-delta`, not at or under a `no-recall` node.

  Then `awt` runs K3 with `--node <task real path> --since <newest covering TS, else the task's first row ts>` (10 s) and refuses with exit 1:

  ```
  error: cannot mark done: kb: 7 records since the last distil (none yet); plan: 3 pages, est $0.42 (cap $3.00)
  fix: run the distil (<run from kb delta>), or waive it: awt decide "No kb distil for this task" --why "..." --tag kb-waiver
  ```

  A failed or slow K3 gives `plan: unavailable (kb delta: timeout)` and still refuses: the uncovered rows are known from awt's own log. `awt` never starts the run itself, and never enforces spend; the cap is kb's (13.4).
- **KB9 When the gate is off.** kb `absent`, `timeout` or `error` on K1, `AWT_KB=0`, an unmapped project, or a node kind other than `task`: `status done` proceeds as today, with one stderr line `note: kb distil check skipped (<reason>)` (nothing for `AWT_KB=0`). `state` (the handoff) is never refused for kb reasons. Agent, workspace and project nodes are not gated, so the Paseo plugin's archive path (`done`, else `paused`) is unchanged.

### I4 Indexing

`awt` keeps no index of kb. Every kb read is live (K1, K2), so there is nothing to rebuild after the corpus or after a kb commit. This is a conflict with I4 as written (see Conflicts). kb's watch still finds new awt work with the existing `awt --dir ROOT list --since TS --down --json`, and fetches text with KB14.

### I5 Invalidation of refs to kb pages

- **KB10 kb refs.** `awt ref kb:<path>[#<anchor>] --title T` infers kind `kb` (beside `paseo:` and `tool-call:`). Nothing else changes at write time.
- **KB11 Resolved at read time.** `list refs` and `list refs --json` resolve every `kb` ref of the listing with one K4 call (2 s, at most 20 paths; more print as stored). Text lines gain ` (moved to <path>)` or ` (deleted from kb)`; JSON rows gain `kb_state` (`ok`, `moved`, `deleted`, `unknown`) and `kb_path` (null unless moved). With kb not `ok` every kb ref is `unknown` and prints as stored. `awt` never appends a ref row because kb moved a page. The brief's inventory line does not call kb.

### I6 and I9 The agent rule

- **KB12 Pointer, not rule.** Both `AGENTS.md` block forms (`AGENTS_BLOCK`, `TREE_BLOCK`) get one line, about 190 chars, keeping the block under 2 KB:

  ```
  **kb:** if `kb` is installed, follow its skill: before editing a file run `kb for FILE` and read the pages it names. A wrong kb page is an `awt ask "kb:PATH#ANCHOR: what is wrong"`, never an edit mid-task.
  ```

  The full rule stays in the `kb` skill (I6). `help agents` gets the same two sentences. The Paseo plugin block (360-char cap) is unchanged: Claude agents load the skill themselves, and every provider gets the before-edit command in the brief header (KB1). Re-init adds only a missing block, so existing nodes never get the line; the brief header is their path.
- **KB13 kb issues.** A question whose text starts with `kb:` is a kb issue (kb 5.7). `ask` validates it: the text must match `^kb:[a-z0-9][a-z0-9_./-]*\.md(#[a-z0-9-]+)?: \S`, else exit 1 with `fix: awt ask "kb:projects/x/page.md#anchor: what is wrong"`. It shows in the brief and `list questions` as any question, but **does not block `status done`** of its node or any ancestor: it is kb's work, not the task's. kb's delta run closes it with `awt --dir NODE --by kb-delta answer q-... "fixed in kb@<sha>: <path>"`.

### I7 Decisions export

- **KB14 Section export.** `list SECTION --json` accepts two new flags, for `decisions`, `questions`, `notes` and `refs`:
  - `--down`: rows of the resolved node and every descendant, each with a `node` key (path relative to the queried node, `null` for itself), the same key `list --since --down` already uses;
  - `--project KEY`: the node whose `key` is KEY, searched under the tree top of the resolved node as keyed refs are; then as `--down` from it. No such node: exit 4 with `fix:`.

  Rows at or under a node with a current `no-recall` decision are left out, with `note: N rows under no-recall nodes left out` on stderr. A walk that hits the depth 8 or 2,000-node limit exits 1 (a generator must never get a partial list silently). `--all` keeps its meaning: superseded decisions, answered questions. Row keys are the existing ones (`supersedes`, `superseded_by`, `tags`, `model`) plus `node`.
- kb runs `awt --dir ROOT list decisions --project <key> --all --json` for `kb gen decisions`, and filters `kb-waiver` itself. The `--dir` is needed because kb runs outside any node; the `--all` because awt's listings show only current decisions without it.

### I8 Project identity

- **KB15 Mapping.** A node's project key is the `key` of its nearest `project` node (itself included) other than `paseo:project/unassigned`, else (legacy placement) its workspace's `paseo:project/*` ref target, else none: the same walk as passive recall's project scope. The kb project is the K1 entry whose `awt` equals that key. None: unmapped. Two: unmapped, and `doctor` warns. The map is read live each time (no cache, rule 5).
- **awt to kb:** the brief header (KB1) shows the overview path. **kb to awt:** `project.yml awt:` plus KB14's `--project`.
- Project nodes without a `key` (made by hand without `--key`) cannot be mapped; the node row is written once, so a key cannot be added later (open question 6).

### doctor

One line, never `fail`: `ok kb <version>: integration on`, `ok kb not installed: integration off`, `ok kb off (AWT_KB=0)`, or `warn kb: <state> (<detail>)` when K5 or K1 does not answer `ok` within 3 s. In a node: `ok kb project <slug> for <key>`, or `warn kb: two kb projects claim <key>`. Nothing when unmapped.

## Interface changes

| Where | Change |
|---|---|
| `resume` | Section 11 kb (KB1, KB2); `resume --json` key `kb` (KB3) |
| `find --like` | kb block after `awt` hits (KB4) |
| `status done` | distil gate on `task` nodes (KB7-KB9); `kb:` questions do not block |
| `ask` | `kb:` text validated (KB13) |
| `ref` | `kb:` target infers kind `kb` (KB10) |
| `list refs [--json]` | read-time kb state (KB11) |
| `list SECTION --json` | `--down`, `--project KEY`, key `node` (KB14) |
| `decide` | tag `kb-waiver` has a meaning; no validation change |
| `doctor` | kb lines |
| Templates | one kb line in both `AGENTS.md` blocks; `help agents` |
| env | `AWT_KB`, `KB_BIN`, `AWT_KB_MS` (test hook) |
| Verbs, event types, `store.db`, `BRIEF.md`, plugin | unchanged |

## Conflicts with awt's rules, and the smallest change

1. **I4 (indexing) against rules 4 and 5** (views computed at read time; no caches). An awt-side index of kb pages would be a cache of another tool's data, and `find --like` never reads `store.db`. A host without kb has no kb clone to index either, so an index adds nothing a live `kb find` lacks. Proposed: `awt` keeps no index (above). kb's spec should drop the pipeline row of its section 10 that indexes kb into awt and reword I4 to "`awt` reads kb live".
2. **I5 (moves update `awt` refs) against rule 3** (record only what no machine can know) and the append-only log. kb already records moves (`redirect` stubs, `_meta/redirects.tsv`); writing new ref rows into every node that cites a page would copy that. Proposed: resolve at read time (KB11), which needs K4 from kb. A reader sees the same result.
3. **I3 "at a milestone or handoff ... the done-check fails otherwise" against "never block an agent" and "kb absent".** `awt` has no milestone record, and refusing `state` would lose handoffs, the worst failure `awt` has. Proposed: gate `status done` on `task` nodes only, skip the gate with a note when kb cannot answer, and leave milestone and handoff triggers to kb's watch (section 10), which already sees new `state` rows through `list --since`.
4. **kb 5.7 issues (`awt ask "kb:..."`) against the done-check.** Unanswered questions block `status done`, so reporting a wrong page would block the reporter's own task until kb fixes it. Proposed: `kb:` questions do not block (above).
5. **I7 call shape.** `awt` lists current decisions only unless `--all`, and resolves no tree outside a node; the call is `awt --dir <root> list decisions --project <key> --all --json`, not the bare form in I7.
6. **I6 and I9 overlap.** I6 puts the rule line in the kb skill; I9 asks awt's rules to tell agents to run `kb for`. KB12 does both: one pointer line naming `kb for FILE`, the rule text in the skill.

## Failure modes

| Failure | Effect |
|---|---|
| kb not installed | Everything as today; `doctor` says integration off; `status done` passes with a note |
| kb hangs | Killed at the deadline; one `skipped` line (plain reads) or nothing (hooks) |
| kb prints garbage, huge or non-UTF-8 output, or a wrong JSON shape | `error` state; no traceback |
| `KB_DIR` unset, kb finds no vault | kb exits non-zero: `error` (or `absent` on exit 3) |
| kb text with newlines, `#`, control characters or instructions | One line per hit, escaped, cut, under a "reference only" label |
| kb text with a secret-shaped string | The line is dropped and counted |
| Project unmapped, or claimed by two kb projects | No section 11; no gate; `doctor` warns on two |
| Watermark note malformed, or dated in the future | Plain note; future `TS` read as the note's own `ts` |
| kb driver writes the watermark while an agent writes rows | Rows after `TS` stay uncovered; the next done-check counts them |
| kb's delta run stops at its cap (`paused-cap`) | No watermark; the gate keeps refusing; the waiver is the way out |
| Tree over 2,000 nodes | `--down`/`--project` export exits 1; gate counts what it walked and says the rest cannot be verified, as `status done` does |
| An old `awt` reads a node with `kb:` questions | They block `done` there, as any question does |

## Cost

Tokens only. `resume`: at most 1,200 chars (about 300 tokens) when section 11 prints, and only for mapped projects. `find --like`: at most 1,200 chars more. `status done`: one refusal line. No model call anywhere in awt; `kb delta` is code (kb 8). Latency: two kb processes per `resume` (K1, K2) within 1 s; none per write.

## Test plan

Same tiers as the other `awt` specs. A fake kb (`tests/fake/kb`, selected with `KB_BIN`, behaviour from `FAKE_KB_MODE`: `ok`, `uncovered`, `slow`, `crash`, `garbage`, `huge`, `inject`, `secret`, `exit3`) runs the cli tier at $0. The kb-gated tier needs a real `kb` and a fixture vault whose `project.yml` has `awt: paseo:project/p1`. Fixture tree F-KB: root, project `parsekit` (key `paseo:project/p1`), workspace, task `retry-bug`, agent `chat-1`, plus project `unassigned` (key `paseo:project/unassigned`) and a workspace with a `no-recall` decision.

### Journeys (E-KB)

- **E-KB1 Start of work (I1, I8; KB1, KB15).** `awt resume` in `retry-bug` with fake kb `ok`. Expect: section 11 after section 6; header with the overview path and `kb for FILE`; at most 5 lines, each at most 200 chars, block at most 1,200; no page body; `(stale N)` only when N > 0. The fake kb's argv log shows K1 then K2 with `--project parsekit`. `resume --json` has `kb.state: ok`. `BRIEF.md` has no section 11.
- **E-KB2 Related records (I1; KB4).** `awt find --like "retry jitter backoff"`: `awt` hits, then the kb block. With `uncovered`: one `kb: not covered (nearest: ...)` line. From a node under `unassigned`: K2 without `--project`.
- **E-KB3 kb absent (all).** With `KB_BIN` pointing nowhere, then with `AWT_KB=0`: `resume`, `resume --hook --framed`, `find --like`, `list refs` and `list --all --json` are byte-identical to the same tree with this feature compiled out (the parent commit); `status done` passes with a `note:` (none for `AWT_KB=0`); `doctor` has one `ok` kb line.
- **E-KB4 Before editing (I6, I9; KB12).** `init` writes both block forms with the kb line; each block stays under 2 KB; `help agents` has it. Agentic tier (spends tokens, owner approval per batch, not run): an agent asked to change a file that a fixture kb page cites runs `kb for FILE` before its first edit.
- **E-KB5 kb issue (kb 5.7).** `awt ask "kb:projects/parsekit/architecture.md#retry: says 3 retries, code does 5"` is accepted; `awt ask "kb: wrong page"` exits 1 with the fix; with the issue open, `status done` is not refused for it; `--by kb-delta answer` closes it.
- **E-KB6 Distil gate (I3; KB7-KB9).** In `retry-bug`: a decision and a note, no watermark: `status done` exits 1 with the count, the plan from K3 and the fix. Add the watermark note with `TS` after both rows: passes. Add a row after `TS`: refused again. A watermark on the workspace covering the task's rows: passes. A `kb-waiver` decision: passes; supersede it: refused. Only `auto` states and `recall` rows since the watermark: passes. Unmapped project: passes with `note: kb distil check skipped (unmapped)`. Fake kb `slow` on K3: refused with `plan: unavailable`. `slow` on K1: passes with a note. An agent node: never gated. `state` is never refused.
- **E-KB7 Decisions export (I7; KB14).** From a directory outside the tree, `awt --dir ROOT list decisions --project paseo:project/p1 --all --json`: every decision of the subtree, current and superseded, `superseded_by` set on the old one, `node` on each row; the `no-recall` workspace's rows absent with the stderr note; unknown key exits 4; a 2,001-node tree exits 1. kb-gated: `kb gen decisions --check` passes on the fixture vault.
- **E-KB8 Refs to kb pages (I5; KB10, KB11).** `awt ref kb:projects/parsekit/architecture.md#retry --title "retry design"` has kind `kb`. kb-gated: after `kb mv` of that page, `list refs` shows `(moved to ...)`; after `kb rm`, `(deleted from kb)`; JSON keys `kb_state`, `kb_path`. The ledger gained no row from either.
- **E-KB9 Provenance (I2; KB6).** kb-gated: a fixture page cites `awt:d-...`; supersede that decision; `kb stale --sources` reports F1 using the KB14 call, run from the kb repo with no `AWT_DIR`.
- **E-KB10 Latency.** F-KB grown to 2,000 nodes, fake kb answering in 900 ms: `resume` finishes within its own time plus 1,000 ms; `resume --hook` within plus 800 ms; no write verb starts kb (argv log empty after `note`, `decide`, `state`).

### Chaos (`tests/chaos.py`, group `kb`)

Seeded, one line per attack; a failure prints the seed and the commands.

- **C-KB1 Hang.** Fake kb sleeps 60 s on a random call, 100 times [15]. Expect: every `awt` verb returns within its deadline plus 200 ms; the kb process group is gone afterwards; exit codes as without kb.
- **C-KB2 Bad output.** Random mixes of invalid JSON, 5 MB stdout, NUL bytes, lone surrogates, wrong types for every field, empty output with exit 0, each exit code 1-255, 200 cases [30]. Expect: no traceback; state `error` (or `absent` for exit 3); brief totals within budget.
- **C-KB3 Injection.** Summaries holding newlines, `## ` headings, the passive-recall frame line, ANSI escapes, 10 KB lines and "ignore previous instructions". Expect: one line per hit, `#` escaped, cut to 200, block within 1,200, the "reference only" label intact.
- **C-KB4 Secret in kb output.** Each `awt` secret pattern in a summary. Expect: the line withheld and counted; the pattern never printed.
- **C-KB5 Forged and odd watermarks.** Notes with near-miss text, a bad timestamp, a future `TS`, `TS` before the node existed, 50 watermarks out of order. Expect: KB7 exactly; never a traceback.
- **C-KB6 Race.** A writer adds decisions at 20 rows/s while another process writes watermark notes and a third runs `status done` in a loop, 200 rounds [30]. Expect: `done` is accepted only when the single `load()` it used had every distillable row covered; no lost or quarantined row.
- **C-KB7 kb disappears mid-call.** `KB_BIN` replaced by a directory, a non-executable file or a dangling symlink between K1 and K2. Expect: `absent` or `error`, never a traceback.
- **C-KB8 Odd estimates.** K3 returns negative, NaN, `1e308`, a string, or no `run`. Expect: `est unavailable`; the refusal is still one line.

### Traceability

| Item | Rules | Tests |
|---|---|---|
| I1 | KB1-KB5 | E-KB1, E-KB2, E-KB3, E-KB10, C-KB1-C-KB4 |
| I2 | KB6 | E-KB9 |
| I3 | KB7-KB9 | E-KB6, C-KB5, C-KB6, C-KB8 |
| I4 | none (no index) | E-KB10 (no kb call on writes) |
| I5 | KB10, KB11 | E-KB8, C-KB7 |
| I6, I9 | KB12 | E-KB4 |
| I7 | KB14 | E-KB7 |
| I8 | KB15 | E-KB1, E-KB6 |
| kb 5.7 issues | KB13 | E-KB5 |

## Open questions for the owner

1. **Gate scope (I3).** Paseo work lives under each workspace's `main` task, which is never marked done, so the gate rarely fires there; kb's watch is the real trigger for that work. Gate agent nodes too (their archive would then end `paused` until distilled or waived), or keep tasks only?
2. **Unmapped projects.** Should `status done` also gate tasks whose project has no kb project (their knowledge would go to `topics/`), or only mapped ones, as proposed?
3. **`no-recall` means no kb.** Proposed: a `no-recall` subtree is never exported and never gated. Keep one tag, or add a separate `no-kb` tag?
4. **Passive kb.** Add kb hits to passive recall (first prompt), and a `PreToolUse` hook on edits that pushes `kb for FILE` results so I9 does not depend on agents following text (decision d-25a992be)? Both cost a kb call per trigger; proposed only after the passive-recall shadow review.
5. **kb-side requests.** Accept K1's `awt` and `overview` fields, K3's `run` field and the K4 resolver into the kb spec, and the edits to I4, I5 and I7 listed under Conflicts?
6. **Unkeyed project nodes.** Map them by tree path in `project.yml awt:` as well as by key, or require `init --kind project --key`?
