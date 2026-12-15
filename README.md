# Argos

**The local context engine for AI coding agents.**

Argos indexes your repository on your own machine and hands your coding agent the right code before it goes looking for it: the functions most likely involved in a request, where a searched name is defined, an outline instead of a 2,000-line file, and only the failures from a test run.

[![CI](https://github.com/jhtjernsmo/argos/actions/workflows/ci.yml/badge.svg)](https://github.com/jhtjernsmo/argos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22.16+](https://img.shields.io/badge/node-%E2%89%A522.16-417e38)
[![npm](https://img.shields.io/npm/v/argos-map)](https://www.npmjs.com/package/argos-map)

[Website](https://jhtjernsmo.github.io/argos/) · [Docs](https://jhtjernsmo.github.io/argos/docs/) · [Benchmark](eval/README.md) · [Contributing](CONTRIBUTING.md)

<p align="center"><img src="docs/live.gif" alt="The Argos live view following a real Claude Code session: files Argos suggested are outlined, files the agent reads and edits light up, and the session's steps and cost are listed on the right" width="900"></p>

> **Status:** version 0.1, on npm as `argos-map`. It is used daily on real projects; feedback and pull requests are very welcome.

---

## Why

A coding agent in a fresh session does not know your code. It greps, opens whole files to find one function, runs the tests and reads every passing line. All of that stays in the conversation and is sent again on every later turn.

Argos answers the searching part up front, with no model, no account and no network:

| | Without Argos | With Argos |
|---|---|---|
| Tokens to find the code a commit changed | 102k | **86k (-15%)** |
| Agent turns | 6.2 | **5.1 (-18%)** |
| Cost per task (API prices) | $0.048 | **$0.042 (-12%)** |
| Found a changed file | 20 / 20 | 20 / 20 |

Claude Code with Sonnet, 20 tasks from commits in private repositories (code no model has seen), three rounds each. When the agent goes on to *make* the change and the tests must pass (10 tasks from one desktop app, four rounds), Argos cut cost per successful task by 18% ($0.098 to $0.080) and tokens by 13%, and the changes passed their tests 38 of 39 times against 35. Every round was cheaper, by 3% to 20%; one codebase is a small sample. Every run, including the ones that went against Argos, is in [eval/README.md](eval/README.md).

## What it does

Argos plugs into the agent in two ways.

**Hooks** act without the agent having to ask:

| Hook | When | What the agent gets |
|---|---|---|
| **Brief** | you send a request | the files and functions most likely involved, as line ranges |
| **Where** | it greps for a name | where that name is defined and how widely it is used |
| **Outline** | it reads a long file in full | the file's outline, so it reads only the part it needs (asking again gives the whole file) |
| **Squeeze** | it runs tests or a build | failures, errors and the summary; the full log is saved to a file |

**MCP tools** the agent can call when it needs more:

| Tool | Answers |
|---|---|
| `context` | "Where is this handled?" Exact source spans for a task, packed into a token budget |
| `symbol` | A name's definition and every place that uses it |
| `impact` | What depends on a function or file, three levels out, and the tests that reach it |
| `changes` | What your uncommitted change touches, what can break, and which tests to run |
| `overview` | Languages, central files, most used symbols and modules |
| `path` | The chain of calls from one function to another |

## Live view

Run `argos` in the repository (in a second terminal) and open the page it prints. It follows the Claude Code session in that repository as it happens:

- every file is a box, sized by its lines and grouped by folder
- files the brief suggested are outlined; files the agent reads and edits light up, and the one it is on now is framed
- the steps, tokens, estimated cost and what Argos saved are listed beside it

![The live view after the session above: the brief suggested five files, the agent read and edited squeeze.mjs and its test](docs/live.png)

The recording above is a real session (Sonnet, 7 turns, $0.08) adding two test runners to Argos itself, replayed at a few steps per second. The page is served on 127.0.0.1 only and loads nothing from the internet.

## Quick start

Requires **Node.js 22.16+ or 24+** and **git**. Tested on Linux, macOS and Windows.

```sh
cd /path/to/your-repo
npx argos-map index    # build the index (seconds)
npx argos-map init     # hooks, MCP server and a short note for your agents
npx argos-map doctor   # check that everything is wired up
```

Then start Claude Code in the repository as usual and approve the `argos` server when it asks.

To work on Argos itself, clone it (`git clone https://github.com/jhtjernsmo/argos.git && cd argos && npm install`) and run `node /path/to/argos/bin/argos.mjs` where these steps say `npx argos-map`; `init` then points the hooks at that checkout.

## Supported agents

`init` sets up every agent it finds, or the ones you name with `--agents claude,codex,cursor`. It merges into existing files and keeps your own settings.

| Agent | Files | Hooks | MCP tools |
|---|---|---|---|
| Claude Code | `.claude/settings.json`, `.mcp.json`, `CLAUDE.md` | all four | yes |
| Codex | `.codex/hooks.json`, `.codex/config.toml`, `AGENTS.md` | through its shell tool | yes |
| Cursor | `.cursor/mcp.json`, `AGENTS.md` | | yes |
| Any MCP client | | | `argos mcp` over stdio |

## Keeping up with your edits

Before every hook and every MCP call, Argos checks the files in your working tree and re-indexes the ones that changed. Nothing has to be committed first. In tests it picked up a new uncommitted file, a changed function body, a renamed function, a renamed or deleted file, and a call added or removed in another file. Files ignored by git are left out. Git history, which helps the ranking, updates when you commit.

## Languages

Parsed with tree-sitter (symbols, references and imports): TypeScript, TSX, JavaScript, Python, Rust, Go, Java, C#, C, C++, Ruby, PHP, Bash, Swift, Kotlin, Dart, Lua, Elixir, Scala, Zig and Solidity. Markdown files are split into sections by heading, so a long README or design note gets an outline and the brief can point at the right section; sections never push code down the ranking. Other text files (GDScript, SQL, Vue, Svelte and more) are indexed by their words.

## Aliases between languages

If your code's messages and comments are in one language and requests come in another, list the pairs in `.argos/aliases.txt` in the repository:

```text
# English = Norwegian
milestone = milepæl
time calculation = tidsberegning
```

When every word on one side is in a request, Argos searches for the other side too, in both directions. Edits apply on the next query. Words from strings, messages and comments are indexed in any alphabet, so `æ`, `ø` and `å` stay inside words.

## Feedback log

How well does the brief do on your own work, not just on a benchmark? `argos feedback on` starts an opt-in local log. For each request that gets a brief it records what Argos **suggested**, and then which files the agent **opened** and **edited** before the next request, under one task id. Files you mark with `argos feedback relevant <task> <file>` are kept apart, since a file can matter without being edited. `argos feedback` shows the hit rates by task type and the files the brief missed.

It stores paths, symbol names, task ids and times only, never your prompt or code, in `~/.cache/argos/feedback.jsonl`. `argos feedback off` stops it and keeps the log; `argos feedback clear` deletes it. Details in the [docs](https://jhtjernsmo.github.io/argos/docs/#feedback).

## Limitations

Argos is a ranking, not an oracle. Know where it falls short:

- **Use it to find code, not to decide what is safe to change.** `context`, `symbol` and the brief are good at pointing to the code a task is about. `impact` gives the callers the index can see, and says when a count is a lower bound or a use may mean another function with the same name, but calls through strings (Tauri `invoke`, routes, reflection) and other languages are invisible to it. Do not let `impact` alone decide that a change is safe; run the tests.
- **It says when it is guessing, but not always.** When the best match shares only common words with a request, or most of its words are not in the code, the brief says "weak match" instead of a tidy list, and short messages with no specific match ("i cant see the map") get no brief at all. A request written in the code's own words can still be ranked wrong without looking weak: on the commit benchmark, the briefs that missed every changed file all looked confident.
- **It matches words, not meaning.** Ranking uses names, signatures, imports, references and git history, with no model. A request that names things the way the code does ("the `refundOrder` call in checkout") does well; a vague one ("make checkout feel faster") or one that uses other words than the code gets a weaker brief. Requests in another language than the code (English requests, Norwegian messages) match only shared words, unless you list pairs in an [alias file](#aliases-between-languages).
- **The edit numbers come from one codebase.** Finding code is 15% cheaper over 20 tasks in several repositories; making the change is 18% cheaper per successful task, but measured on 10 tasks from one desktop app. See [eval/README.md](eval/README.md).
- **References are matched by name.** The reference graph links a use to definitions with the same name, so `impact` and `path` can miss calls through dynamic dispatch, reflection or generated code, and can mix up functions that share a common name.
- **Full support is for Claude Code.** Codex gets the hooks through its shell tool only; Cursor and other agents get the MCP tools, which agents call less often than they use hooks. The feedback log reads Claude Code session logs only.
- **Some files are left out or only partly parsed.** Files over 2 MB are not indexed, files over 1 MB are indexed by their words only, and languages without a grammar here get no references.

## Privacy

- **No network.** Argos never makes a request. There is no telemetry.
- **No model.** Ranking is lexical and structural: names, signatures, imports, the reference graph and git history.
- **Nothing is logged unless you ask.** The savings log holds token counts; the feedback log is off until you turn it on and never holds prompts or code.
- **The index stays out of your repository.** It is a SQLite file in `~/.cache/argos`; delete it any time.

Your agent (Claude Code, Codex or another) still sends the context it uses to its model provider as usual; Argos helps decide which code that context starts from.

## CLI

```text
argos [folder]                     live view that follows the agent's session
argos init [folder] [--agents a,b] set the repository up for Claude Code, Codex and Cursor
argos index [folder]               build or update the index
argos context "<task>"             the code relevant to a task
argos symbol <name>                definition, uses and what it uses
argos impact <name|file>           what depends on it, and the tests that reach it
argos changes [base]               what your change touches and the tests to run
argos overview                     central files, most used symbols, modules
argos path <from> <to>             the chain of calls between two symbols
argos mcp [folder]                 MCP server over stdio
argos squeeze                      shorten test output on stdin to failures and summary
argos doctor [folder]              check the setup and say what to fix
argos uninstall [folder] [--all]   undo init and delete the index (--all: every index and the local logs)
argos savings [days]               what the hooks saved you, from a local log
argos feedback [on|off|clear]      opt-in log: what the brief suggested, what the agent opened and edited
```

Configuration is a handful of environment variables; see the [docs](https://jhtjernsmo.github.io/argos/docs/#config).

## How it works

```text
your repo ──► tree-sitter ──► SQLite index (~/.cache/argos)
                                │  symbols, references, imports,
                                │  FTS5 full text, git history
                                ▼
            ranking: BM25 lists fused with reciprocal rank fusion,
            PageRank over the reference graph, commit messages
                                │
           ┌────────────────────┴────────────────────┐
           ▼                                         ▼
   hooks (brief, where,                      MCP server (context,
   outline, squeeze)                         symbol, impact, ...)
```

Changed files are re-indexed before every answer, usually in a few milliseconds. A hook run takes tens of milliseconds, and an error in a hook is swallowed: Argos never blocks the agent.

## Benchmark

The benchmark ships with the repository and runs on your own history: each task is a commit, and the agent gets the commit message and the code from before it.

```sh
node eval/agent.mjs --repos ../your-repo --per-repo 20 --arms base,argos-init
node eval/agent.mjs --repos ../your-repo --per-repo 10 --arms base,argos-init --mode edit --test-cmd 'npm test'
```

To check only the brief, with no model and no tokens:

```sh
node eval/brief.mjs --repos ../your-repo,../other-repo
```

On 166 commits from eight private repositories, a changed file was among the five files the brief suggested in 85% of tasks and suggested first in 45%.

The agent benchmark runs headless Claude Code on your account. Method, all results and the ranking experiments: [eval/README.md](eval/README.md).

## Contributing

Issues and pull requests are welcome. Good places to start: a language Argos does not parse yet, a test runner `squeeze` does not recognize, or a task where the brief points at the wrong code. See [CONTRIBUTING.md](CONTRIBUTING.md).

```sh
npm install
npm test            # node --test, no other tooling
```

## Roadmap

- Publish to npm
- Smaller, sharper briefs for edit tasks (where Argos does not save yet)

## License

[MIT](LICENSE)
