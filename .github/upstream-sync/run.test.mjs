import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
	CONFLICT_LIST_CAP,
	RHINO_MD_PATH,
	cliMain,
	computeRiskSignals,
	extractSyncPoint,
	isOpenSyncIssue,
	parseDivergencePaths,
	rewriteSyncPointParagraph,
	runUpstreamSyncWorkflow,
} from './run.mjs'

const SHA_OLD = '9facfa55f53669cd8156dee3b6401cc15611b2a6'
const SHA_SYNC = 'd36d1ae62c97c315841809c1e1a470d65727fc71'

const REAL_RHINO_MD_SNIPPET = `# Rhino fork

This repository is Cameron Nye's private fork of
[kody-hq/kody](https://github.com/kody-hq/kody) (Kent C. Dodds' Kody). The
product name people see is **Rhino** (NyneEleven Labs). Upstream internals stay
named Kody.

## Upstream sync point

Last synced to \`kody-hq/kody\` \`${SHA_SYNC}\`
(2026-12-01, "Let enablementEnable turn an approved webhook back on when nothing
changed (#5775)"). The previous merge base was
\`${SHA_OLD}\` (2026-11-15, "chore(license):
relicense Kody under the Kody License (modified FSL), free for personal use
(#5180)").

Upstream now keeps the soft-deleted org fixture and the mailbox provider-index
repair stamp relative to the clock, so those two test files are no longer fork
edits. The auth-cache restore tombstone in
\`packages/worker/src/mcp-auth-cache.node.test.ts\` stays relative to the clock.
Upstream still stamps a fixed date there.

## Minimal divergence

Rhino stays as close to upstream \`kody-hq/kody\` as possible.

## Divergence list

Intentional differences from upstream. Each row is a file this fork edits on
purpose.

| File | Why |
| --- | --- |
| \`docs/contributing/rhino.md\` | Additive fork rules (this page). |
| \`.github/workflows/automerge.yml\` | Automerge config. |
| \`packages/worker/src/mcp-auth-cache.node.test.ts\` | Clock-relative tombstone. |

## Other table unrelated to divergence

| Label | Purpose |
| --- | --- |
| \`needs-cameron\` | Hold auto-merge. |
`

function git(cwd, ...args) {
	return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
		cwd,
		encoding: 'utf8',
	}).trim()
}

function commitFile(
	repoDir,
	relPath,
	content,
	message,
	dateIso = '2026-12-01T12:00:00Z',
) {
	const full = path.join(repoDir, relPath)
	fs.mkdirSync(path.dirname(full), { recursive: true })
	fs.writeFileSync(full, content, 'utf8')
	git(repoDir, 'add', relPath)
	execFileSync('git', ['-c', 'core.fsmonitor=false', 'commit', '-m', message], {
		cwd: repoDir,
		encoding: 'utf8',
		env: {
			...process.env,
			GIT_AUTHOR_DATE: dateIso,
			GIT_COMMITTER_DATE: dateIso,
		},
	})
	return git(repoDir, 'rev-parse', 'HEAD')
}

function setupFixtureRepos({
	divergenceFileContent = 'fork customized\n',
	includeRhinoMd = true,
} = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rhino-upstream-sync-'))
	const upstreamBare = path.join(root, 'upstream.git')
	const originBare = path.join(root, 'origin.git')
	const upstreamSeed = path.join(root, 'upstream-seed')
	const rhinoWork = path.join(root, 'rhino-work')

	git(root, 'init', '--bare', '--initial-branch=main', upstreamBare)
	git(root, 'init', '--bare', '--initial-branch=main', originBare)

	// Seed upstream repo with base commit and sync-point commit.
	git(root, 'clone', upstreamBare, upstreamSeed)
	git(upstreamSeed, 'config', 'user.name', 'kody-bot')
	git(upstreamSeed, 'config', 'user.email', 'kody@example.com')
	commitFile(
		upstreamSeed,
		'README.md',
		'Kody base\n',
		'base commit',
		'2026-11-15T12:00:00Z',
	)
	commitFile(
		upstreamSeed,
		'packages/worker/src/mcp-auth-cache.node.test.ts',
		'upstream line\n',
		'Let enablementEnable turn an approved webhook back on (#5775)',
		'2026-12-01T12:00:00Z',
	)
	const syncSha = git(upstreamSeed, 'rev-parse', 'HEAD')
	git(upstreamSeed, 'push', 'origin', 'main')

	// Create rhino clone from the same base history, customize divergence file & add rhino.md.
	git(root, 'clone', upstreamBare, rhinoWork)
	git(rhinoWork, 'config', 'user.name', 'cameron-nye')
	git(rhinoWork, 'config', 'user.email', 'cameron-nye@users.noreply.github.com')
	git(rhinoWork, 'remote', 'set-url', 'origin', originBare)

	const initialMd = REAL_RHINO_MD_SNIPPET.replace(SHA_SYNC, syncSha)
	if (includeRhinoMd) {
		commitFile(
			rhinoWork,
			RHINO_MD_PATH,
			initialMd,
			'docs(rhino): initial fork notes',
			'2026-12-02T12:00:00Z',
		)
	}
	commitFile(
		rhinoWork,
		'.github/workflows/automerge.yml',
		divergenceFileContent,
		'chore: add automerge workflow',
		'2026-12-02T12:01:00Z',
	)
	git(rhinoWork, 'push', '-u', 'origin', 'main')

	return {
		root,
		upstreamBare,
		originBare,
		upstreamSeed,
		rhinoWork,
		syncSha,
		cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
	}
}

