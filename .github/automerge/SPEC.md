# Auto-merge + Discord PR notifications — approved policy (Cameron, 2026-11-11)

## 1. Merge rule — ALL must hold on the PR's current head SHA

1. Base `main`; head branch in this repo (no forks); not draft; PR author
   `cameron-nye`.
2. Head branch is `cursor/*` OR a factory branch. Factory prefixes are one
   config list: `habits/issue-` and `factory/`.
3. The repo's CI workflow (`✅ Validate` for Rhino) has a run on exactly the
   head SHA. The latest run of that workflow is the newest `created_at`;
   `run_attempt` breaks a tie. An older run does not win because its attempt
   number is higher. That latest run must have concluded `success`. queued /
   in_progress / skipped / cancelled / neutral / stale never pass. A truncated
   or errored lookup of those runs is not eligible.
4. Bugbot is NOT a gate.
5. A factory reviewer verdict marker for exactly the head SHA says pass:
   `<!-- factory-review: verdict=pass sha=<40-hex head> -->`. Accept it only
   from a pull request review, never from an issue comment or a pull request
   review comment, and only when that review's `user.login` is the configured
   author (`cameron-nye`). The factory posts the review with Cameron's user
   token, and the repo has no other collaborators. Ignore a marker in an edited
   review (`lastEditedAt` is set) or in a dismissed or pending review. The
   latest accepted marker for that SHA wins. Markers for other SHAs are ignored.
   Required for cursor/* PRs too. No `factory-fixup-running` label on the PR.
6. No size cap.
7. No `no-automerge` label. Immediately before the merge, re-read the pull
   request. Refuse when the re-read failed, the head SHA changed, the pull
   request is not open, it is a draft, or `no-automerge` or
   `factory-fixup-running` is present. Otherwise enable GitHub native auto-merge
   (squash, `expectedHeadOid=<head>`). GitHub merges when branch ruleset checks
   pass.
8. If CI has not concluded, or no verdict exists, 60 minutes after the head was
   pushed (first workflow run `created_at` for the SHA, else the commit date),
   don't merge; post one "stuck or failed" notice per head SHA. A
   `factory-fixup-running` label older than 4 h is also "stuck".
9. Fail closed. If any GitHub lookup that eligibility depends on errors or is
   cut short, the pull request is not eligible: treat it as "wait", and as
   "stuck" once the same 60 minute timeout has passed. That covers linked issues
   (`closingIssuesReferences`), the files or diff (including `package.json`
   contents used for dependency checks), workflow runs, reviews, and labels
   (including fix-up label events). Paginate fully. Hitting a page or count
   limit is truncation, which is also not eligible. The only exception is
   closing linked issues after a merge, which may still warn and does not undo
   the merge.

## 2. Always manual (skip merge; post "ready for Cameron" only after CI is green and a passing factory review exists for the current head SHA)

The path globs are in the config `manualPaths`. Also manual:

- new dependencies or major version bumps in any package.json dependency section
  (for 0.x, a minor bump counts as major)
- the PR body or a linked issue (closingIssuesReferences) matching
  `deviceTestPattern`
- a reviewer verdict of fail (posts "stuck or failed", not "ready for Cameron")
- the `no-automerge` label

Renames count both the old and new paths. There's no manual rule for UX/product
changes.

## 3. Triggers (all execute the default-branch workflow)

- `workflow_run` completed, for both the CI workflow and "Auto-merge signal".
- `pull_request_target`: opened, reopened, synchronize, labeled, unlabeled,
  ready_for_review, edited.
- `issue_comment` created.
- `workflow_dispatch`.
- No `schedule` cron (stuck notices retry on the next event).

Reviews arrive as `pull_request_review`, so a tiny `automerge-signal.yml` (no
permissions, no checkout) exists only to fire `workflow_run`. Each run evaluates
every open PR on main. Use one concurrency group per repo, with no
cancel-in-progress.

## 4. Discord

- **Channels:** "ready for Cameron" goes to pr-ready, when CI is green and a
  passing factory review exists for the current head SHA but the PR isn't
  auto-mergeable; include the reasons. "Stuck or failed" goes to pr-ready.
  "Auto-merged" goes to pr-merged.
- **Message:** state, repo, PR number and title, link, and reason. Strip `@` and
  backticks from titles.
- **Dedupe:** per PR + SHA + state, using a hidden PR comment
  `<!-- automerge-notify: state=<s> sha=<sha> -->`. Dedupe markers are trusted
  only from `github-actions[bot]`. A marker from any other login, including
  `github-actions` without `[bot]`, a comment with no user, or any other person,
  is ignored, so it cannot suppress a notice. If Discord returns non-2xx, write
  no marker, so the next run retries.
- **Missing secret:** call `core.warning`, skip the post, write the marker with
  "Discord: skipped", and keep the job green.

## 5. After merge

- Dedupe markers are trusted only from `github-actions[bot]`.
- `automerge-post-merge.yml` on `pull_request` `closed` (merged) closes linked
  issues (closingIssuesReferences that are still OPEN) with state_reason
  completed and posts the merged Discord notice. A failed close only warns.
- Native auto-merge starts push and `pull_request` closed, so production deploy
  and preview cleanup use the normal Validate / Preview workflows (no dispatch
  from the Auto-merge job).

## 6. Acceptance tests (node:test)

- Happy path, plus cursor/* and factory/* branches.
- Ignores: draft, fork, author, base, branch, closed.
- CI failure gives failed. Cancelled, skipped, neutral and stale never pass.
  Queued waits, then goes stuck after 60 min. CI on another SHA is ignored. The
  latest run wins: newest `created_at`, then highest `run_attempt`. An older
  failed run that follows a newer success does not override that success, and a
  newer failure outranks an older success that has a higher attempt.
- A verdict for an older SHA is ignored. A verdict of fail gives failed. No
  verdict after 60 min gives stuck. A pass marker from another user, from an
  issue comment, or from an edited, dismissed, or pending review is ignored.
- A lookup that errors or is truncated waits, then goes stuck after 60 min. That
  includes linked issues, files, workflow runs, reviews, and labels.
- The fix-up label waits, and goes stuck when stale. `no-automerge` gives ready
  only after green CI and a passing review on the current head SHA.
- A 300-file PR still merges.
- Every `__mustBeManual` path gives ready after green CI and a passing review;
  every `__mustBeAuto` path gives merge. A rename from a manual path gives ready
  after that same review.
- Device-test text in the PR or a linked issue gives ready after green CI and a
  passing review.
- New-dependency and major-bump detection.
- The workflow's config block equals the fixture config.
- run.js against a fake GitHub:
  - native auto-merge is enabled for the pinned SHA (squash)
  - one Discord post per PR + SHA + state for ready/stuck (not merged in run.js)
  - a label added, a moved head, or a failed re-read immediately before enable
    does not enable auto-merge
  - a missing secret only warns
  - the webhook URL never appears anywhere
- post-merge.js against a fake GitHub:
  - the linked issue gets closed
  - one merged Discord post per PR + SHA with dedupe markers

## 9. Hardening acceptance tests

- Markers from `cameron-nye`, any other user, a comment with no user, or
  `github-actions` without `[bot]` are ignored. Only `github-actions[bot]`
  dedupes.
- `preMergeCheck` refuses a moved head, a closed pull request, a draft,
  `no-automerge`, `factory-fixup-running`, and a failed re-read.
- A forged non-bot marker still posts. The bot's own marker dedupes on the next
  run. The fake commenter is `github-actions[bot]`.
- A label added, a moved head, or a failed re-read immediately before the merge
  does not merge. The fake GitHub supplies that re-read through a `prGetSeq`
  sequence of `pulls.get` responses.
- An older failed CI run that follows a newer success does not override that
  success. A newer failure outranks an older success that has a higher attempt.

## Rhino binding

`AUTOMERGE_CONFIG` in `.github/workflows/automerge.yml` is the fixture
`.github/automerge/test/fixtures/config.json`, including the `__mustBeManual`
and `__mustBeAuto` lists the tests read. Eligibility ignores keys it does not
use.

The repo `package.json` is `"type": "module"`, so the Actions step loads
`run.js` with `import()` of the default-branch file. `require()` of that file
throws `ERR_REQUIRE_ESM`. The step still calls the default export with
`{ github, context, core }`.

Checkout is `actions/checkout@v6.0.2` (the pin Validate already uses) of
`github.event.repository.default_branch`, sparse path `.github/automerge`,
`persist-credentials: false`. `actions/github-script` is the same commit
Validate's other scripts use (`v8.0.0`). The draft's floating `checkout@v4` and
`github-script@v7` tags are not used.

Enable auto-merge with GraphQL `enablePullRequestAutoMerge` (`mergeMethod: SQUASH`,
`expectedHeadOid: <head>`). Disable with `disablePullRequestAutoMerge` when a
pull request becomes ineligible while auto-merge is queued.

Post-merge linked-issue close and merged Discord run from
`automerge-post-merge.yml` (`pull_request` `closed`, merged). Open linked issues
in this repository are `PATCH`ed with `state=closed` and `state_reason=completed`.

`manualPaths` adds real Rhino directories that were not in the first list:
`packages/worker/src/api-tokens/**`, `packages/worker/src/webhooks/**`,
`packages/worker/src/mcp/capabilities/webhooks/**`, and
`packages/worker/src/security/**`. Auth modules that are files rather than
directories are also manual: `packages/worker/src/oauth-*`,
`packages/worker/src/mcp-auth*`, and the auth, auth-provider, and Stripe webhook
handlers. Other files in `packages/worker/src/app/handlers/` stay auto.

Concluded CI other than `success` is `failed` (including cancelled, skipped,
neutral, and stale). `no-automerge` and other manual reasons are `ready` only
after CI is green and a passing factory review exists for the current head SHA.
Path, dependency, and device-test reasons are posted once those gates pass. A
verdict of fail is `failed`, not ready. The 15-minute sweep lists open pull
requests only, so a dispatch that crashes after the merge is not retried from a
closed pull request; deploy still skips a SHA that is already queued or green.
Each eligibility lookup pages until the API says it is done. The cap is 40 pages
of 100. A further page, a missing page cursor, a non-array body, or a thrown
request marks that pull request `lookup incomplete`: wait, then stuck after 60
minutes. It is not merged from the pages already read. Closing a linked issue
after the merge still only warns. A Discord marker comment that fails to post
warns and still leaves the merge and the dispatches in place.
