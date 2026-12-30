#!/usr/bin/env node
/**
 * Deterministic upstream sync engine for NyneEleven-Labs/rhino.
 *
 * Fetches kody-hq/kody main, verifies the recorded sync point in
 * docs/contributing/rhino.md is an ancestor of origin/main (squash detector),
 * checks open sync PR/issue dedupe, performs `git merge --no-ff`, and either:
 *   - opens a non-draft PR to main with risk signals & merge-commit warning, or
 *   - aborts cleanly on conflicts, pushes nothing, and opens a held T3 issue.
 *
 * Uses zero third-party npm dependencies and supports dependency injection for
 * local bare-repo fixture testing.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_REPO = 'NyneEleven-Labs/rhino'
export const DEFAULT_UPSTREAM_URL = 'https://github.com/kody-hq/kody.git'
export const DEFAULT_UPSTREAM_REPO = 'kody-hq/kody'
export const RHINO_MD_PATH = 'docs/contributing/rhino.md'
export const SYNC_BRANCH_PREFIX = 'sync/upstream-kody-'
export const LEGACY_SYNC_BRANCH_PREFIX = 'cursor/sync-upstream-kody-'
export const CONFLICT_LIST_CAP = 200
export const DEFAULT_MERGEABLE_POLL_TIMEOUT_MS = 90_000
export const DEFAULT_MERGEABLE_POLL_INTERVAL_MS = 3_000
export const MARKER_RE = /<!--\s*upstream-sync:\s*sha=([0-9a-f]{40})\s*-->/i

const SYNC_TITLE_RE = /sync.?upstream.?kody|^merge\(kody-hq\/kody\):/i
const GIT_IDENTITY_ARGS = [
	'-c',
	'user.name=cameron-nye',
	'-c',
	'user.email=cameron-nye@users.noreply.github.com',
]

/** Extract the 40-hex upstream sync SHA from `docs/contributing/rhino.md`. */
export function extractSyncPoint(markdown) {
	const text = String(markdown || '').replace(/\r\n/g, '\n')
	const headingMatch = text.match(/^##\s+Upstream sync point\s*$/im)
	if (!headingMatch || headingMatch.index === undefined) return null

	const afterHeading = text.slice(headingMatch.index + headingMatch[0].length)
	const nextSection = afterHeading.match(/\n##\s+/)
	const scoped =
		nextSection && nextSection.index !== undefined
			? afterHeading.slice(0, nextSection.index)
			: afterHeading

	const patterns = [
		/Last synced[^\n]*?`([0-9a-f]{40})`/i,
		/kody-hq\/kody[^\n]*?`([0-9a-f]{40})`/i,
		/`([0-9a-f]{40})`/,
		/\b([0-9a-f]{40})\b/,
	]
	for (const re of patterns) {
		const m = scoped.match(re)
		if (m?.[1]) return m[1]
	}
	return null
}

/** Parse first-column paths from `## Divergence list` table in `docs/contributing/rhino.md`. */
export function parseDivergencePaths(markdown) {
	const text = String(markdown || '').replace(/\r\n/g, '\n')
	const heading = text.match(/^##\s+Divergence list\s*$/im)
	if (!heading || heading.index === undefined) return new Set()

	const afterHeading = text.slice(heading.index + heading[0].length)
	const nextSection = afterHeading.match(/\n##\s+/)
	const sectionBody =
		nextSection && nextSection.index !== undefined
			? afterHeading.slice(0, nextSection.index)
			: afterHeading

	const paths = new Set()
	for (const line of sectionBody.split('\n')) {
		const trimmed = line.trim()
		if (!trimmed.startsWith('|')) continue
		const cells = trimmed.split('|')
		if (cells.length < 3) continue
		const rawCell = cells[1].trim()
		if (!rawCell || /^file$/i.test(rawCell) || /^-+$/.test(rawCell)) continue
		const cleaned = rawCell.replace(/^`+|`+$/g, '').trim()
		if (cleaned) paths.add(cleaned)
	}
	return paths
}

function sanitizeCommitSubject(subject) {
	return String(subject || '')
		.replace(/\r?\n/g, ' ')
		.replace(/"/g, "'")
		.trim()
}

/**
 * Rewrite only the first sync-point paragraph under `## Upstream sync point`,
 * preserving follow-up notes and the divergence table verbatim.
 */
export function rewriteSyncPointParagraph(
	markdown,
	{ newSha, newDate, newSubject, oldSha, oldDate = '', oldSubject = '' },
) {
	const text = String(markdown || '').replace(/\r\n/g, '\n')
	const headingMatch = text.match(/^##\s+Upstream sync point\s*$/im)
	if (!headingMatch || headingMatch.index === undefined) {
		throw new Error(
			'Could not find "## Upstream sync point" heading in docs/contributing/rhino.md',
		)
	}

	const headingEnd = headingMatch.index + headingMatch[0].length
	const rest = text.slice(headingEnd)
	const lines = rest.split('\n')

	let paraStartIdx = 0
	while (paraStartIdx < lines.length && lines[paraStartIdx].trim() === '') {
		paraStartIdx += 1
	}
	if (paraStartIdx >= lines.length || /^##\s+/.test(lines[paraStartIdx])) {
		throw new Error(
			'Could not find sync point paragraph under "## Upstream sync point"',
		)
	}

	let paraEndIdx = paraStartIdx
	while (
		paraEndIdx < lines.length &&
		lines[paraEndIdx].trim() !== '' &&
		!/^##\s+/.test(lines[paraEndIdx])
	) {
		paraEndIdx += 1
	}

	const oldMetaParts = []
	if (oldDate) oldMetaParts.push(oldDate)
	if (oldSubject) oldMetaParts.push(`"${sanitizeCommitSubject(oldSubject)}"`)
	const oldMeta = oldMetaParts.length > 0 ? ` (${oldMetaParts.join(', ')})` : ''
	const newMeta = newSubject
		? `${newDate}, "${sanitizeCommitSubject(newSubject)}"`
		: newDate

	const replacementLines = [
		`Last synced to \`${DEFAULT_UPSTREAM_REPO}\` \`${newSha}\``,
		`(${newMeta}). The previous merge base was`,
		`\`${oldSha}\`${oldMeta}.`,
	]

	const updatedLines = [
		...lines.slice(0, paraStartIdx),
		...replacementLines,
		...lines.slice(paraEndIdx),
	]
	return text.slice(0, headingEnd) + updatedLines.join('\n')
}

/** Compute deterministic risk signals for PR and conflict-issue bodies. */
export function computeRiskSignals(changedFiles, divergencePaths) {
	const uniqueSorted = [
		...new Set(changedFiles.map((f) => String(f).replace(/\\/g, '/'))),
	].sort()
	const divergenceMatches = []
	const infraWorkflowEnvPaths = []
	let packageLockChanged = false

	for (const filePath of uniqueSorted) {
		if (divergencePaths.has(filePath)) {
			divergenceMatches.push(filePath)
		}
		const base = path.posix.basename(filePath)
		if (
			/^wrangler.*\.jsonc?$/i.test(base) ||
			/^\.env(\.|$)/i.test(base) ||
			filePath.startsWith('.github/workflows/')
		) {
			infraWorkflowEnvPaths.push(filePath)
		}
		if (filePath === 'package-lock.json' || base === 'package-lock.json') {
			packageLockChanged = true
		}
	}

	return {
		divergenceMatches,
		infraWorkflowEnvPaths,
		packageLockChanged,
	}
}

export function isOpenSyncPr(pr) {
	if (!pr || typeof pr !== 'object') return false
	const headRef = String(pr?.head?.ref || '')
	const title = String(pr?.title || '')
	return (
		headRef.startsWith(SYNC_BRANCH_PREFIX) ||
		headRef.startsWith(LEGACY_SYNC_BRANCH_PREFIX) ||
		SYNC_TITLE_RE.test(headRef) ||
		SYNC_TITLE_RE.test(title)
	)
}

export function isOpenSyncIssue(issue) {
	if (!issue || typeof issue !== 'object') return false
	if (issue.pull_request) return false
	return MARKER_RE.test(String(issue.body || ''))
}

function formatPathBullets(items, cap = 50) {
	if (items.length === 0) return ['_None_']
	const shown = items.slice(0, cap).map((p) => `- \`${p}\``)
	if (items.length > cap) {
		shown.push(`- _... and ${items.length - cap} more_`)
	}
	return shown
}

export function buildSyncPrBody({
	oldBase,
	upstreamHead,
	commitCount,
	changedFileCount,
	riskSignals,
	reusedBranch = false,
}) {
	const upstreamHead9 = upstreamHead.slice(0, 9)
	const oldBase9 = oldBase.slice(0, 9)
	const compareUrl = `https://github.com/${DEFAULT_UPSTREAM_REPO}/compare/${oldBase}...${upstreamHead}`

	return [
		`<!-- upstream-sync: sha=${upstreamHead} -->`,
		`Deterministic upstream sync from \`${DEFAULT_UPSTREAM_REPO}\` \`main\`.`,
		'',
		'> **Important:** **Merge with a merge commit, never squash.** Squashing breaks the next upstream `merge-base` check.',
		'',
		'## Summary',
		`- Upstream range: [\`${oldBase9}...${upstreamHead9}\`](${compareUrl})`,
		`- Upstream commits: **${commitCount}**`,
		`- Upstream files changed: **${changedFileCount}**`,
		...(reusedBranch
			? ['- Reused existing remote sync branch from an earlier run.']
			: []),
		'',
		'## Risk signals (computed)',
		`- Divergence-list files touched upstream: **${riskSignals.divergenceMatches.length}**`,
		...formatPathBullets(riskSignals.divergenceMatches, 40),
		`- Wrangler / \`.env*\` / \`.github/workflows/*\` paths touched: **${riskSignals.infraWorkflowEnvPaths.length}**`,
		...formatPathBullets(riskSignals.infraWorkflowEnvPaths, 40),
		`- \`package-lock.json\` changed: **${riskSignals.packageLockChanged ? 'yes' : 'no'}**`,
		'',
		'## Merge checklist',
		'- [ ] Confirm `✅ Validate` is green.',
		'- [ ] Verify divergence rows in `docs/contributing/rhino.md` remain intact.',
		'- [ ] Merge using **Create a merge commit** (never squash or rebase).',
	].join('\n')
}

export function buildConflictIssueBody({
	oldBase,
	upstreamHead,
	commitCount,
	conflicts,
	riskSignals,
}) {
	const upstreamHead9 = upstreamHead.slice(0, 9)
	const oldBase9 = oldBase.slice(0, 9)
	const compareUrl = `https://github.com/${DEFAULT_UPSTREAM_REPO}/compare/${oldBase}...${upstreamHead}`
	const shownConflicts = conflicts.slice(0, CONFLICT_LIST_CAP)
	const remaining = conflicts.length - shownConflicts.length

	const conflictLines = shownConflicts.map((p) => `- \`${p}\``)
	if (remaining > 0) {
		conflictLines.push(
			`- _... and ${remaining} more conflicted files (total: ${conflicts.length})_`,
		)
	}

	return [
		`<!-- upstream-sync: sha=${upstreamHead} -->`,
		'## Problem / Goal',
		`Deterministic merge of \`${DEFAULT_UPSTREAM_REPO}\` \`main\` (\`${upstreamHead}\`) into \`${DEFAULT_REPO}\` \`main\` hit **${conflicts.length}** merge conflict(s) and aborted cleanly without pushing.`,
		'',
		`- Upstream range: [\`${oldBase9}...${upstreamHead9}\`](${compareUrl})`,
		`- Current merge base / sync point: \`${oldBase}\``,
		`- Upstream HEAD: \`${upstreamHead}\``,
		`- Upstream commits behind: **${commitCount}**`,
		'',
		`## Conflicted files (${conflicts.length} total${remaining > 0 ? `, showing first ${CONFLICT_LIST_CAP}` : ''})`,
		...conflictLines,
		'',
		'## Risk signals (computed)',
		`- Divergence-list files touched upstream: **${riskSignals.divergenceMatches.length}**`,
		...formatPathBullets(riskSignals.divergenceMatches, 40),
		`- Wrangler / \`.env*\` / \`.github/workflows/*\` paths touched: **${riskSignals.infraWorkflowEnvPaths.length}**`,
		...formatPathBullets(riskSignals.infraWorkflowEnvPaths, 40),
		`- \`package-lock.json\` changed: **${riskSignals.packageLockChanged ? 'yes' : 'no'}**`,
		'',
		'## Requirements',
		'- Fetch `https://github.com/kody-hq/kody.git` `main` and perform a normal merge (`git merge --no-ff upstream/main`). **No rebase, no force-push.**',
		'- Keep every fork customization listed in `docs/contributing/rhino.md` (`## Divergence list`) intact (branding, hostnames, automerge workflows, clock-relative tests).',
		`- Update the \`## Upstream sync point\` paragraph in \`docs/contributing/rhino.md\` to \`${upstreamHead}\` (with previous merge base \`${oldBase}\`).`,
		'- Run `npm run validate` (set `NODE_OPTIONS=--max-old-space-size=8192` if needed).',
		'- Open a PR targeting `main` on branch `t3/issue-<n>` with `Closes #<issue>` in the body and label `needs-cameron`.',
		'- **Merge with a merge commit, never squash** (a squash breaks future upstream merge-bases).',
		'',
		'## Resolution steps',
		'1. `git remote add upstream https://github.com/kody-hq/kody.git 2>/dev/null || git remote set-url upstream https://github.com/kody-hq/kody.git`',
		`2. \`git fetch upstream main && git merge --no-ff ${upstreamHead}\``,
		'3. Resolve all conflicted files while honoring `docs/contributing/rhino.md`.',
		'4. Update `docs/contributing/rhino.md` sync point paragraph and run `npm run validate`.',
		'5. Commit, push `t3/issue-<n>`, open PR with `Closes #<issue>`, and keep `needs-cameron` so Cameron merges with a merge commit.',
	].join('\n')
}

function defaultGitExec(cwd, args) {
	return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
		cwd,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
	})
}

function defaultGitTry(cwd, args) {
	try {
		const stdout = defaultGitExec(cwd, args)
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

function defaultSleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeGitHubClient({
	repo,
	token,
	apiUrl = 'https://api.github.com',
	fetchFn = fetch,
}) {
	const base = apiUrl.replace(/\/+$/, '')

	async function request(method, apiPath, body) {
		const url = `${base}${apiPath}`
		const headers = {
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
			'User-Agent': 'rhino-upstream-sync',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
		}
		const res = await fetchFn(url, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		})
		const text = await res.text()
		let json = null
		if (text) {
			try {
				json = JSON.parse(text)
			} catch {
				json = text
			}
		}
		return { status: res.status, ok: res.ok, data: json, rawText: text }
	}

	async function requireOk(method, apiPath, body) {
		const res = await request(method, apiPath, body)
		if (!res.ok) {
			throw new Error(
				`GitHub ${method} ${apiPath} -> ${res.status}: ${res.rawText.slice(0, 300)}`,
			)
		}
		return res.data
	}

	async function paginate(apiPath) {
		const items = []
		for (let page = 1; page <= 20; page += 1) {
			const sep = apiPath.includes('?') ? '&' : '?'
			const batch = await requireOk(
				'GET',
				`${apiPath}${sep}per_page=100&page=${page}`,
			)
			if (!Array.isArray(batch)) break
			items.push(...batch)
			if (batch.length < 100) break
		}
		return items
	}

	async function labelExists(label) {
		const res = await request(
			'GET',
			`/repos/${repo}/labels/${encodeURIComponent(label)}`,
		)
		if (res.status === 200) return true
		if (res.status === 404) return false
		throw new Error(
			`GitHub GET label ${label} -> ${res.status}: ${res.rawText.slice(0, 200)}`,
		)
	}

	return { request, requireOk, paginate, labelExists }
}

export async function postDiscordNotice(webhookUrl, content, fetchFn = fetch) {
	const url = String(webhookUrl || '').trim()
	let parsed
	try {
		parsed = new URL(url)
	} catch {
		return { posted: false, reason: 'missing_or_invalid_webhook' }
	}
	if (parsed.protocol !== 'https:') {
		return { posted: false, reason: 'missing_or_invalid_webhook' }
	}
	try {
		const res = await fetchFn(parsed.href, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				content: String(content).slice(0, 1950),
				allowed_mentions: { parse: [] },
				flags: 4,
			}),
		})
		if (res.status >= 200 && res.status < 300) {
			return { posted: true, status: res.status }
		}
		console.warn(`Discord webhook returned HTTP ${res.status}`)
		return { posted: false, status: res.status, reason: 'http_error' }
	} catch (err) {
		console.warn(
			`Discord webhook error: ${err instanceof Error ? err.message : String(err)}`,
		)
		return { posted: false, reason: 'network_error' }
	}
}

function buildRunUrl({
	serverUrl = 'https://github.com',
	repo = DEFAULT_REPO,
	runId = '',
}) {
	if (!runId) return ''
	return `${String(serverUrl).replace(/\/+$/, '')}/${repo}/actions/runs/${runId}`
}

function restoreCleanMain(gitTry, initialBranch, baseSha, tempBranch) {
	if (
		initialBranch &&
		initialBranch !== 'HEAD' &&
		initialBranch !== tempBranch
	) {
		gitTry(['checkout', '-f', initialBranch])
	} else {
		gitTry(['checkout', '--detach', baseSha])
	}
	gitTry(['reset', '--hard', baseSha])
	if (tempBranch) {
		gitTry(['branch', '-D', tempBranch])
	}
}

function isCommitAncestor(gitTry, ancestor, descendant) {
	const exists = gitTry(['cat-file', '-e', `${ancestor}^{commit}`])
	if (!exists.ok) return false
	const res = gitTry(['merge-base', '--is-ancestor', ancestor, descendant])
	return res.ok
}

function readCommitMeta(gitTry, sha) {
	const res = gitTry(['show', '-s', '--format=%cs%n%s', sha])
	if (!res.ok) return { date: '', subject: '' }
	const [date = '', ...rest] = res.stdout.trimEnd().split(/\r?\n/)
	return { date: date.trim(), subject: rest.join(' ').trim() }
}

function computeUpstreamDiffStats(gitTry, rangeStart, rangeEnd) {
	const countRes = gitTry(['rev-list', '--count', `${rangeStart}..${rangeEnd}`])
	const commitCount = countRes.ok
		? Number.parseInt(countRes.stdout.trim(), 10) || 0
		: 0
	const filesRes = gitTry(['diff', '--name-only', `${rangeStart}..${rangeEnd}`])
	const changedFiles = filesRes.ok
		? filesRes.stdout
				.split(/\r?\n/)
				.map((s) => s.trim())
				.filter(Boolean)
		: []
	return { commitCount, changedFiles }
}

/**
 * Execute the deterministic upstream-sync workflow in `cwd`.
 */
export async function runUpstreamSyncWorkflow(opts = {}) {
	const cwd = opts.cwd || process.cwd()
	const repo = opts.repo || DEFAULT_REPO
	const token = opts.token || ''
	const upstreamUrl = opts.upstreamUrl || DEFAULT_UPSTREAM_URL
	const dryRun = opts.dryRun !== false
	const requestId = String(opts.requestId || '').trim()
	const discordWebhookUrl = opts.discordWebhookUrl || ''
	const runUrl =
		opts.runUrl ||
		buildRunUrl({
			serverUrl: opts.serverUrl,
			repo,
			runId: opts.runId,
		})
	const pollTimeoutMs =
		opts.mergeablePollTimeoutMs ?? DEFAULT_MERGEABLE_POLL_TIMEOUT_MS
	const pollIntervalMs =
		opts.mergeablePollIntervalMs ?? DEFAULT_MERGEABLE_POLL_INTERVAL_MS
	const sleep = opts.sleep || defaultSleep
	const githubFetch = opts.githubFetch || fetch
	const discordFetch = opts.discordFetch || fetch
	const gitExec = opts.gitExec || ((args) => defaultGitExec(cwd, args))
	const gitTry = opts.gitTry || ((args) => defaultGitTry(cwd, args))

	const gh = makeGitHubClient({
		repo,
		token,
		apiUrl: opts.githubApiUrl,
		fetchFn: githubFetch,
	})

	// Step 1: Ensure upstream remote and fetch upstream main.
	const hasUpstream = gitTry(['remote', 'get-url', 'upstream'])
	if (hasUpstream.ok) {
		if (hasUpstream.stdout.trim() !== upstreamUrl) {
			gitExec(['remote', 'set-url', 'upstream', upstreamUrl])
		}
	} else {
		gitExec(['remote', 'add', 'upstream', upstreamUrl])
	}
	gitExec(['fetch', 'upstream', 'main'])

	const upSha = gitExec(['rev-parse', 'upstream/main']).trim()
	const up9 = upSha.slice(0, 9)
	const baseSha = gitExec(['rev-parse', 'origin/main']).trim()
	const branchName = `${SYNC_BRANCH_PREFIX}${up9}`
	const initialBranchRes = gitTry(['rev-parse', '--abbrev-ref', 'HEAD'])
	const initialBranch = initialBranchRes.ok
		? initialBranchRes.stdout.trim()
		: ''

	// Step 2: Up-to-date check.
	if (isCommitAncestor(gitTry, upSha, baseSha)) {
		return {
			outcome: 'noop',
			reason: 'up_to_date',
			dryRun,
			requestId,
			upstreamHead: upSha,
			baseHead: baseSha,
			pushed: false,
			notifiedFailure: false,
		}
	}

	// Step 3: Squash detector / sanity guard on docs/contributing/rhino.md.
	const rhinoMdRes = gitTry(['show', `origin/main:${RHINO_MD_PATH}`])
	const rhinoMdText = rhinoMdRes.ok ? rhinoMdRes.stdout : ''
	const syncSha = extractSyncPoint(rhinoMdText)
	if (!syncSha) {
		const msg = `Could not parse 40-hex sync point SHA from ${RHINO_MD_PATH} on origin/main.`
		let notifiedFailure = false
		if (!dryRun) {
			const notice = [
				`⚠️ **Upstream sync aborted** (${repo}): ${msg}`,
				...(runUrl ? [`Run: ${runUrl}`] : []),
			].join('\n')
			notifiedFailure = (
				await postDiscordNotice(discordWebhookUrl, notice, discordFetch)
			).posted
		}
		return {
			outcome: 'sync_sha_missing',
			reason: msg,
			dryRun,
			requestId,
			upstreamHead: upSha,
			baseHead: baseSha,
			pushed: false,
			notifiedFailure,
		}
	}

	if (!isCommitAncestor(gitTry, syncSha, baseSha)) {
		const msg = `Squash detected or stale sync point: ${syncSha} from ${RHINO_MD_PATH} is not an ancestor of origin/main (${baseSha}). Aborting without merging.`
		let notifiedFailure = false
		if (!dryRun) {
			const notice = [
				`⚠️ **Upstream sync aborted (squash detected)** (${repo})`,
				msg,
				...(runUrl ? [`Run: ${runUrl}`] : []),
			].join('\n')
			notifiedFailure = (
				await postDiscordNotice(discordWebhookUrl, notice, discordFetch)
			).posted
		}
		return {
			outcome: 'squash_detected',
			reason: msg,
			dryRun,
			requestId,
			syncPoint: syncSha,
			upstreamHead: upSha,
			baseHead: baseSha,
			pushed: false,
			notifiedFailure,
		}
	}

	// Step 4: Dedupe against any open sync PR or open sync issue.
	const openPulls = await gh.paginate(`/repos/${repo}/pulls?state=open`)
	const matchingPulls = openPulls.filter(isOpenSyncPr)
	const openIssues = await gh.paginate(`/repos/${repo}/issues?state=open`)
	const matchingIssues = openIssues.filter(isOpenSyncIssue)

	if (matchingPulls.length > 0 || matchingIssues.length > 0) {
		return {
			outcome: 'noop',
			reason: 'dedupe_skip',
			dryRun,
			requestId,
			syncPoint: syncSha,
			upstreamHead: upSha,
			baseHead: baseSha,
			openSyncPrs: matchingPulls.map((p) => ({
				number: p.number,
				title: p.title,
				headRef: p.head?.ref,
				html_url: p.html_url,
			})),
			openSyncIssues: matchingIssues.map((i) => ({
				number: i.number,
				title: i.title,
				html_url: i.html_url,
			})),
			pushed: false,
			notifiedFailure: false,
		}
	}

	const divergencePaths = parseDivergencePaths(rhinoMdText)
	const rangeStart = isCommitAncestor(gitTry, syncSha, upSha)
		? syncSha
		: gitExec(['merge-base', baseSha, upSha]).trim()
	const { commitCount, changedFiles } = computeUpstreamDiffStats(
		gitTry,
		rangeStart,
		upSha,
	)
	const riskSignals = computeRiskSignals(changedFiles, divergencePaths)

	// Step 5: Check if target sync branch already exists on origin (rerun after partial failure).
	const lsRemote = gitTry(['ls-remote', '--heads', 'origin', branchName])
	const remoteBranchExists = Boolean(lsRemote.ok && lsRemote.stdout.trim())

	if (remoteBranchExists) {
		const fetchRemoteBranch = gitTry([
			'fetch',
			'--no-tags',
			'origin',
			`refs/heads/${branchName}`,
		])
		const remoteBranchShaRes = fetchRemoteBranch.ok
			? gitTry(['rev-parse', 'FETCH_HEAD'])
			: { ok: false, stdout: '' }
		const remoteBranchSha = remoteBranchShaRes.ok
			? remoteBranchShaRes.stdout.trim()
			: ''
		const remoteBranchBasedOnMain =
			Boolean(remoteBranchSha) &&
			isCommitAncestor(gitTry, baseSha, remoteBranchSha)

		if (!remoteBranchBasedOnMain) {
			const msg = `Remote branch ${branchName} (${remoteBranchSha ? remoteBranchSha.slice(0, 9) : 'unreadable'}) is not based on current origin/main (${baseSha.slice(0, 9)}). Delete the stale remote branch before re-running.`
			let notifiedFailure = false
			if (!dryRun) {
				const notice = [
					`⚠️ **Upstream sync aborted (stale remote branch)** (${repo})`,
					msg,
					...(runUrl ? [`Run: ${runUrl}`] : []),
				].join('\n')
				notifiedFailure = (
					await postDiscordNotice(discordWebhookUrl, notice, discordFetch)
				).posted
			}
			return {
				outcome: 'stale_remote_branch',
				reason: msg,
				dryRun,
				requestId,
				branchName,
				remoteBranchSha: remoteBranchSha || null,
				syncPoint: syncSha,
				upstreamHead: upSha,
				baseHead: baseSha,
				commitCount,
				changedFileCount: changedFiles.length,
				riskSignals,
				pushed: false,
				notifiedFailure,
			}
		}

		if (dryRun) {
			return {
				outcome: 'dry_run_reuse_branch',
				reason: `Dry-run: remote branch ${branchName} already exists without an open PR; would open PR without re-merging.`,
				dryRun: true,
				requestId,
				branchName,
				syncPoint: syncSha,
				upstreamHead: upSha,
				baseHead: baseSha,
				commitCount,
				changedFileCount: changedFiles.length,
				riskSignals,
				pushed: false,
				notifiedFailure: false,
			}
		}

		const prBody = buildSyncPrBody({
			oldBase: syncSha,
			upstreamHead: upSha,
			commitCount,
			changedFileCount: changedFiles.length,
			riskSignals,
			reusedBranch: true,
		})
		const pr = await gh.requireOk('POST', `/repos/${repo}/pulls`, {
			title: `merge(${DEFAULT_UPSTREAM_REPO}): sync upstream main at ${up9}`,
			head: branchName,
			base: 'main',
			body: prBody,
			draft: false,
		})
		await gh.requireOk('POST', `/repos/${repo}/issues/${pr.number}/labels`, {
			labels: ['needs-cameron', 'no-automerge'],
		})
		const mergeable = await pollMergeability({
			gh,
			repo,
			prNumber: pr.number,
			timeoutMs: pollTimeoutMs,
			intervalMs: pollIntervalMs,
			sleep,
		})
		const notice = buildPrDiscordMessage({
			repo,
			pr,
			commitCount,
			riskSignals,
			mergeable,
		})
		const discordRes = await postDiscordNotice(
			discordWebhookUrl,
			notice,
			discordFetch,
		)
		return {
			outcome: 'pr_opened',
			reusedBranch: true,
			dryRun: false,
			requestId,
			branchName,
			syncPoint: syncSha,
			upstreamHead: upSha,
			baseHead: baseSha,
			commitCount,
			changedFileCount: changedFiles.length,
			riskSignals,
			prNumber: pr.number,
			prUrl: pr.html_url,
			mergeable,
			pushed: false,
			discordPosted: discordRes.posted,
			notifiedFailure: false,
		}
	}

	// Step 5b & 6: Create branch from origin/main and perform `git merge --no-ff`.
	gitExec(['checkout', '-B', branchName, baseSha])
	const mergeRes = gitTry([
		...GIT_IDENTITY_ARGS,
		'merge',
		'--no-ff',
		'--no-edit',
		'upstream/main',
		'-m',
		`merge(${DEFAULT_UPSTREAM_REPO}): sync upstream main at ${up9}`,
	])

	if (mergeRes.ok) {
		const newMeta = readCommitMeta(gitTry, upSha)
		const oldMeta = readCommitMeta(gitTry, syncSha)
		const fullRhinoMdPath = path.join(cwd, RHINO_MD_PATH)
		const currentRhinoMd = fs.existsSync(fullRhinoMdPath)
			? fs.readFileSync(fullRhinoMdPath, 'utf8')
			: rhinoMdText
		const updatedRhinoMd = rewriteSyncPointParagraph(currentRhinoMd, {
			newSha: upSha,
			newDate: newMeta.date || new Date().toISOString().slice(0, 10),
			newSubject: newMeta.subject,
			oldSha: syncSha,
			oldDate: oldMeta.date,
			oldSubject: oldMeta.subject,
		})

		if (dryRun) {
			restoreCleanMain(gitTry, initialBranch, baseSha, branchName)
			return {
				outcome: 'dry_run_clean',
				reason: `Dry-run: clean merge preview (${commitCount} commits, ${changedFiles.length} files); zero writes.`,
				dryRun: true,
				requestId,
				branchName,
				syncPoint: syncSha,
				upstreamHead: upSha,
				baseHead: baseSha,
				commitCount,
				changedFileCount: changedFiles.length,
				riskSignals,
				updatedRhinoMdPreview: updatedRhinoMd,
				pushed: false,
				notifiedFailure: false,
			}
		}

		fs.mkdirSync(path.dirname(fullRhinoMdPath), { recursive: true })
		fs.writeFileSync(fullRhinoMdPath, updatedRhinoMd, 'utf8')
		gitExec(['add', RHINO_MD_PATH])
		const diffCached = gitTry(['diff', '--cached', '--quiet'])
		if (!diffCached.ok) {
			gitExec([
				...GIT_IDENTITY_ARGS,
				'commit',
				'-m',
				`docs(rhino): record upstream sync point at ${up9}`,
			])
		}
		gitExec(['push', 'origin', branchName])

		const prBody = buildSyncPrBody({
			oldBase: syncSha,
			upstreamHead: upSha,
			commitCount,
			changedFileCount: changedFiles.length,
			riskSignals,
		})
		const pr = await gh.requireOk('POST', `/repos/${repo}/pulls`, {
			title: `merge(${DEFAULT_UPSTREAM_REPO}): sync upstream main at ${up9}`,
			head: branchName,
			base: 'main',
			body: prBody,
			draft: false,
		})
		await gh.requireOk('POST', `/repos/${repo}/issues/${pr.number}/labels`, {
			labels: ['needs-cameron', 'no-automerge'],
		})

		// Step 7: Poll mergeability up to 90s; if false (main moved), comment once & keep needs-cameron.
		const mergeable = await pollMergeability({
			gh,
			repo,
			prNumber: pr.number,
			timeoutMs: pollTimeoutMs,
			intervalMs: pollIntervalMs,
			sleep,
		})
		const notice = buildPrDiscordMessage({
			repo,
			pr,
			commitCount,
			riskSignals,
			mergeable,
		})
		const discordRes = await postDiscordNotice(
			discordWebhookUrl,
			notice,
			discordFetch,
		)

		return {
			outcome: 'pr_opened',
			reusedBranch: false,
			dryRun: false,
			requestId,
			branchName,
			syncPoint: syncSha,
			upstreamHead: upSha,
			baseHead: baseSha,
			commitCount,
			changedFileCount: changedFiles.length,
			riskSignals,
			prNumber: pr.number,
			prUrl: pr.html_url,
			mergeable,
			pushed: true,
			discordPosted: discordRes.posted,
			notifiedFailure: false,
		}
	}

	// Conflicts path: collect conflicted files, abort merge, push nothing, file held conflict issue.
	const conflictsRes = gitTry(['diff', '--name-only', '--diff-filter=U'])
	const conflicts = conflictsRes.ok
		? [
				...new Set(
					conflictsRes.stdout
						.split(/\r?\n/)
						.map((s) => s.trim())
						.filter(Boolean),
				),
			].sort()
		: []
	gitTry(['merge', '--abort'])
	restoreCleanMain(gitTry, initialBranch, baseSha, branchName)

	if (conflicts.length === 0) {
		const detail = [mergeRes.stderr, mergeRes.stdout]
			.map((s) => String(s || '').trim())
			.filter(Boolean)
			.join('\n')
		throw new Error(
			`git merge failed without conflict paths (exit ${mergeRes.status})${detail ? `: ${detail}` : ''}`,
		)
	}

	if (dryRun) {
		return {
			outcome: 'dry_run_conflicts',
			reason: `Dry-run: merge conflicts preview (${conflicts.length} conflicted files); zero writes.`,
			dryRun: true,
			requestId,
			branchName,
			syncPoint: syncSha,
			upstreamHead: upSha,
			baseHead: baseSha,
			commitCount,
			changedFileCount: changedFiles.length,
			conflictCount: conflicts.length,
			conflicts,
			riskSignals,
			pushed: false,
			notifiedFailure: false,
		}
	}

	const hasBigPlan = await gh.labelExists('big-plan')
	const labels = [
		't3',
		'spec-ready',
		'hold',
		...(hasBigPlan ? ['big-plan'] : []),
	]
	const issueBody = buildConflictIssueBody({
		oldBase: syncSha,
		upstreamHead: upSha,
		commitCount,
		conflicts,
		riskSignals,
	})
	const issue = await gh.requireOk('POST', `/repos/${repo}/issues`, {
		title: `merge(${DEFAULT_UPSTREAM_REPO}): resolve upstream sync conflicts at ${up9}`,
		body: issueBody,
		labels,
	})

	const conflictNotice = [
		`🔀 **Upstream sync conflicts** (${repo}): ${conflicts.length} conflicted file(s) at \`${up9}\` — filed #${issue.number} (held)`,
		issue.html_url,
	].join('\n')
	const discordRes = await postDiscordNotice(
		discordWebhookUrl,
		conflictNotice,
		discordFetch,
	)

	return {
		outcome: 'conflicts_issue_opened',
		dryRun: false,
		requestId,
		branchName,
		syncPoint: syncSha,
		upstreamHead: upSha,
		baseHead: baseSha,
		commitCount,
		changedFileCount: changedFiles.length,
		conflictCount: conflicts.length,
		conflicts,
		issueNumber: issue.number,
		issueUrl: issue.html_url,
		labels,
		riskSignals,
		pushed: false,
		discordPosted: discordRes.posted,
		notifiedFailure: false,
	}
}

async function pollMergeability({
	gh,
	repo,
	prNumber,
	timeoutMs,
	intervalMs,
	sleep,
}) {
	const deadline = Date.now() + Math.max(0, timeoutMs)
	let latest = await gh.requireOk('GET', `/repos/${repo}/pulls/${prNumber}`)
	while (latest?.mergeable === null && Date.now() < deadline) {
		await sleep(intervalMs)
		latest = await gh.requireOk('GET', `/repos/${repo}/pulls/${prNumber}`)
	}
	if (latest?.mergeable === false) {
		await gh.requireOk('POST', `/repos/${repo}/issues/${prNumber}/comments`, {
			body: 'Heads up: `main` moved while opening this PR (`mergeable: false`). Please resolve conflicts manually and merge with a **merge commit** (never squash).',
		})
		const labelNames = (latest.labels || []).map((l) =>
			typeof l === 'string' ? l : l.name,
		)
		if (!labelNames.includes('needs-cameron')) {
			await gh.requireOk('POST', `/repos/${repo}/issues/${prNumber}/labels`, {
				labels: ['needs-cameron'],
			})
		}
	}
	return latest?.mergeable ?? null
}

function buildPrDiscordMessage({
	repo,
	pr,
	commitCount,
	riskSignals,
	mergeable,
}) {
	const suffix =
		mergeable === false ? ' ⚠️ `mergeable: false` (main moved)' : ''
	return [
		`🔄 **Upstream sync PR ready** (${repo}): #${pr.number} — ${commitCount} commits (${riskSignals.divergenceMatches.length} divergence matches, ${riskSignals.infraWorkflowEnvPaths.length} workflow/env/wrangler paths)${suffix}`,
		pr.html_url,
	].join('\n')
}

function writeGithubOutput(key, value, env = process.env) {
	const outFile = env.GITHUB_OUTPUT
	if (!outFile) return
	fs.appendFileSync(outFile, `${key}=${value}\n`, 'utf8')
}

function writeSummary(result, env = process.env) {
	const summaryPath = env.GITHUB_STEP_SUMMARY
	if (!summaryPath) return
	const lines = [
		`## Upstream Sync (${result.dryRun ? 'dry-run' : 'live'})`,
		`- Outcome: \`${result.outcome}\``,
		...(result.reason ? [`- Reason: ${result.reason}`] : []),
		...(result.syncPoint ? [`- Sync point: \`${result.syncPoint}\``] : []),
		...(result.upstreamHead
			? [`- Upstream HEAD: \`${result.upstreamHead}\``]
			: []),
		...(typeof result.commitCount === 'number'
			? [`- Commits: **${result.commitCount}**`]
			: []),
		...(typeof result.changedFileCount === 'number'
			? [`- Changed files: **${result.changedFileCount}**`]
			: []),
		...(typeof result.conflictCount === 'number'
			? [`- Conflicts: **${result.conflictCount}**`]
			: []),
		...(result.prUrl ? [`- PR: ${result.prUrl}`] : []),
		...(result.issueUrl ? [`- Issue: ${result.issueUrl}`] : []),
	]
	fs.appendFileSync(summaryPath, lines.join('\n') + '\n', 'utf8')
}

export async function cliMain(
	argv,
	{
		env = process.env,
		cwd = process.cwd(),
		runWorkflow = runUpstreamSyncWorkflow,
		discordFetch = fetch,
		log = (line) => console.log(line),
	} = {},
) {
	const repo = env.GITHUB_REPOSITORY || DEFAULT_REPO
	const dryRun =
		String(env.DRY_RUN ?? 'true')
			.trim()
			.toLowerCase() !== 'false'
	const discordWebhookUrl = env.DISCORD_WEBHOOK_PR_READY || ''
	const runUrl = buildRunUrl({
		serverUrl: env.GITHUB_SERVER_URL || 'https://github.com',
		repo,
		runId: env.GITHUB_RUN_ID || '',
	})

	if (argv.includes('--notify-failure')) {
		if (!dryRun) {
			const notice = [
				`❌ **Upstream sync workflow failed** (${repo})`,
				...(runUrl ? [`Run: ${runUrl}`] : []),
			].join('\n')
			await postDiscordNotice(discordWebhookUrl, notice, discordFetch)
		}
		return 0
	}

	const result = await runWorkflow({
		cwd,
		repo,
		token: env.UPSTREAM_SYNC_TOKEN || '',
		dryRun,
		requestId: env.REQUEST_ID || '',
		discordWebhookUrl,
		serverUrl: env.GITHUB_SERVER_URL || 'https://github.com',
		runId: env.GITHUB_RUN_ID || '',
	})

	if (result.notifiedFailure) {
		writeGithubOutput('notified_failure', 'true', env)
	}
	writeSummary(result, env)
	log(JSON.stringify(result, null, 2))

	if (
		result.outcome === 'squash_detected' ||
		result.outcome === 'sync_sha_missing' ||
		result.outcome === 'stale_remote_branch'
	) {
		return 1
	}
	return 0
}

const isEntrypoint =
	process.argv[1] &&
	path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isEntrypoint) {
	cliMain(process.argv.slice(2))
		.then((exitCode) => {
			if (exitCode) process.exitCode = exitCode
		})
		.catch((err) => {
			console.error(
				err instanceof Error ? err.stack || err.message : String(err),
			)
			process.exitCode = 1
		})
}