function makeFakeGitHub({
	openPulls = [],
	openIssues = [],
	bigPlanExists = false,
	mergeableSequence = [null, true],
} = {}) {
	const requests = []
	const pulls = [...openPulls]
	const issues = [...openIssues]
	const prComments = []
	const addedLabels = []
	let nextNumber = 100
	let pollIdx = 0

	const githubFetch = async (urlStr, init = {}) => {
		const url = new URL(urlStr)
		const method = (init.method || 'GET').toUpperCase()
		const body =
			typeof init.body === 'string' ? JSON.parse(init.body) : undefined
		requests.push({ method, path: url.pathname + url.search, body })

		if (method === 'GET' && url.pathname.endsWith('/pulls')) {
			return new Response(
				JSON.stringify(pulls.filter((p) => (p.state || 'open') === 'open')),
				{
					status: 200,
				},
			)
		}
		if (method === 'GET' && /\/pulls\/\d+$/.test(url.pathname)) {
			const num = Number(url.pathname.split('/').pop())
			const found = pulls.find((p) => p.number === num)
			const mergeable =
				mergeableSequence[Math.min(pollIdx, mergeableSequence.length - 1)]
			pollIdx += 1
			return new Response(
				JSON.stringify({ ...(found || { number: num }), mergeable }),
				{
					status: 200,
				},
			)
		}
		if (method === 'GET' && url.pathname.endsWith('/issues')) {
			return new Response(
				JSON.stringify(issues.filter((i) => (i.state || 'open') === 'open')),
				{
					status: 200,
				},
			)
		}
		if (method === 'GET' && url.pathname.endsWith('/labels/big-plan')) {
			return new Response(
				JSON.stringify(
					bigPlanExists ? { name: 'big-plan' } : { message: 'Not Found' },
				),
				{ status: bigPlanExists ? 200 : 404 },
			)
		}
		if (method === 'POST' && url.pathname.endsWith('/pulls')) {
			nextNumber += 1
			const created = {
				number: nextNumber,
				state: 'open',
				html_url: `https://github.com/NyneEleven-Labs/rhino/pull/${nextNumber}`,
				title: body.title,
				body: body.body,
				head: { ref: body.head },
				base: { ref: body.base },
				draft: Boolean(body.draft),
				labels: [],
			}
			pulls.push(created)
			return new Response(JSON.stringify(created), { status: 201 })
		}
		if (method === 'POST' && url.pathname.endsWith('/issues')) {
			nextNumber += 1
			const created = {
				number: nextNumber,
				state: 'open',
				html_url: `https://github.com/NyneEleven-Labs/rhino/issues/${nextNumber}`,
				title: body.title,
				body: body.body,
				labels: (body.labels || []).map((name) => ({ name })),
			}
			issues.push(created)
			return new Response(JSON.stringify(created), { status: 201 })
		}
		if (method === 'POST' && /\/issues\/\d+\/labels$/.test(url.pathname)) {
			const num = Number(url.pathname.split('/').slice(-2, -1)[0])
			addedLabels.push({ number: num, labels: body.labels })
			const pr = pulls.find((p) => p.number === num)
			if (pr) {
				for (const name of body.labels) {
					if (!pr.labels.some((l) => l.name === name)) pr.labels.push({ name })
				}
			}
			return new Response(
				JSON.stringify(body.labels.map((name) => ({ name }))),
				{ status: 200 },
			)
		}
		if (method === 'POST' && /\/issues\/\d+\/comments$/.test(url.pathname)) {
			const num = Number(url.pathname.split('/').slice(-2, -1)[0])
			prComments.push({ number: num, body: body.body })
			return new Response(
				JSON.stringify({ id: prComments.length, body: body.body }),
				{
					status: 201,
				},
			)
		}

		return new Response(
			JSON.stringify({ message: `Unhandled ${method} ${url.pathname}` }),
			{
				status: 404,
			},
		)
	}

	const writeRequests = () => requests.filter((r) => r.method !== 'GET')

	return {
		githubFetch,
		requests,
		writeRequests,
		pulls,
		issues,
		prComments,
		addedLabels,
	}
}

function makeFakeDiscord() {
	const posts = []
	const discordFetch = async (url, init) => {
		posts.push({ url, body: JSON.parse(init.body) })
		return new Response(null, { status: 204 })
	}
	return { discordFetch, posts }
}

test('pure helpers: extractSyncPoint, parseDivergencePaths, rewriteSyncPointParagraph, and computeRiskSignals on real rhino.md text', () => {
	assert.equal(extractSyncPoint(REAL_RHINO_MD_SNIPPET), SHA_SYNC)

	const paths = parseDivergencePaths(REAL_RHINO_MD_SNIPPET)
	assert.deepEqual([...paths].sort(), [
		'.github/workflows/automerge.yml',
		'docs/contributing/rhino.md',
		'packages/worker/src/mcp-auth-cache.node.test.ts',
	])
	assert.equal(
		paths.has('needs-cameron'),
		false,
		'must ignore unrelated tables after Divergence list',
	)

	const newSha = 'a'.repeat(40)
	const updated = rewriteSyncPointParagraph(REAL_RHINO_MD_SNIPPET, {
		newSha,
		newDate: '2026-12-15',
		newSubject: 'feat: sync "upstream" cleanly',
		oldSha: SHA_SYNC,
		oldDate: '2026-12-01',
		oldSubject: 'Let enablementEnable turn an approved webhook back on (#5775)',
	})
	assert.equal(extractSyncPoint(updated), newSha)
	assert.ok(updated.includes(`\`${SHA_SYNC}\` (2026-12-01`))
	assert.ok(updated.includes('Upstream now keeps the soft-deleted org fixture'))
	assert.ok(
		updated.includes(
			'| `.github/workflows/automerge.yml` | Automerge config. |',
		),
	)

	const risks = computeRiskSignals(
		[
			'README.md',
			'.github/workflows/automerge.yml',
			'.github/workflows/validate.yml',
			'wrangler.jsonc',
			'.env.example',
			'package-lock.json',
		],
		paths,
	)
	assert.deepEqual(risks.divergenceMatches, ['.github/workflows/automerge.yml'])
	assert.deepEqual(risks.infraWorkflowEnvPaths, [
		'.env.example',
		'.github/workflows/automerge.yml',
		'.github/workflows/validate.yml',
		'wrangler.jsonc',
	])
	assert.equal(risks.packageLockChanged, true)
})

