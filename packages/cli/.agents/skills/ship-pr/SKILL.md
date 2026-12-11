---
name: ship-pr
description: >
  Babysit a pull request to done. On NyneEleven-Labs/rhino, follow the root
  rhino-ship-pr skill: Bugbot is not a merge gate, file friction on this fork,
  and do not call @kentcdodds/ship-pr or Discord. Upstream kody-hq/kody still
  ticks the ship-pr package. Use when a pull request needs to be shepherded to
  done.
---

# Ship a pull request

## Rhino fork

This checkout is Cameron's fork. Follow
[rhino-ship-pr](../../../../../.agents/skills/rhino-ship-pr/SKILL.md). Stop
here. Do not run the tick command below. Do not call `@kentcdodds/ship-pr` or
post to Discord. Do not open issues on Kent's repositories.

## Upstream (kody-hq/kody only)

```bash
npx @kodycodes/cli execute --local --org kody \
  --code 'import run from "kody:@kody/kody-factory/ship-pr/tick"; export default (p) => run(p)' \
  --params '{
    "prUrl": "https://github.com/OWNER/REPO/pull/N",
    "risk": "medium",
    "applySafeAutomations": true
  }'
```

Follow what it returns, re-ticking until `exit.done`. The PR also shows up as a
card on the factory board, so anyone can see where it is.

Run every follow-up tick suggests (`decide`, `reply-review`, `reply-comment`,
`review-sort`, `merge`) from `kody:@kody/kody-factory/ship-pr/*` with
`--org kody`. The factory has no `send-summary` yet; send the summary with
`kody:@kentcdodds/ship-pr/send-summary` (Remove when: `@kody/kody-factory`
publishes `./ship-pr/send-summary`, #5420). Decisions live in the package that
recorded them, so a `kody:@kentcdodds/ship-pr/decide` call is invisible to the
factory tick and leaves it stuck. If the factory tick errors, the old
`kody:@kentcdodds/ship-pr/*` (run without `--org kody`, same params) still
works: run the whole loop there, and file friction on `@kody/kody-factory`.

- **Risk:** pick `low`, `medium`, or `high` yourself. High means auth, secrets,
  billing, data migrations, destructive changes, or anything hard to undo.
- **Merge:** auto-merge low and medium once CI is green and valid reviewer
  feedback is handled. High waits for Kent unless he explicitly said to merge.
