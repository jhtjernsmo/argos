# Retrieval eval

Does Argos find the code an issue needs, and does it fit more of that code into fewer tokens than
what an agent does today (Grep, then Read whole files)? This is the stage-1 eval: retrieval only,
no language model, no API cost.

## Run it

```sh
node eval/run.mjs                      # 10 instances per repository (about 60), 20-40 min
node eval/run.mjs --per-repo 3 --only psf/requests,pallets/flask
node eval/run.mjs --split holdout          # the next 10 per repository
node eval/dev.mjs [--split holdout] [--show]   # Argos only, cached worktrees and indexes: ~15 s per run
```

Tune ranking with `eval/dev.mjs` on the dev split (the first 10 per repository) and check the holdout
split only to confirm; the holdout numbers are the ones to trust.

Needs Node 22.16+, git and ripgrep (`rg`). Dataset rows, blobless clones and per-instance indexes are
cached in `~/.cache/argos-eval` (or `$ARGOS_EVAL_DIR`). Results are written to
`eval/results/<date>.md` and `.json`.

## Method

- **Data**: [SWE-bench Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified),
  the first N instances (by id) of each of seven Python repositories: requests, flask, pytest, pylint,
  sphinx, astropy and xarray. Django, sympy, matplotlib and scikit-learn are left out for now (size).
- **Query**: the issue text (`problem_statement`) only. No hints, no failing test names.
- **Repository state**: a worktree at `base_commit`, so the index and the git history stop where the
  issue was written. Every instance gets a fresh index.
- **Gold**: the files the reference patch changes, and per file the pre-image lines it removes; for a
  pure insertion, the lines on both sides of the insertion point.

Systems, all given the same query:

| System | What it does |
|---|---|
| argos | `search()`: symbol-level BM25 over identifier words, exact identifier hits and file matches, fused with RRF and nudged by PageRank and git churn |
| argos context | `buildContext()`: exact symbol spans packed into the budget, then a map of more files |
| bm25 | whole-file BM25 (SQLite FTS5) over identifier words and path words |
| grep | identifiers and words of 4+ letters from the issue, `rg -c -w` each, keep the 15 rarest, rank files by idf-weighted hit counts |