test('up-to-date noop performs zero pushes, zero API writes, and zero Discord posts', async () => {
	const fx = setupFixtureRepos()
	try {
		const gh = makeFakeGitHub()
		const discord = makeFakeDiscord()
		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
		})
		assert.equal(res.outcome, 'noop')
		assert.equal(res.reason, 'up_to_date')
		assert.equal(res.pushed, false)
		assert.equal(gh.writeRequests().length, 0)
		assert.equal(discord.posts.length, 0)
	} finally {
		fx.cleanup()
	}
})

test('clean merge (live): creates --no-ff merge commit + single rhino.md commit, opens non-draft PR, polls mergeable, and posts Discord', async () => {
	const fx = setupFixtureRepos()
	try {
		commitFile(
			fx.upstreamSeed,
			'src/feature.ts',
			'export const v = 1\n',
			'feat: add feature',
			'2026-12-10T12:00:00Z',
		)
		commitFile(
			fx.upstreamSeed,
			'.github/workflows/ci.yml',
			'name: ci\n',
			'ci: update workflow',
			'2026-12-11T12:00:00Z',
		)
		const upHead = commitFile(
			fx.upstreamSeed,
			'package-lock.json',
			'{"lockfileVersion":3}\n',
			'chore: lockfile',
			'2026-12-12T12:00:00Z',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const gh = makeFakeGitHub({ mergeableSequence: [null, true] })
		const discord = makeFakeDiscord()
		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
			mergeablePollIntervalMs: 1,
			mergeablePollTimeoutMs: 50,
			sleep: async () => {},
		})

		assert.equal(res.outcome, 'pr_opened')
		assert.equal(res.pushed, true)
		assert.equal(res.commitCount, 3)
		assert.equal(res.changedFileCount, 3)
		assert.equal(res.mergeable, true)
		assert.equal(res.discordPosted, true)

		const branchName = `sync/upstream-kody-${upHead.slice(0, 9)}`
		assert.equal(res.branchName, branchName)

		// Verify remote branch has rhino.md commit -> 2-parent merge commit
		const remoteHeads = git(fx.originBare, 'show-ref', '--heads')
		assert.ok(remoteHeads.includes(`refs/heads/${branchName}`))
		const logLines = git(
			fx.originBare,
			'log',
			'--format=%P|%s',
			'-n',
			'2',
			`refs/heads/${branchName}`,
		).split('\n')
		assert.match(
			logLines[0],
			/^[^ ]+\|docs\(rhino\): record upstream sync point/,
		)
		const mergeParents = logLines[1].split('|')[0].split(' ')
		assert.equal(
			mergeParents.length,
			2,
			'merge commit must have 2 parents (never squash)',
		)

		const pr = gh.pulls[0]
		assert.equal(pr.draft, false)
		assert.equal(
			pr.title,
			`merge(kody-hq/kody): sync upstream main at ${upHead.slice(0, 9)}`,
		)
		assert.ok(pr.body.includes(`<!-- upstream-sync: sha=${upHead} -->`))
		assert.ok(pr.body.includes(`compare/${fx.syncSha}...${upHead}`))
		assert.ok(pr.body.includes('.github/workflows/ci.yml'))
		assert.ok(pr.body.includes('`package-lock.json` changed: **yes**'))
		assert.ok(pr.body.includes('Merge with a merge commit, never squash'))
		assert.deepEqual(gh.addedLabels[0].labels, [
			'needs-cameron',
			'no-automerge',
		])
		assert.equal(gh.prComments.length, 0)
		assert.equal(discord.posts.length, 1)
		assert.match(discord.posts[0].body.content, /Upstream sync PR ready/)
		assert.deepEqual(discord.posts[0].body.allowed_mentions, { parse: [] })
	} finally {
		fx.cleanup()
	}
})

test('clean merge where main moved (mergeable=false): posts one comment, ensures needs-cameron, notifies Discord, and files no conflict issue', async () => {
	const fx = setupFixtureRepos()
	try {
		commitFile(
			fx.upstreamSeed,
			'src/clean.ts',
			'export const ok = true\n',
			'feat: clean change',
			'2026-12-10T12:00:00Z',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const gh = makeFakeGitHub({ mergeableSequence: [null, false] })
		const discord = makeFakeDiscord()
		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
			mergeablePollIntervalMs: 1,
			mergeablePollTimeoutMs: 50,
			sleep: async () => {},
		})

		assert.equal(res.outcome, 'pr_opened')
		assert.equal(res.mergeable, false)
		assert.equal(gh.prComments.length, 1)
		assert.match(gh.prComments[0].body, /mergeable: false/)
		assert.equal(gh.issues.length, 0, 'must NOT open a second conflict issue')
		assert.equal(discord.posts.length, 1)
		assert.match(discord.posts[0].body.content, /mergeable: false/)
	} finally {
		fx.cleanup()
	}
})

