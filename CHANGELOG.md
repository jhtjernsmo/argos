# Changelog

## Unreleased

- `impact` counts every direct user. Users linked through a name defined more than once were dropped, names defined more than six times had no users at all, and calls inside Rust macros such as `assert!` were not indexed. It now says how many files use the target directly (and how many are tests), gives deeper counts as a lower bound, and says when a use may mean another definition. Indexes rebuild once.
- The brief and `context` say "weak match" when the best file shares only common words with the request or most of its words are not in the code. Short messages with no specific match get no brief.
- Words in strings, messages and comments keep letters like `æ`, `ø` and `å`, and Norwegian stop words are left out of searches.
- `.argos/aliases.txt`: pairs of words in two languages (`milestone = milepæl`) that a request in one finds the code in the other with.
- `eval/brief.mjs` reports how often a brief is weak, how often it misses every changed file while looking confident, and how many briefs are skipped.

## 0.1.1

- Search: a word in the request also matches a file named with its plural, so "task" finds `tasks.rs`.
- Feedback log: a task is settled from the files as the agent left them when it stopped, so later work in the repository no longer counts as the agent's. If a Stop hook makes the agent continue, the last stop counts.
- `argos init` adds a `Stop` hook for the feedback log. Run `npx argos-map init` again in repositories you have already set up.
- README: install from npm, how the index keeps up with your edits, and the hit rate of the brief.

## 0.1.0

First release.
