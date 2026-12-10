# Contributing to Argos

Thanks for wanting to help. Argos is small on purpose: plain Node.js ES modules, no build step, no framework, and `node --test` for tests.

## Setup

```sh
git clone https://github.com/jhtjernsmo/argos.git
cd argos
npm install
npm test
```

You need Node.js 22.13 or later (Argos uses the built-in `node:sqlite`) and git.

Try your change on a real repository:

```sh
node bin/argos.mjs index ../some-repo
node bin/argos.mjs context "where are invoices sent" # from inside ../some-repo
node bin/argos.mjs init ../some-repo                 # hooks now point at your checkout
```

## Where things are

| Path | What |
|---|---|
| `bin/argos.mjs` | the CLI |
| `src/hooks.mjs` | the four hooks (brief, where, outline, squeeze) |
| `src/squeeze.mjs` | which commands get squeezed and how output is shortened |
| `src/init.mjs`, `src/doctor.mjs` | setup for each agent, and the check of it |
| `src/index/` | parsing, the SQLite index, search and ranking, the call graph, the MCP server |
| `src/index/languages.mjs` | tree-sitter grammars and the queries per language |
| `web/`, `src/server.mjs` | the live view |
| `eval/` | the benchmark (see `eval/README.md`) |
| `site/` | the website, deployed by `.github/workflows/pages.yml` |

## Good first contributions

- **A test runner `squeeze` does not know.** Add it to `RUNNERS` in `src/squeeze.mjs` with a test in `test/squeeze.test.mjs`.
- **A language.** Add the grammar and queries in `src/index/languages.mjs` and a fixture in `test/languages.test.mjs`.
- **A brief that points at the wrong code.** Open an issue with the request and the files that should have come up. A failing case is as useful as a fix.

## Pull requests

- Keep a pull request to one change, with a test for it. `npm test` must pass.
- Hooks must never get in the agent's way: on any error they print nothing.
- Argos stays local. No network calls, no telemetry, no model downloads.
- Ranking changes need numbers. Run `node eval/brief.mjs --repos ../a,../b` before and after and put both in the pull request; a change that helps one repository and hurts another is not a win.
- Commit messages: `type: what changed` (`feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`).

## Reporting a security problem

Please do not open a public issue; see [SECURITY.md](SECURITY.md).