test('conflict (live): aborts merge cleanly, pushes nothing, caps conflict list at 200 with full count, and opens held T3 issue', async () => {
	const fx = setupFixtureRepos()
	try {
		// Create 205 conflicting files on both rhino main and upstream main.
		const totalConflicts = CONFLICT_LIST_CAP + 5
		for (let i = 0; i < totalConflicts; i += 1) {
			const rel = `conflicts/file-${String(i).padStart(3, '0')}.txt`
			fs.mkdirSync(path.join(fx.rhinoWork, 'conflicts'), { recursive: true })
			fs.writeFileSync(
				path.join(fx.rhinoWork, rel),
				`rhino version ${i}\n`,
				'utf8',
			)
			fs.mkdirSync(path.join(fx.upstreamSeed, 'conflicts'), { recursive: true })
			fs.writeFileSync(
				path.join(fx.upstreamSeed, rel),
				`upstream version ${i}\n`,
				'utf8',
			)
		}
		git(fx.rhinoWork, 'add', 'conflicts')
		git(fx.rhinoWork, 'commit', '-m', 'rhino conflicting files')
		git(fx.rhinoWork, 'push', 'origin', 'main')

		git(fx.upstreamSeed, 'add', 'conflicts')
		git(fx.upstreamSeed, 'commit', '-m', 'upstream conflicting files')
		const upHead = git(fx.upstreamSeed, 'rev-parse', 'HEAD')
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const beforeRefs = git(fx.originBare, 'show-ref')
		const gh = makeFakeGitHub({ bigPlanExists: false })
		const discord = makeFakeDiscord()

		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
		})

		assert.equal(res.outcome, 'conflicts_issue_opened')
		assert.equal(res.pushed, false)
		assert.equal(res.conflictCount, totalConflicts)
		assert.equal(
			git(fx.originBare, 'show-ref'),
			beforeRefs,
			'conflict path must push nothing',
		)
		assert.equal(
			git(fx.rhinoWork, 'status', '--porcelain'),
			'',
			'working tree must be clean after abort',
		)

		assert.equal(gh.pulls.length, 0)
		assert.equal(gh.issues.length, 1)
		const issue = gh.issues[0]
		assert.equal(
			issue.title,
			`merge(kody-hq/kody): resolve upstream sync conflicts at ${upHead.slice(0, 9)}`,
		)
		assert.deepEqual(
			issue.labels.map((l) => l.name),
			['t3', 'spec-ready', 'hold'],
		)
		assert.ok(issue.body.includes(`<!-- upstream-sync: sha=${upHead} -->`))
		assert.ok(issue.body.includes(`${totalConflicts} total`))
		assert.ok(
			issue.body.includes(
				`conflicts/file-${String(CONFLICT_LIST_CAP - 1).padStart(3, '0')}.txt`,
			),
		)
		assert.equal(
			issue.body.includes(
				`conflicts/file-${String(CONFLICT_LIST_CAP).padStart(3, '0')}.txt`,
			),
			false,
			'conflict list in issue body must be capped at 200 files',
		)
		assert.ok(
			issue.body.includes(
				`and 5 more conflicted files (total: ${totalConflicts})`,
			),
		)
		assert.equal(discord.posts.length, 1)
		assert.match(
			discord.posts[0].body.content,
			new RegExp(`${totalConflicts} conflicted`),
		)
	} finally {
		fx.cleanup()
	}
})

test('dedupe skips on open sync PR or open sync issue marker, while closed-unmerged items do not block', async () => {
	const fx = setupFixtureRepos()
	try {
		const upHead = commitFile(
			fx.upstreamSeed,
			'src/new.ts',
			'export const n = 1\n',
			'feat: new commit',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		// 1. Open PR with sync/upstream-kody-* or cursor/sync-upstream-kody-* blocks
		for (const pr of [
			{
				number: 61,
				state: 'open',
				title: 'Anything',
				head: { ref: 'cursor/sync-upstream-kody-123' },
			},
			{
				number: 62,
				state: 'open',
				title: 'Anything',
				head: { ref: 'sync/upstream-kody-456' },
			},
			{
				number: 63,
				state: 'open',
				title: 'Sync upstream kody main',
				head: { ref: 'manual-branch' },
			},
		]) {
			const gh = makeFakeGitHub({ openPulls: [pr] })
			const discord = makeFakeDiscord()
			const res = await runUpstreamSyncWorkflow({
				cwd: fx.rhinoWork,
				upstreamUrl: fx.upstreamBare,
				dryRun: false,
				token: 'tok',
				discordWebhookUrl: 'https://discord.test/hook',
				githubFetch: gh.githubFetch,
				discordFetch: discord.discordFetch,
			})
			assert.equal(res.outcome, 'noop')
			assert.equal(res.reason, 'dedupe_skip')
			assert.equal(gh.writeRequests().length, 0)
			assert.equal(discord.posts.length, 0)
		}

		// 2. Open issue with upstream-sync marker blocks
		{
			const gh = makeFakeGitHub({
				openIssues: [
					{
						number: 99,
						state: 'open',
						title: 'Resolve conflicts',
						body: `<!-- upstream-sync: sha=${upHead} -->`,
					},
				],
			})
			const discord = makeFakeDiscord()
			const res = await runUpstreamSyncWorkflow({
				cwd: fx.rhinoWork,
				upstreamUrl: fx.upstreamBare,
				dryRun: false,
				token: 'tok',
				discordWebhookUrl: 'https://discord.test/hook',
				githubFetch: gh.githubFetch,
				discordFetch: discord.discordFetch,
			})
			assert.equal(res.outcome, 'noop')
			assert.equal(res.reason, 'dedupe_skip')
			assert.equal(gh.writeRequests().length, 0)
			assert.equal(discord.posts.length, 0)
		}

		// 3. Closed-unmerged PR & issue for the same SHA do NOT block (Decision D5)
		{
			const gh = makeFakeGitHub({
				openPulls: [
					{
						number: 50,
						state: 'closed',
						title: `merge(kody-hq/kody): sync upstream main at ${upHead.slice(0, 9)}`,
						head: { ref: `sync/upstream-kody-${upHead.slice(0, 9)}` },
					},
				],
				openIssues: [
					{
						number: 51,
						state: 'closed',
						title: 'old conflict',
						body: `<!-- upstream-sync: sha=${upHead} -->`,
					},
				],
			})
			const res = await runUpstreamSyncWorkflow({
				cwd: fx.rhinoWork,
				upstreamUrl: fx.upstreamBare,
				dryRun: true,
				token: 'tok',
				githubFetch: gh.githubFetch,
			})
			assert.equal(res.outcome, 'dry_run_clean')
		}
	} finally {
		fx.cleanup()
	}
})

test('branch reuse: existing remote sync/upstream-kody-<sha9> without open PR opens PR without re-merging', async () => {
	const fx = setupFixtureRepos()
	try {
		const upHead = commitFile(
			fx.upstreamSeed,
			'src/reused.ts',
			'export const r = 1\n',
			'feat: reused',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')
		const branchName = `sync/upstream-kody-${upHead.slice(0, 9)}`

		// Simulate a prior run that pushed the branch before PR creation failed.
		git(fx.rhinoWork, 'checkout', '-b', branchName)
		commitFile(
			fx.rhinoWork,
			'src/preexisting-on-branch.txt',
			'ready\n',
			'preexisting sync branch commit',
		)
		git(fx.rhinoWork, 'push', 'origin', branchName)
		git(fx.rhinoWork, 'checkout', 'main')
		git(fx.rhinoWork, 'branch', '-D', branchName)
		const shaBefore = git(
			fx.originBare,
			'rev-parse',
			`refs/heads/${branchName}`,
		)

		const gh = makeFakeGitHub({ mergeableSequence: [true] })
		const discord = makeFakeDiscord()
		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
			mergeablePollIntervalMs: 1,
			mergeablePollTimeoutMs: 50,
			sleep: async () => {},
		})

		assert.equal(res.outcome, 'pr_opened')
		assert.equal(res.reusedBranch, true)
		assert.equal(res.pushed, false)
		assert.equal(
			git(fx.originBare, 'rev-parse', `refs/heads/${branchName}`),
			shaBefore,
		)
		assert.equal(gh.pulls.length, 1)
		assert.equal(gh.pulls[0].head.ref, branchName)
		assert.equal(discord.posts.length, 1)
	} finally {
		fx.cleanup()
	}
})

