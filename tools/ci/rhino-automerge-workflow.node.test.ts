import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const workflow = readFileSync(
	new URL('../../.github/workflows/automerge.yml', import.meta.url),
	'utf8',
)
const signal = readFileSync(
	new URL('../../.github/workflows/automerge-signal.yml', import.meta.url),
	'utf8',
)
const runner = readFileSync(
	new URL('../../.github/automerge/run.js', import.meta.url),
	'utf8',
)

test('automerge runs the default-branch policy and does not check out pull request code', () => {
	expect(workflow).toContain("workflows:\n      - '✅ Validate'")
	expect(workflow).toContain("- 'Auto-merge signal'")
	expect(workflow).toContain('pull_request_target:')
	expect(workflow).toContain('issue_comment:')
	expect(workflow).not.toContain("cron: '*/15 * * * *'")
	expect(workflow).toContain('workflow_dispatch:')
	expect(workflow).not.toContain('check_run:')
	expect(workflow).not.toContain('Cursor Bugbot')
	expect(workflow).not.toContain('github.event.pull_request.head')
	expect(workflow).toContain(
		'ref: ${{ github.event.repository.default_branch }}',
	)
	expect(workflow).toContain('sparse-checkout: .github/automerge')
	expect(workflow).toContain('persist-credentials: false')
	expect(workflow).toContain('group: automerge-${{ github.repository }}')
	expect(workflow).toContain('cancel-in-progress: false')
	const job = workflow.slice(workflow.indexOf('jobs:'))
	expect(job).toContain('actions: write')
	expect(job).toContain('checks: read')
	expect(job).toContain('contents: write')
	expect(job).toContain('pull-requests: write')
	expect(job).toMatch(/^ {6}issues: write$/m)
	expect(workflow).toContain('DISCORD_WEBHOOK_PR_READY')
	expect(workflow).toContain('DISCORD_WEBHOOK_PR_MERGED')
	expect(workflow).toContain('.github/automerge/run.js')
	expect(workflow).toContain('Evaluate and enable native auto-merge')
})

test('the review signal workflow has no permissions and no checkout', () => {
	expect(signal).toContain('pull_request_review:')
	expect(signal).toContain('submitted')
	expect(signal).toContain('edited')
	expect(signal).toContain('dismissed')
	expect(signal).toMatch(/^permissions: \{\}$/m)
	expect(signal).not.toContain('actions/checkout')
	expect(signal).not.toContain('secrets.')
	expect(signal).toContain('timeout-minutes: 2')
})

test('run.js enables GitHub native auto-merge instead of squash-merging in Actions', () => {
	expect(runner).toContain('enablePullRequestAutoMerge')
	expect(runner).toContain('disablePullRequestAutoMerge')
	expect(runner).toContain('mergeMethod: SQUASH')
	expect(runner).toContain('expectedHeadOid')
	expect(runner).not.toContain('pulls.merge')
	expect(runner).not.toContain("workflow_id: 'deploy.yml'")
	expect(runner).not.toContain("workflow_id: 'preview.yml'")
})

const postMerge = readFileSync(
	new URL('../../.github/automerge/post-merge.js', import.meta.url),
	'utf8',
)

test('post-merge closes linked issues and posts merged Discord notices', () => {
	expect(postMerge).toContain('closingIssuesReferences')
	expect(postMerge).toContain("state_reason: 'completed'")
	expect(postMerge).toContain("state: 'closed'")
	expect(postMerge).toContain('DISCORD_WEBHOOK_PR_MERGED')
	expect(postMerge).toContain('native auto-merge')
	expect(postMerge).not.toContain('workflow_id')
})
