import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from 'vitest'

const workflowPath = path.join(
	import.meta.dirname,
	'../../.github/workflows/deploy.yml',
)

function splitJobs(text: string) {
	const lines = text.split('\n')
	const jobs: Array<{ name: string; body: string }> = []
	let current: { name: string; lines: Array<string> } | null = null
	for (const line of lines) {
		const match = /^ {2}([a-z0-9_-]+):$/.exec(line)
		if (match?.[1]) {
			if (current)
				jobs.push({ name: current.name, body: current.lines.join('\n') })
			current = { name: match[1], lines: [] }
			continue
		}
		current?.lines.push(line)
	}
	if (current) jobs.push({ name: current.name, body: current.lines.join('\n') })
	return jobs
}

function scanBlock(body: string) {
	const start = body.indexOf('WRANGLER_LOG_SCAN_SECRETS:')
	if (start === -1) return null
	const end = body.indexOf('\n        run:', start)
	return body.slice(start, end === -1 ? undefined : end)
}

test('deploy.yml never serializes the whole secrets context', () => {
	const text = readFileSync(workflowPath, 'utf8')
	expect(text).not.toMatch(/toJSON\(\s*secrets\s*\)/)
})

test('each wrangler log scan lists every secret its job uses', () => {
	const text = readFileSync(workflowPath, 'utf8')
	const jobs = splitJobs(text).filter((job) =>
		job.body.includes('collect-wrangler-logs.ts'),
	)
	expect(jobs.length).toBeGreaterThan(0)
	for (const job of jobs) {
		const block = scanBlock(job.body)
		expect({ job: job.name, hasScanBlock: block !== null }).toEqual({
			job: job.name,
			hasScanBlock: true,
		})
		if (block === null) continue
		const used = new Set(
			[...job.body.matchAll(/secrets\.([A-Z][A-Z0-9_]*)/g)].map(
				(match) => match[1],
			),
		)
		const scanned = new Set(
			[...block.matchAll(/toJSON\(secrets\.([A-Z][A-Z0-9_]*)\)/g)].map(
				(match) => match[1],
			),
		)
		expect({
			job: job.name,
			missing: [...used].filter((name) => !scanned.has(name)),
		}).toEqual({ job: job.name, missing: [] })
	}
})

test('production origin secret sync requires Turnstile keys', () => {
	const text = readFileSync(workflowPath, 'utf8')
	const deploy = splitJobs(text).find((job) => job.name === 'deploy')
	expect(deploy).toBeTruthy()
	const sync = deploy?.body.slice(
		deploy.body.indexOf('🔐 Sync Cloudflare Secrets (bulk)'),
		deploy.body.indexOf('🔐 Sync Cloudflare Secrets to runtime worker'),
	)
	expect(sync).toContain('--set-from-env\n          TURNSTILE_SITE_KEY')
	expect(sync).toContain('--set-from-env TURNSTILE_SECRET_KEY')
	expect(sync).not.toContain('--set-from-env-optional TURNSTILE_')
	expect(sync).toContain(
		'TURNSTILE_SITE_KEY: ${{ secrets.TURNSTILE_SITE_KEY }}',
	)
	expect(sync).toContain(
		'TURNSTILE_SECRET_KEY: ${{ secrets.TURNSTILE_SECRET_KEY }}',
	)
})

test('production origin and platform sync optional RHINO_CLI_RELEASE_TOKEN while runtime omits it', () => {
	const text = readFileSync(workflowPath, 'utf8')
	const deploy = splitJobs(text).find((job) => job.name === 'deploy')
	expect(deploy).toBeTruthy()
	const body = deploy?.body ?? ''
	const originStart = body.indexOf('🔐 Sync Cloudflare Secrets (bulk)')
	const runtimeStart = body.indexOf(
		'🔐 Sync Cloudflare Secrets to runtime worker (bulk)',
	)
	const platformStart = body.indexOf(
		'🔐 Sync Cloudflare Secrets to platform worker (bulk)',
	)
	const migrationsStart = body.indexOf('🗄️ Apply D1 Migrations')
	expect(originStart).toBeGreaterThan(-1)
	expect(runtimeStart).toBeGreaterThan(originStart)
	expect(platformStart).toBeGreaterThan(runtimeStart)
	expect(migrationsStart).toBeGreaterThan(platformStart)

	const originSync = body.slice(originStart, runtimeStart)
	const runtimeSync = body.slice(runtimeStart, platformStart)
	const platformSync = body.slice(platformStart, migrationsStart)

	for (const sync of [originSync, platformSync]) {
		expect(sync).toContain(
			'RHINO_CLI_RELEASE_TOKEN: ${{ secrets.RHINO_CLI_RELEASE_TOKEN }}',
		)
		expect(sync).toMatch(/--set-from-env-optional\s+RHINO_CLI_RELEASE_TOKEN\b/)
	}
	expect(runtimeSync).not.toContain('RHINO_CLI_RELEASE_TOKEN')
})