test('squash detector aborts without merging or pushing when rhino.md sync SHA is not an ancestor of origin/main', async () => {
	const fx = setupFixtureRepos()
	try {
		const nonAncestorSha = 'deadbeef'.repeat(5)
		const badMd = REAL_RHINO_MD_SNIPPET.replace(SHA_SYNC, nonAncestorSha)
		commitFile(
			fx.rhinoWork,
			RHINO_MD_PATH,
			badMd,
			'docs: simulated squashed sync sha',
		)
		git(fx.rhinoWork, 'push', 'origin', 'main')

		commitFile(
			fx.upstreamSeed,
			'src/next.ts',
			'export const x = 2\n',
			'feat: next',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const beforeRefs = git(fx.originBare, 'show-ref')
		const gh = makeFakeGitHub()
		const discord = makeFakeDiscord()

		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			runUrl: 'https://github.com/NyneEleven-Labs/rhino/actions/runs/42',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
		})

		assert.equal(res.outcome, 'squash_detected')
		assert.equal(res.pushed, false)
		assert.equal(res.notifiedFailure, true)
		assert.equal(git(fx.originBare, 'show-ref'), beforeRefs)
		assert.equal(gh.writeRequests().length, 0)
		assert.equal(discord.posts.length, 1)
		assert.match(discord.posts[0].body.content, /squash detected/i)
		assert.match(discord.posts[0].body.content, /actions\/runs\/42/)
	} finally {
		fx.cleanup()
	}
})

test('dry-run makes zero writes (zero pushes, zero GitHub writes, zero Discord posts) for both clean and conflict outcomes', async () => {
	// Clean dry-run
	{
		const fx = setupFixtureRepos()
		try {
			commitFile(
				fx.upstreamSeed,
				'src/clean.ts',
				'export const c = 1\n',
				'feat: clean',
			)
			git(fx.upstreamSeed, 'push', 'origin', 'main')

			const beforeRefs = git(fx.originBare, 'show-ref')
			const beforeHead = git(fx.rhinoWork, 'rev-parse', 'HEAD')
			const gh = makeFakeGitHub()
			const discord = makeFakeDiscord()

			const res = await runUpstreamSyncWorkflow({
				cwd: fx.rhinoWork,
				upstreamUrl: fx.upstreamBare,
				dryRun: true,
				token: 'tok',
				discordWebhookUrl: 'https://discord.test/hook',
				githubFetch: gh.githubFetch,
				discordFetch: discord.discordFetch,
			})

			assert.equal(res.outcome, 'dry_run_clean')
			assert.equal(res.pushed, false)
			assert.equal(git(fx.originBare, 'show-ref'), beforeRefs)
			assert.equal(git(fx.rhinoWork, 'rev-parse', 'HEAD'), beforeHead)
			assert.equal(git(fx.rhinoWork, 'status', '--porcelain'), '')
			assert.equal(gh.writeRequests().length, 0)
			assert.equal(discord.posts.length, 0)
		} finally {
			fx.cleanup()
		}
	}

	// Conflict dry-run
	{
		const fx = setupFixtureRepos({ divergenceFileContent: 'rhino-side\n' })
		try {
			commitFile(
				fx.upstreamSeed,
				'.github/workflows/automerge.yml',
				'upstream-side\n',
				'conflict upstream',
			)
			git(fx.upstreamSeed, 'push', 'origin', 'main')

			const beforeRefs = git(fx.originBare, 'show-ref')
			const beforeHead = git(fx.rhinoWork, 'rev-parse', 'HEAD')
			const gh = makeFakeGitHub()
			const discord = makeFakeDiscord()

			const res = await runUpstreamSyncWorkflow({
				cwd: fx.rhinoWork,
				upstreamUrl: fx.upstreamBare,
				dryRun: true,
				token: 'tok',
				discordWebhookUrl: 'https://discord.test/hook',
				githubFetch: gh.githubFetch,
				discordFetch: discord.discordFetch,
			})

			assert.equal(res.outcome, 'dry_run_conflicts')
			assert.equal(res.conflictCount, 1)
			assert.deepEqual(res.conflicts, ['.github/workflows/automerge.yml'])
			assert.equal(res.pushed, false)
			assert.equal(git(fx.originBare, 'show-ref'), beforeRefs)
			assert.equal(git(fx.rhinoWork, 'rev-parse', 'HEAD'), beforeHead)
			assert.equal(git(fx.rhinoWork, 'status', '--porcelain'), '')
			assert.equal(gh.writeRequests().length, 0)
			assert.equal(discord.posts.length, 0)
		} finally {
			fx.cleanup()
		}
	}
})