For the budget comparison the baselines "read" whole files in their rank order (up to 2000 lines
each, like Claude Code's Read) until the budget is spent.

Metrics:

- **Acc@1, Acc@5**: a gold file is ranked first, or in the top 5.
- **Recall@10**: every gold file is in the top 10.
- **MRR**: mean reciprocal rank of the first gold file.
- **Gold-line coverage at 2k/4k/8k tokens**: share of gold lines inside the returned text. Spans that
  Argos cuts short count only the lines actually shown.
- **All gold files in context**: for Argos, as code or named in the "Also relevant" map; "as code"
  counts spans only.
- Index time per instance (cold, from scratch) and query latency.

Tokens are estimated as characters / 3.6 for every system.

## Caveats

- **Small sample.** About 60 instances; differences of a few points are noise.
- **Contamination does not apply** the usual way: there is no model, so nothing has memorised the
  fixes. The issue texts can still name the right file or function, which helps every system equally.
- **Python only.** Argos parses twelve languages; this sample tests one.
- **Retrieval is not the task.** Finding the right lines is necessary for a fix, not sufficient. The
  stage-2 eval (an agent with and without Argos) measures what matters in the end.
- **Index times include clone effects.** The first instance per repository pays for git fetching blobs
  lazily from the blobless clone (rename detection in `git log`); the median cold index time is the
  fairer number (4.4 s in the 2026-12-08 run).
- **Gold is one fix.** Another correct fix could touch other lines.

## Agent eval (stage 2)

`eval/agent.mjs` runs headless Claude Code on the same task in several arms and compares tokens,
turns and whether the answer names the files the reference change touched:

```sh
node eval/agent.mjs --repos ../my-app,../my-game --per-repo 8      # tasks from your own commits
node eval/agent.mjs --split holdout --per-repo 3 --only pydata/xarray  # SWE-bench tasks
```

Arms: `base` (Claude Code with Read, Grep and Glob), `argos` (plus the MCP server), `argos-hint`
(plus the note `argos init` puts in CLAUDE.md) and `hook` (the MCP server plus the hooks `argos init`
installs). User settings, hooks and plugins are left out so every arm runs the same plain Claude Code.
It uses the `claude` login on the machine: a subscription counts against its limits, an API key is billed.
Each task's checkout is deleted after its run, since one with installed packages and build output can
take several gigabytes; pass `--keep-worktrees` to keep them for a look afterwards.

Use your own repositories. Models know the SWE-bench repositories from training: on them Claude went
straight to the right file in two or three turns with or without Argos, so they measure nothing here.
With `--repos`, each task is a `feat`/`fix`/`perf`/`refactor` commit whose message does not name the
files it changed; the repository is cloned into the cache first, and results stay out of git.

First results (2026-12-09, Sonnet, 16 commits from two private repositories, Rust/TypeScript and
GDScript, one run per arm):

| | base | argos-hint | hook |
|---|---|---|---|
| Found a changed file | 94% | 100% | 100% |
| Changed file named first | 75% | 81% | 88% |
| Tokens processed per task | 115k | 99k (-14%) | 83k (-28%) |
| Turns | 8.4 | 6.0 | 5.9 |

Most of the tokens are Claude Code's own system prompt and tools, sent again every turn; code read
is 3-5% of the total. Argos saves by cutting turns. Single runs vary by about 5-10% per arm.

Later runs (same day, Bash allowed in every arm, so agents also grep in the terminal):

| Run | Tasks | base tokens | with Argos | Turns base / Argos |
|---|---|---|---|---|
| hooks (prompt brief, Grep/rg notes, Read outline) | 12 | 99k | 83k (-16%) | 6.0 / 4.8 |
| `argos init` with the old "start every task with context" note | 12 | 101k | 107k (+5%) | 6.3 / 5.9 |

Across the two hook runs Argos saved 16-28% of tokens with the right file found as often or more.
The note telling the agent to always call `context` first was dropped from `argos init`.
For a claim that holds up, run each arm several times: one task can cost 75k in one run and 150k
in the next.

`eval/brief.mjs` checks the prompt brief offline (no model, no tokens): on 162 commits from five
repositories the five files it names include a changed file 80% of the time, and the first one is
right 43% of the time.

Ranking experiments with `eval/brief.mjs`. Tuning set: 139 tasks from five private repositories (a Rust/TypeScript
desktop app, a Godot game, a SwiftUI app, a static site and a Node service). Held-out sets were not used for tuning. Figures are first / in brief /
share of changed files.

| Change | Tuning set (139) | Held out A (30) | Held out B (30) | Kept |
|---|---|---|---|---|
| before | 45% / 80% / 58% | 27% / 80% / 60% | | |
| commit subjects per file (history_fts), weight 0.6 | 47% / 84% / 62% | 37% / 80% / 58% | 40% / 83% / 60% | yes |
| plus co-change boost for the top three files' partners | 45% / 81% / 60% | | | no |
| plus porter stemming | 46% / 83% / 60% | | 43% / 87% / 69% | no: even over both sets together |

Held out A: three web app repositories. Held out B: two of those plus a Rust CLI and a static site.
None of them were used for tuning.

Overnight run, 2026-12-10 (Sonnet, `argos init` against Claude Code alone, commit tasks from a
Rust/TypeScript desktop app and a Godot game):

| Round | Tasks | Claude Code | Argos | Turns | Named a changed file first |
|---|---|---|---|---|---|
| locate 1 | 20 | 105.4k | 90.1k (-15%) | 6.3 / 5.2 | 85% / 80% |
| locate 2 | 20 | 95.3k | 87.7k (-8%) | 5.8 / 5.0 | 85% / 85% |
| locate 3 | 20 | 106.3k | 81.5k (-23%) | 6.5 / 5.0 | 90% / 85% |
| edit 1 (desktop app, tests must pass) | 10 | 161.1k | 190.6k (+18%) | 8.6 / 8.4 | tests 9/10 vs 8/10 |

In the edit round the agent read and ran tests through Bash with its own filters (`| tail`, `| grep`);
none of its 83 shell commands would have triggered the outline or squeeze hooks, even after they were
extended to `cat` and `cd dir && runner`. The higher cost there came from different paths the agent
took (one task debugged a compile error for several extra turns), not from hook output.
| Round | Tasks | Claude Code | Argos | Turns | Tests passed |
|---|---|---|---|---|---|
| edit 2 | 10 | 190.0k | 176.9k (-7%) | 8.7 / 8.2 | tests 9/10 vs 8/10 |
| edit 3 | 10 | 143.1k | 160.8k (+12%) | 7.1 / 7.8 | tests 7/10 vs 9/10 |
| edit 4 | 10 | 148.4k | 156.9k (+6%) | 8.0 / 7.6 | tests 7/10 vs 9/10 |

Edit rounds 2-4 ran the morning after, with the cat outline and cd squeeze added. Over the four edit
rounds: 160.7k against 171.3k tokens (+7%), tests passed 32/40 without Argos and 34/40 with it.

The same ten tasks again on 2026-12-10, after instructions about how to work ("run the tests that
cover it", "keep the change focused") were taken out of the search query. Before that, the wrapper
text of this eval's prompt pulled the brief away from the task (brief eval: 63% instead of 84% with
the wrapper). One task failed to start in round 1 in both arms. Cost is at API prices.

| Round | Tasks | Claude Code | Argos | Turns | Cost per task | Tests passed |
|---|---|---|---|---|---|---|
| edit 5 | 9 | 181.3k | 137.5k (-24%) | 9.2 / 7.2 | $0.097 / $0.089 (-8%) | 8/9 vs 9/9 |
| edit 6 | 10 | 170.2k | 151.0k (-11%) | 8.1 / 7.4 | $0.099 / $0.096 (-3%) | 9/10 vs 10/10 |
| edit 7 | 10 | 152.3k | 144.7k (-5%) | 7.5 / 7.0 | $0.079 / $0.063 (-20%) | 9/10 vs 9/10 |
| edit 8 | 10 | 166.8k | 146.4k (-12%) | 8.3 / 7.0 | $0.078 / $0.065 (-17%) | 9/10 vs 10/10 |

Over these four rounds: 167k against 145k tokens (-13%), $0.088 against $0.078 per task (-11%),
tests passed 35/39 without Argos and 38/39 with it, so $0.098 against $0.080 per passing change
(-18%). All ten tasks come from one codebase.

## Brief eval and ranking log

`eval/brief.mjs` checks only the prompt hook's brief (the five files it suggests), with no model and
no tokens, so it runs on hundreds of tasks in about a minute.

```sh
node eval/brief.mjs --repos ../app,../cli                                   # commit tasks from your history
node eval/brief.mjs --tasks eval/tasks/fjord-trial.json --repos ../fjord     # a fixed task set
node eval/brief.mjs --repos ../app --dump before.json                        # per-task results, to diff two runs
```

Columns: **first** (a changed file is ranked first), **in brief** (a changed file is among the five),
**gold share** (share of the changed files suggested), **MRR** (1 / position of the first changed file,
0 if none) and **hub slots** (brief slots taken by the repository's ten most central files that the
change did not touch).

`eval/tasks/fjord-trial.json` holds the 12 tasks of a field trial on Fjord (2026-12-11): real bugs,
each fixed by Claude Code with Argos on and opened as a pull request. The prompts and the snapshot
(1bec9c9) stay fixed so later ranking changes are scored on the same input. In that trial the brief
named a changed file in 8 of 12 tasks and ranked it first in 3.

Ranking experiments on 2026-12-11, one factor at a time (fjord trial: first / in brief / MRR / hub
slots | 166 commits from eight local repositories: the same). Kept: plural file names.

| Change | Fjord trial | Commits |
|---|---|---|
| Baseline | 33 / 75 / 0.47 / 1.08 | 45 / 85 / 0.60 / 0.96 |
| Centrality prior 0.35 → 0.15 | 25 / 83 / 0.44 / 0.92 | 45 / 86 / 0.60 / 0.81 |
| Centrality prior → 0 | 25 / 75 / 0.41 / 0.92 | 46 / 84 / 0.60 / 0.73 |
| Commit history weight 0.6 → 0.3 | 42 / 75 / 0.50 / 1.17 | 43 / 83 / 0.58 / 0.95 |
| Commit history weight → 0 | 42 / 67 / 0.50 / 1.17 | 41 / 80 / 0.56 / 0.95 |
| Extra symbols per file 0.3 → 0.15 | 33 / 75 / 0.47 / 1.25 | 43 / 84 / 0.59 / 0.95 |
| Extra symbols per file → 0 | 33 / 75 / 0.46 / 1.25 | 39 / 84 / 0.57 / 0.90 |
| Churn prior → 0 | 33 / 75 / 0.47 / 1.17 | 43 / 83 / 0.59 / 0.95 |
| Drop "…, and add tests." from the request | 25 / 75 / 0.44 / 1.67 | 45 / 85 / 0.60 / 0.96 |
| Symbols over 150 lines × 0.5 | 33 / 75 / 0.45 / 1.08 | 43 / 83 / 0.58 / 0.98 |
| Plural for file and folder names | 33 / 92 / 0.55 / 1.00 | 43 / 84 / 0.58 / 0.97 |
| **Plural for file names only (kept)** | **42 / 92 / 0.59 / 1.08** | **44 / 85 / 0.59 / 0.96** |
| Plural file names + centrality 0.15 | 50 / 83 / 0.60 / 0.92 | 43 / 86 / 0.59 / 0.82 |

What they showed: central files (an MCP tool list, a CLI test file, a 2500-line lib.rs) reach the
brief because they match many words of almost any request, and multipliers then pick the winner
among near-equal text scores. Dropping "add tests" let the test penalty apply, and the freed slots went
to other central files. Plural folder names lifted whole `tests/` folders when a request said "a unit
test". File names in the plural ("task" for `tasks.rs`) fired in about 58 of the 166 commit tasks and
moved the first place in two of them, both to a file the request names. Twelve tasks are a small
sample: one task is eight points.
