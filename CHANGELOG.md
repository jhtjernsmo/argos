# Changelog

## 0.1.1

- Search: a word in the request also matches a file named with its plural, so "task" finds `tasks.rs`.
- Feedback log: a task is settled from the files as the agent left them when it stopped, so later work in the repository no longer counts as the agent's. If a Stop hook makes the agent continue, the last stop counts.
- `argos init` adds a `Stop` hook for the feedback log. Run `npx argos-map init` again in repositories you have already set up.
- README: install from npm, how the index keeps up with your edits, and the hit rate of the brief.

## 0.1.0

First release.