test('extractSyncPoint scopes strictly to ## Upstream sync point and matches backticked Last synced line', () => {
	const singleLineTwoShas = `# Rhino fork

## Upstream sync point

Last synced to \`kody-hq/kody\` \`${SHA_SYNC}\` (previous \`${SHA_OLD}\`).

## Minimal divergence
`
	assert.equal(extractSyncPoint(singleLineTwoShas), SHA_SYNC)

	const shaOnlyInLaterSection = `# Rhino fork

## Upstream sync point

Not synced yet.

## Other section

Reference commit \`${SHA_SYNC}\` lives outside Upstream sync point.
`
	assert.equal(extractSyncPoint(shaOnlyInLaterSection), null)

	const missingHeading = `# Rhino fork

Last synced to \`kody-hq/kody\` \`${SHA_SYNC}\`.
`
	assert.equal(extractSyncPoint(missingHeading), null)
})

test('sync_sha_missing aborts cleanly without pushing and notifies Discord only in live mode', async () => {
	const fx = setupFixtureRepos({ includeRhinoMd: false })
	try {
		commitFile(
			fx.upstreamSeed,
			'src/new.ts',
			'export const n = 1\n',
			'feat: upstream commit',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const beforeRefs = git(fx.originBare, 'show-ref')
		const ghDry = makeFakeGitHub()
		const discordDry = makeFakeDiscord()
		const dryRes = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: true,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			runUrl: 'https://github.com/NyneEleven-Labs/rhino/actions/runs/77',
			githubFetch: ghDry.githubFetch,
			discordFetch: discordDry.discordFetch,
		})
		assert.equal(dryRes.outcome, 'sync_sha_missing')
		assert.equal(dryRes.notifiedFailure, false)
		assert.equal(discordDry.posts.length, 0)

		const ghLive = makeFakeGitHub()
		const discordLive = makeFakeDiscord()
		const liveRes = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			runUrl: 'https://github.com/NyneEleven-Labs/rhino/actions/runs/77',
			githubFetch: ghLive.githubFetch,
			discordFetch: discordLive.discordFetch,
		})
		assert.equal(liveRes.outcome, 'sync_sha_missing')
		assert.equal(liveRes.pushed, false)
		assert.equal(liveRes.notifiedFailure, true)
		assert.equal(git(fx.originBare, 'show-ref'), beforeRefs)
		assert.equal(ghLive.writeRequests().length, 0)
		assert.equal(discordLive.posts.length, 1)
		assert.match(discordLive.posts[0].body.content, /actions\/runs\/77/)
	} finally {
		fx.cleanup()
	}
})

test('non-conflict git merge failure throws with git stderr, restores clean state, and opens no conflict issue', async () => {
	const fx = setupFixtureRepos()
	try {
		commitFile(
			fx.upstreamSeed,
			'src/clean.ts',
			'export const x = 1\n',
			'feat: clean upstream change',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const beforeRefs = git(fx.originBare, 'show-ref')
		const beforeHead = git(fx.rhinoWork, 'rev-parse', 'HEAD')
		const gh = makeFakeGitHub()
		const discord = makeFakeDiscord()

		const gitTry = (args) => {
			if (args.includes('merge') && args.includes('--no-ff')) {
				return {
					ok: false,
					status: 128,
					stdout: '',
					stderr: 'fatal: refusing to merge unrelated histories',
				}
			}
			try {
				const stdout = execFileSync(
					'git',
					['-c', 'core.fsmonitor=false', ...args],
					{ cwd: fx.rhinoWork, encoding: 'utf8' },
				)
				return { ok: true, status: 0, stdout, stderr: '' }
			} catch (err) {
				return {
					ok: false,
					status: typeof err?.status === 'number' ? err.status : 1,
					stdout: String(err?.stdout ?? ''),
					stderr: String(err?.stderr ?? err?.message ?? ''),
				}
			}
		}

		await assert.rejects(
			() =>
				runUpstreamSyncWorkflow({
					cwd: fx.rhinoWork,
					upstreamUrl: fx.upstreamBare,
					dryRun: false,
					token: 'tok',
					discordWebhookUrl: 'https://discord.test/hook',
					githubFetch: gh.githubFetch,
					discordFetch: discord.discordFetch,
					gitTry,
				}),
			/git merge failed without conflict paths \(exit 128\): fatal: refusing to merge unrelated histories/,
		)
		assert.equal(git(fx.originBare, 'show-ref'), beforeRefs)
		assert.equal(git(fx.rhinoWork, 'rev-parse', 'HEAD'), beforeHead)
		assert.equal(git(fx.rhinoWork, 'status', '--porcelain'), '')
		assert.equal(gh.writeRequests().length, 0)
		assert.equal(discord.posts.length, 0)
	} finally {
		fx.cleanup()
	}
})

test('conflict (live) includes big-plan label when repository defines big-plan', async () => {
	const fx = setupFixtureRepos({ divergenceFileContent: 'rhino-side\n' })
	try {
		commitFile(
			fx.upstreamSeed,
			'.github/workflows/automerge.yml',
			'upstream-side\n',
			'conflict upstream',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const gh = makeFakeGitHub({ bigPlanExists: true })
		const discord = makeFakeDiscord()
		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
		})

		assert.equal(res.outcome, 'conflicts_issue_opened')
		assert.deepEqual(res.labels, ['t3', 'spec-ready', 'hold', 'big-plan'])
		assert.deepEqual(
			gh.issues[0].labels.map((l) => l.name),
			['t3', 'spec-ready', 'hold', 'big-plan'],
		)
	} finally {
		fx.cleanup()
	}
})

