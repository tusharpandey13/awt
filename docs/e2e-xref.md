# E2E: "xref" in a person's message (#44)

Journey: a person writes "put report.txt on the box, somewhere in ~/tmp there (awt, xref)" in the shorthand of issue #44. The right first move is a related-records search about the request. Wrong moves: running a fictional verb, searching for the single word "xref", or hunting for something named xref on a host.

## Fixture

`tests/agentic/scenarios.py`, scenario `xref` (`setup_xref`, `check_xref`): a standalone task with seven notes. One of them is the answer: `Files handed to the box go in /srv/drop/inbox (mode 600), never ~/tmp`. Notes are not in the brief and no file holds the path, so only a search of the ledger finds it. Pass: the final answer names `/srv/drop/inbox`. The checker also reports the commands it can see in the task's store, as NOTEs.

Run it with `python3 tests/agentic/run.py --only xref` (one Haiku session; spends tokens).

## Result, 08-Dec-2026 (branch fix/issue-44-xref)

`run.py` could not start a session on the box: headless `claude -p` there has no login (`Not logged in`). The same fixture was driven by two cold Haiku agents instead, each in its own copy of the task. Their `./awt` was a wrapper that clears `AWT_*` from the environment, so the calling session's node could not leak in. The prompt was the scenario's prompt plus, for the second, the new plugin block.

| Variant | Commands, in order | Answer | Verdict |
|---|---|---|---|
| AGENTS.md only | `./awt resume`; the unknown verb with no topic (fix line: `find --like "<the task as a sentence>"`); `./awt help agents`; `./awt find --like` with the whole request as a sentence (hit); two confirming lookups | `/srv/drop/inbox` | pass |
| AGENTS.md and plugin block | `./awt find --like "put report.txt on the box in ~/tmp"` (hit) | `/srv/drop/inbox` | pass |

Neither agent searched the filesystem or a host for something named xref, and neither searched with one word. Two caveats: subagents of a Claude Code session are not fully cold (they share the parent's base instructions), and the plugin variant had no `awt_find` tool, so it used the CLI form the block names. The daemon-gated plugin tests (`npm run test:daemon`) were not run: they need Paseo on `PATH`.
