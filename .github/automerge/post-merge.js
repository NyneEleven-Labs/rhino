/**
 * Post-merge follow-up for pull requests squash-merged via native auto-merge.
 * Closes closingIssuesReferences and posts the merged Discord notice.
 * Production deploy and preview cleanup run from push / pull_request closed.
 */

import { alreadyNotified, buildNotice, notifyMarker } from './eligibility.js'

const LOOKUP_PAGE_LIMIT = 40

const LINKED_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{number state body repository{nameWithOwner}}}}}}`

function repositoryOf(context) {
	const repo = context?.repo
	if (repo && typeof repo === 'object' && repo.owner && repo.repo) {
		return { owner: repo.owner, repo: repo.repo }
	}
	throw new Error('context.repo is required')
}

function fullName(owner, repo) {
	return `${owner}/${repo}`
}

function webhookVariable(state) {
	return state === 'merged'
		? 'DISCORD_WEBHOOK_PR_MERGED'
		: 'DISCORD_WEBHOOK_PR_READY'
}

async function postDiscord(core, url, payload) {
	let response
	try {
		response = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
		})
	} catch {
		core.warning(
			'Discord post failed before a response. The marker was not written.',
		)
		return false
	}
	const status = response?.status
	if (typeof status !== 'number' || status < 200 || status >= 300) {
		core.warning(
			`Discord post returned HTTP ${status ?? 'no-status'}. The marker was not written.`,
		)
		return false
	}
	return true
}

function graphqlFailed(response) {
	return (
		Array.isArray(response?.data?.errors) && response.data.errors.length > 0
	)
}

async function paginateConnection(github, query, variables, readConnection) {
	const nodes = []
	let cursor = null
	let page = 0
	for (;;) {
		page += 1
		const response = await github.request('POST /graphql', {
			query,
			variables: { ...variables, cursor },
		})
		if (graphqlFailed(response)) return { nodes, truncated: true }
		const connection = readConnection(response)
		if (
			!connection ||
			!Array.isArray(connection.nodes) ||
			connection.pageInfo == null
		) {
			return { nodes, truncated: true }
		}
		for (const node of connection.nodes) {
			if (node) nodes.push(node)
		}
		if (connection.pageInfo.hasNextPage !== true) {
			return { nodes, truncated: false }
		}
		if (connection.nodes.length === 0 || page >= LOOKUP_PAGE_LIMIT) {
			return { nodes, truncated: true }
		}
		cursor = connection.pageInfo.endCursor
		if (typeof cursor !== 'string' || cursor.length === 0) {
			return { nodes, truncated: true }
		}
	}
}

function linkedIssues(github, owner, repo, number) {
	return paginateConnection(
		github,
		LINKED_QUERY,
		{ owner, name: repo, number },
		(response) =>
			response?.data?.data?.repository?.pullRequest?.closingIssuesReferences,
	)
}

async function listComments(github, owner, repo, number) {
	const items = []
	let page = 1
	for (;;) {
		const response = await github.request(
			'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
			{ owner, repo, issue_number: number, per_page: 100, page },
		)
		const batch = Array.isArray(response?.data) ? response.data : null
		if (batch == null) return { items, truncated: true }
		items.push(...batch)
		const link = String(
			response?.headers?.link ?? response?.headers?.Link ?? '',
		)
		if (!link.includes('rel="next"')) return { items, truncated: false }
		if (batch.length === 0 || page >= LOOKUP_PAGE_LIMIT) {
			return { items, truncated: true }
		}
		page += 1
	}
}

async function closeLinked(github, owner, repo, number, issues, core) {
	const repoName = fullName(owner, repo)
	for (const issue of issues) {
		const issueNumber = issue.number
		if (!/^\d+$/.test(String(issueNumber))) {
			core.warning(`Skipping an unexpected linked issue id on #${number}.`)
			continue
		}
		const issueRepo = issue.repository?.nameWithOwner
		if (issueRepo !== repoName) {
			core.info(
				`Skipping linked issue ${issueRepo || 'unknown'}#${issueNumber}: not in ${repoName}.`,
			)
			continue
		}
		const state = String(issue.state ?? '').toLowerCase()
		if (state !== 'open') {
			core.info(
				`Linked issue #${issueNumber} is already ${state || 'unknown'}.`,
			)
			continue
		}
		try {
			await github.request(
				'PATCH /repos/{owner}/{repo}/issues/{issue_number}',
				{
					owner,
					repo,
					issue_number: Number(issueNumber),
					state: 'closed',
					state_reason: 'completed',
				},
			)
			core.info(`Closed #${issueNumber} from merge of #${number}.`)
		} catch {
			core.warning(
				`Failed to close #${issueNumber} from #${number}. The merge stands.`,
			)
		}
	}
}

async function notifyMerged(github, owner, repo, pr, headSha, comments, core) {
	if (alreadyNotified(comments, 'merged', headSha)) {
		core.info(
			`Discord notice already posted for #${pr.number} merged ${headSha}.`,
		)
		return
	}
	const url = `https://github.com/${owner}/${repo}/pull/${pr.number}`
	const content = buildNotice({
		state: 'merged',
		repo: fullName(owner, repo),
		number: pr.number,
		title: pr.title,
		url,
		reasons: ['native auto-merge'],
	})
	const secret = process.env[webhookVariable('merged')]
	let skipped = false
	if (typeof secret !== 'string' || secret.length === 0) {
		core.warning(
			'Discord webhook secret is missing. Skipping the post. Discord: skipped.',
		)
		skipped = true
	} else {
		const posted = await postDiscord(core, secret, {
			content,
			allowed_mentions: { parse: [] },
		})
		if (!posted) return
	}
	const lines = [content]
	if (skipped) lines.push('Discord: skipped')
	lines.push(notifyMarker('merged', headSha))
	try {
		await github.request(
			'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
			{
				owner,
				repo,
				issue_number: pr.number,
				body: lines.join('\n'),
			},
		)
	} catch {
		core.warning(
			`Could not write the Discord marker for #${pr.number}. The marker was not written.`,
		)
	}
}

export default async function runPostMerge({ github, context, core, payload }) {
	if (!github || typeof github.request !== 'function') {
		throw new Error('github.request is required')
	}
	const pr = payload?.pull_request
	if (!pr || pr.merged !== true) {
		core.info('Pull request was not merged; skipping post-merge follow-up.')
		return { handled: false }
	}
	const { owner, repo } = repositoryOf(context)
	const number = pr.number
	const headSha = pr.head?.sha
	if (!/^[0-9a-f]{40}$/.test(headSha ?? '')) {
		core.warning(`#${number}: missing head SHA; skipping post-merge follow-up.`)
		return { handled: false }
	}
	let issuesPage
	try {
		issuesPage = await linkedIssues(github, owner, repo, number)
	} catch {
		core.warning(`#${number}: could not list linked issues.`)
		issuesPage = { nodes: [], truncated: true }
	}
	let commentsPage
	try {
		commentsPage = await listComments(github, owner, repo, number)
	} catch {
		core.warning(`#${number}: could not list PR comments.`)
		commentsPage = { items: [], truncated: true }
	}
	const comments = (commentsPage.items ?? []).map((comment) => ({
		body: comment.body,
		at: comment.created_at,
		user: { login: comment.user?.login ?? '' },
	}))
	await closeLinked(github, owner, repo, number, issuesPage.nodes ?? [], core)
	await notifyMerged(
		github,
		owner,
		repo,
		{
			number,
			title: pr.title ?? '',
			headSha,
		},
		headSha,
		comments,
		core,
	)
	return { handled: true }
}