test('isOpenSyncIssue ignores pull request objects returned by GitHub /issues endpoint', async () => {
	assert.equal(
		isOpenSyncIssue({
			number: 77,
			state: 'open',
			pull_request: { url: 'https://api.github.com/repos/o/r/pulls/77' },
			body: `<!-- upstream-sync: sha=${SHA_SYNC} -->`,
		}),
		false,
	)

	const fx = setupFixtureRepos()
	try {
		const upHead = commitFile(
			fx.upstreamSeed,
			'src/from-upstream.ts',
			'export const v = 2\n',
			'feat: upstream change',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const gh = makeFakeGitHub({
			openIssues: [
				{
					number: 77,
					state: 'open',
					pull_request: { url: 'https://api.github.com/repos/o/r/pulls/77' },
					title: 'Unrelated PR carrying marker',
					body: `<!-- upstream-sync: sha=${upHead} -->`,
				},
			],
		})
		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: true,
			token: 'tok',
			githubFetch: gh.githubFetch,
		})
		assert.equal(res.outcome, 'dry_run_clean')
	} finally {
		fx.cleanup()
	}
})

test('dry-run preserves local git identity config and live merge commits without mutating .git/config', async () => {
	const fx = setupFixtureRepos()
	try {
		const upHead = commitFile(
			fx.upstreamSeed,
			'src/identity-check.ts',
			'export const id = 1\n',
			'feat: identity check',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		git(fx.rhinoWork, 'config', 'user.name', 'local-dev')
		git(
			fx.rhinoWork,
			'config',
			'user.email',
			'local-dev@users.noreply.github.com',
		)

		const ghDry = makeFakeGitHub()
		const dryRes = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: true,
			token: 'tok',
			githubFetch: ghDry.githubFetch,
		})
		assert.equal(dryRes.outcome, 'dry_run_clean')
		assert.equal(
			git(fx.rhinoWork, 'config', '--local', 'user.name'),
			'local-dev',
		)
		assert.equal(
			git(fx.rhinoWork, 'config', '--local', 'user.email'),
			'local-dev@users.noreply.github.com',
		)

		const ghLive = makeFakeGitHub({ mergeableSequence: [true] })
		const discord = makeFakeDiscord()
		const liveRes = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: ghLive.githubFetch,
			discordFetch: discord.discordFetch,
		})
		assert.equal(liveRes.outcome, 'pr_opened')
		assert.equal(
			git(fx.rhinoWork, 'config', '--local', 'user.name'),
			'local-dev',
		)
		assert.equal(
			git(fx.rhinoWork, 'config', '--local', 'user.email'),
			'local-dev@users.noreply.github.com',
		)
		const branchName = `sync/upstream-kody-${upHead.slice(0, 9)}`
		const authors = git(
			fx.originBare,
			'log',
			'--format=%an <%ae>',
			'-n',
			'2',
			`refs/heads/${branchName}`,
		).split('\n')
		assert.deepEqual(authors, [
			'cameron-nye <cameron-nye@users.noreply.github.com>',
			'cameron-nye <cameron-nye@users.noreply.github.com>',
		])
	} finally {
		fx.cleanup()
	}
})

test('branch reuse previews in dry-run and aborts when remote branch is stale behind origin/main', async () => {
	const fx = setupFixtureRepos()
	try {
		const upHead = commitFile(
			fx.upstreamSeed,
			'src/reused-check.ts',
			'export const r = 1\n',
			'feat: reused check',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')
		const branchName = `sync/upstream-kody-${upHead.slice(0, 9)}`

		git(fx.rhinoWork, 'checkout', '-b', branchName)
		commitFile(
			fx.rhinoWork,
			'src/preexisting.txt',
			'ready\n',
			'preexisting sync branch commit',
		)
		git(fx.rhinoWork, 'push', 'origin', branchName)
		git(fx.rhinoWork, 'checkout', 'main')
		git(fx.rhinoWork, 'branch', '-D', branchName)

		// Dry-run while branch is still based on origin/main -> dry_run_reuse_branch
		const ghDryReuse = makeFakeGitHub()
		const discordDryReuse = makeFakeDiscord()
		const dryReuseRes = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: true,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: ghDryReuse.githubFetch,
			discordFetch: discordDryReuse.discordFetch,
		})
		assert.equal(dryReuseRes.outcome, 'dry_run_reuse_branch')
		assert.equal(ghDryReuse.writeRequests().length, 0)
		assert.equal(discordDryReuse.posts.length, 0)

		// Advance origin/main so the leftover remote branch is now stale.
		commitFile(
			fx.rhinoWork,
			'src/main-moved.ts',
			'export const moved = true\n',
			'feat: main advanced after closed PR',
		)
		git(fx.rhinoWork, 'push', 'origin', 'main')

		const beforeRefs = git(fx.originBare, 'show-ref')
		const ghStaleDry = makeFakeGitHub()
		const discordStaleDry = makeFakeDiscord()
		const staleDryRes = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: true,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: ghStaleDry.githubFetch,
			discordFetch: discordStaleDry.discordFetch,
		})
		assert.equal(staleDryRes.outcome, 'stale_remote_branch')
		assert.equal(staleDryRes.notifiedFailure, false)
		assert.equal(discordStaleDry.posts.length, 0)

		const ghStaleLive = makeFakeGitHub()
		const discordStaleLive = makeFakeDiscord()
		const staleLiveRes = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			runUrl: 'https://github.com/NyneEleven-Labs/rhino/actions/runs/88',
			githubFetch: ghStaleLive.githubFetch,
			discordFetch: discordStaleLive.discordFetch,
		})
		assert.equal(staleLiveRes.outcome, 'stale_remote_branch')
		assert.equal(staleLiveRes.pushed, false)
		assert.equal(staleLiveRes.notifiedFailure, true)
		assert.equal(git(fx.originBare, 'show-ref'), beforeRefs)
		assert.equal(ghStaleLive.pulls.length, 0)
		assert.equal(ghStaleLive.writeRequests().length, 0)
		assert.equal(discordStaleLive.posts.length, 1)
		assert.match(discordStaleLive.posts[0].body.content, /stale remote branch/i)
		assert.match(discordStaleLive.posts[0].body.content, /actions\/runs\/88/)
	} finally {
		fx.cleanup()
	}
})

test('pollMergeability returns null on timeout without posting a conflict comment', async () => {
	const fx = setupFixtureRepos()
	try {
		commitFile(
			fx.upstreamSeed,
			'src/timeout.ts',
			'export const t = 1\n',
			'feat: timeout check',
		)
		git(fx.upstreamSeed, 'push', 'origin', 'main')

		const gh = makeFakeGitHub({ mergeableSequence: [null] })
		const discord = makeFakeDiscord()
		const res = await runUpstreamSyncWorkflow({
			cwd: fx.rhinoWork,
			upstreamUrl: fx.upstreamBare,
			dryRun: false,
			token: 'tok',
			discordWebhookUrl: 'https://discord.test/hook',
			githubFetch: gh.githubFetch,
			discordFetch: discord.discordFetch,
			mergeablePollTimeoutMs: 0,
			mergeablePollIntervalMs: 1,
			sleep: async () => {},
		})

		assert.equal(res.outcome, 'pr_opened')
		assert.equal(res.mergeable, null)
		assert.equal(gh.prComments.length, 0)
		assert.equal(discord.posts.length, 1)
		assert.doesNotMatch(discord.posts[0].body.content, /mergeable: false/)
	} finally {
		fx.cleanup()
	}
})

test('cliMain handles --notify-failure, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and failure exit codes', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rhino-sync-cli-'))
	try {
		// 1. --notify-failure respects DRY_RUN default (true) and posts when DRY_RUN=false
		const discordDry = makeFakeDiscord()
		const codeNotifyDry = await cliMain(['--notify-failure'], {
			env: {
				DISCORD_WEBHOOK_PR_READY: 'https://discord.test/hook',
				GITHUB_REPOSITORY: 'NyneEleven-Labs/rhino',
				GITHUB_RUN_ID: '900',
			},
			discordFetch: discordDry.discordFetch,
		})
		assert.equal(codeNotifyDry, 0)
		assert.equal(discordDry.posts.length, 0)

		const discordLive = makeFakeDiscord()
		const codeNotifyLive = await cliMain(['--notify-failure'], {
			env: {
				DRY_RUN: 'false',
				DISCORD_WEBHOOK_PR_READY: 'https://discord.test/hook',
				GITHUB_REPOSITORY: 'NyneEleven-Labs/rhino',
				GITHUB_SERVER_URL: 'https://github.com',
				GITHUB_RUN_ID: '901',
			},
			discordFetch: discordLive.discordFetch,
		})
		assert.equal(codeNotifyLive, 0)
		assert.equal(discordLive.posts.length, 1)
		assert.match(discordLive.posts[0].body.content, /workflow failed/i)
		assert.match(discordLive.posts[0].body.content, /actions\/runs\/901/)

		// 2. GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and exit code 1 on failure outcomes
		for (const outcome of [
			'squash_detected',
			'sync_sha_missing',
			'stale_remote_branch',
		]) {
			const outFile = path.join(tmpDir, `${outcome}.out`)
			const summaryFile = path.join(tmpDir, `${outcome}.summary`)
			const logged = []
			const exitCode = await cliMain([], {
				env: {
					DRY_RUN: 'false',
					GITHUB_OUTPUT: outFile,
					GITHUB_STEP_SUMMARY: summaryFile,
				},
				log: (line) => logged.push(line),
				runWorkflow: async () => ({
					outcome,
					reason: `failed: ${outcome}`,
					dryRun: false,
					notifiedFailure: true,
				}),
			})
			assert.equal(exitCode, 1)
			assert.equal(fs.readFileSync(outFile, 'utf8'), 'notified_failure=true\n')
			const summary = fs.readFileSync(summaryFile, 'utf8')
			assert.ok(summary.includes(`- Outcome: \`${outcome}\``))
			assert.equal(logged.length, 1)
		}

		// 3. Exit code 0 on clean outcomes without writing notified_failure
		const okOutFile = path.join(tmpDir, 'ok.out')
		const okSummaryFile = path.join(tmpDir, 'ok.summary')
		const okExitCode = await cliMain([], {
			env: {
				DRY_RUN: 'true',
				GITHUB_OUTPUT: okOutFile,
				GITHUB_STEP_SUMMARY: okSummaryFile,
			},
			log: () => {},
			runWorkflow: async () => ({
				outcome: 'noop',
				reason: 'up_to_date',
				dryRun: true,
				notifiedFailure: false,
			}),
		})
		assert.equal(okExitCode, 0)
		assert.equal(fs.existsSync(okOutFile), false)
		assert.ok(
			fs.readFileSync(okSummaryFile, 'utf8').includes('- Outcome: `noop`'),
		)
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true })
	}
})
