import { DatabaseSync } from 'node:sqlite'
import {
	ownerIdFromStored,
	personIdFromStored,
} from '@kody-internal/shared/owner-person-ids.ts'
import { afterEach, expect, test, vi } from 'vitest'
import { deriveRequestContext } from '#worker/request-context/request-context.ts'
import { applyAllMigrations } from '#worker/test-support/apply-all-migrations.ts'
import { consoleInfo } from '#worker/test-support/console-spies.ts'
import { createD1FromSqlite } from '#worker/test-support/create-d1-from-sqlite.ts'
import { isOlderCliVersion } from '#universal/execution-contexts.ts'
import {
	latestCliVersion,
	resetLatestCliVersionCache,
	rhinoReleasesUrl,
	rhinoReleaseUserAgent,
	selectLatestCliReleaseVersion,
} from './latest-cli-version.ts'
import { type ExecutionContextCaller, formatContexts } from './service.ts'
import { listOrgExecutionContexts } from './store.ts'

afterEach(() => {
	resetLatestCliVersionCache()
	vi.unstubAllGlobals()
})

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (reason?: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

test('isOlderCliVersion compares x.y.z numerically including Rhino 4.0.<n> versions', () => {
	expect(isOlderCliVersion('1.9.0', '1.10.0')).toBe(true)
	expect(isOlderCliVersion('1.10.0', '1.10.0')).toBe(false)
	expect(isOlderCliVersion('2.0.0', '1.99.9')).toBe(false)
	expect(isOlderCliVersion('0.0.0-semantically-released', '1.0.0')).toBe(true)
	expect(isOlderCliVersion('1.52.0-rc.1', '1.52.0')).toBe(true)
	expect(isOlderCliVersion('1.52.0', '1.52.0-rc.1')).toBe(false)
	expect(isOlderCliVersion('1.52.0+build.5', '1.52.0')).toBe(false)

	expect(isOlderCliVersion('0.0.0-semantically-released', '4.0.123')).toBe(true)
	expect(isOlderCliVersion('3.99.9', '4.0.123')).toBe(true)
	expect(isOlderCliVersion('4.0.99', '4.0.123')).toBe(true)
	expect(isOlderCliVersion('4.0.122', '4.0.123')).toBe(true)
	expect(isOlderCliVersion('4.0.123', '4.0.123')).toBe(false)
	expect(isOlderCliVersion('4.0.124', '4.0.123')).toBe(false)
})

test('latestCliVersion requests NyneEleven-Labs/rhino GitHub Releases with Bearer auth, Accept, and User-Agent headers', async () => {
	const seen: Array<{ url: string; init: RequestInit | undefined }> = []
	const fetchMock = (async (
		url: string | URL | Request,
		init?: RequestInit,
	) => {
		seen.push({ url: String(url), init })
		return Response.json([
			{ tag_name: 'cli-v4.0.123', draft: false, prerelease: false },
		])
	}) as unknown as typeof fetch

	const version = await latestCliVersion(
		{ RHINO_CLI_RELEASE_TOKEN: '  ghp_test_token  ' },
		fetchMock,
		0,
	)
	expect(version).toBe('4.0.123')
	expect(seen).toHaveLength(1)
	expect(seen[0]!.url).toBe(rhinoReleasesUrl)
	const headers = new Headers(seen[0]!.init?.headers)
	expect(headers.get('authorization')).toBe('Bearer ghp_test_token')
	expect(headers.get('accept')).toBe('application/vnd.github+json')
	expect(headers.get('user-agent')).toBe(rhinoReleaseUserAgent)
	expect(seen[0]!.init?.signal).toBeInstanceOf(AbortSignal)
})

test('selectLatestCliReleaseVersion resolves newest non-draft non-prerelease cli-v<semver> tag', async () => {
	const mixedReleases = [
		{ tag_name: 'cli-v4.0.200', draft: true, prerelease: false },
		{ tag_name: 'cli-v4.0.199', draft: false, prerelease: true },
		{ tag_name: 'cli-v4.0.198-rc.1', draft: false, prerelease: false },
		{ tag_name: 'cli-v4.0.197+meta', draft: false, prerelease: false },
		{ tag_name: 'v9.9.9', draft: false, prerelease: false },
		{ tag_name: 'desktop-v4.0.300', draft: false, prerelease: false },
		{ tag_name: 'cli-v04.0.1', draft: false, prerelease: false },
		{ tag_name: 'cli-v4.0.99', draft: false, prerelease: false },
		{ tag_name: 'cli-v4.0.123', draft: false, prerelease: false },
		{ tag_name: 'cli-v4.0.100', draft: false, prerelease: false },
	]
	expect(selectLatestCliReleaseVersion(mixedReleases)).toBe('4.0.123')

	const fetchMixed = (async () =>
		Response.json(mixedReleases)) as unknown as typeof fetch
	expect(
		await latestCliVersion(
			{ RHINO_CLI_RELEASE_TOKEN: 'tok-mixed' },
			fetchMixed,
			0,
		),
	).toBe('4.0.123')

	resetLatestCliVersionCache()
	let calls = 0
	const fetchNone = (async () => {
		calls += 1
		return Response.json([
			{ tag_name: 'cli-v4.0.200', draft: true, prerelease: false },
			{ tag_name: 'v4.0.201', draft: false, prerelease: false },
		])
	}) as unknown as typeof fetch
	const fetchOk = (async () => {
		calls += 1
		return Response.json([
			{ tag_name: 'cli-v4.0.124', draft: false, prerelease: false },
		])
	}) as unknown as typeof fetch

	expect(
		await latestCliVersion(
			{ RHINO_CLI_RELEASE_TOKEN: 'tok-none' },
			fetchNone,
			0,
		),
	).toBeNull()
	expect(
		await latestCliVersion(
			{ RHINO_CLI_RELEASE_TOKEN: 'tok-none' },
			fetchOk,
			4 * 60 * 1000,
		),
	).toBeNull()
	expect(calls).toBe(1)
	expect(
		await latestCliVersion(
			{ RHINO_CLI_RELEASE_TOKEN: 'tok-none' },
			fetchOk,
			5 * 60 * 1000,
		),
	).toBe('4.0.124')
	expect(calls).toBe(2)
})

test('latestCliVersion caches successes for 1 hour and failures for 5 minutes', async () => {
	let calls = 0
	let nextVersion = '4.0.123'
	const ok = (async () => {
		calls += 1
		return Response.json([
			{ tag_name: `cli-v${nextVersion}`, draft: false, prerelease: false },
		])
	}) as unknown as typeof fetch

	const env = { RHINO_CLI_RELEASE_TOKEN: 'tok-cache' }
	expect(await latestCliVersion(env, ok, 0)).toBe('4.0.123')
	expect(await latestCliVersion(env, ok, 59 * 60 * 1000)).toBe('4.0.123')
	expect(calls).toBe(1)

	nextVersion = '4.0.124'
	expect(await latestCliVersion(env, ok, 60 * 60 * 1000)).toBe('4.0.124')
	expect(calls).toBe(2)

	// HTTP error returns null cleanly and caches the failure for 5 minutes.
	resetLatestCliVersionCache()
	consoleInfo.mockClear()
	calls = 0
	const httpError = (async () =>
		new Response('Forbidden', { status: 403 })) as unknown as typeof fetch
	expect(await latestCliVersion(env, httpError, 0)).toBeNull()
	expect(consoleInfo).toHaveBeenCalledTimes(1)
	expect(await latestCliVersion(env, ok, 4 * 60 * 1000)).toBeNull()
	expect(calls).toBe(0)
	expect(await latestCliVersion(env, ok, 5 * 60 * 1000)).toBe('4.0.124')
	expect(calls).toBe(1)

	// Network failure returns null cleanly, redacts tokens in logs, and caches for 5 minutes.
	resetLatestCliVersionCache()
	consoleInfo.mockClear()
	calls = 0
	const secretToken = 'ghp_secret_leak_check_token_123456'
	const broken = (async () => {
		throw new Error(`network failure with Bearer ${secretToken}`)
	}) as unknown as typeof fetch
	expect(
		await latestCliVersion({ RHINO_CLI_RELEASE_TOKEN: secretToken }, broken, 0),
	).toBeNull()
	expect(consoleInfo).toHaveBeenCalledTimes(1)
	expect(String(consoleInfo.mock.calls[0]?.[0])).not.toContain(secretToken)
	expect(
		await latestCliVersion(
			{ RHINO_CLI_RELEASE_TOKEN: secretToken },
			ok,
			4 * 60 * 1000,
		),
	).toBeNull()
	expect(calls).toBe(0)
	expect(
		await latestCliVersion(
			{ RHINO_CLI_RELEASE_TOKEN: secretToken },
			ok,
			5 * 60 * 1000,
		),
	).toBe('4.0.124')
	expect(calls).toBe(1)

	// Unexpected non-array JSON payload fails gracefully without throwing.
	resetLatestCliVersionCache()
	const badJson = (async () =>
		Response.json({ message: 'unexpected object' })) as unknown as typeof fetch
	expect(await latestCliVersion(env, badJson, 0)).toBeNull()
})

test('latestCliVersion deduplicates concurrent lookups into a single fetch', async () => {
	const gate = deferred<Response>()
	let calls = 0
	const slowFetch = (async () => {
		calls += 1
		return await gate.promise
	}) as unknown as typeof fetch

	const env = { RHINO_CLI_RELEASE_TOKEN: 'tok-dedupe' }
	const first = latestCliVersion(env, slowFetch, 0)
	const second = latestCliVersion(env, slowFetch, 0)

	expect(calls).toBe(1)
	gate.resolve(
		Response.json([
			{ tag_name: 'cli-v4.0.123', draft: false, prerelease: false },
		]),
	)
	expect(await Promise.all([first, second])).toEqual(['4.0.123', '4.0.123'])
})

test('latestCliVersion returns null silently without poisoning cache when token is unset or blank', async () => {
	let calls = 0
	const fetchMock = (async () => {
		calls += 1
		return Response.json([
			{ tag_name: 'cli-v4.0.123', draft: false, prerelease: false },
		])
	}) as unknown as typeof fetch

	for (const env of [
		undefined,
		{},
		{ RHINO_CLI_RELEASE_TOKEN: undefined },
		{ RHINO_CLI_RELEASE_TOKEN: '' },
		{ RHINO_CLI_RELEASE_TOKEN: '   \t\n  ' },
	]) {
		expect(await latestCliVersion(env, fetchMock, 0)).toBeNull()
	}
	expect(calls).toBe(0)
	expect(consoleInfo).not.toHaveBeenCalled()

	// Unconfigured calls did not populate the negative cache.
	expect(
		await latestCliVersion(
			{ RHINO_CLI_RELEASE_TOKEN: 'tok-valid' },
			fetchMock,
			0,
		),
	).toBe('4.0.123')
	expect(calls).toBe(1)
})

function setupExecutionContextsFixture(token?: string) {
	const sqlite = new DatabaseSync(':memory:', {
		enableForeignKeyConstraints: false,
	})
	applyAllMigrations(sqlite, new URL('../../migrations/', import.meta.url))
	const orgId = 'org_rhino'
	const operator = 'user_operator'
	const now = '2026-12-14T00:00:00.000Z'

	sqlite.exec(`
		INSERT INTO orgs (id, slug, access_epoch, created_at, updated_at)
			VALUES ('${orgId}', 'rhino', 0, '${now}', '${now}');
		INSERT INTO org_memberships (org_id, user_id, role, created_at)
			VALUES ('${orgId}', '${operator}', 'owner', '${now}');
		INSERT INTO execution_contexts (
			id, org_id, operator_user_id, all_members, name,
			public_key_jwk, thumbprint, created_at, client_name, client_version
		) VALUES
			('ec_1_unreleased', '${orgId}', '${operator}', 0, 'alpha-box', '{}', 'thumb_1', '${now}', 'kody-cli', '0.0.0-semantically-released'),
			('ec_2_older', '${orgId}', '${operator}', 0, 'beta-box', '{}', 'thumb_2', '${now}', '@kodycodes/cli', '4.0.122'),
			('ec_3_current', '${orgId}', '${operator}', 0, 'gamma-box', '{}', 'thumb_3', '${now}', 'kody-cli', '4.0.123');
	`)

	const db = createD1FromSqlite(sqlite)
	const session = {
		recordAudit: async () => {},
		endLeases: async () => {},
		getStatus: async () => ({ online: false, acceptingRuns: false }),
	}
	const env = {
		APP_DB: db,
		AUDIT_DB: db,
		EXECUTION_CONTEXT_SESSION: {
			idFromName: (name: string) => name,
			get: () => session,
		},
		...(token !== undefined ? { RHINO_CLI_RELEASE_TOKEN: token } : {}),
	} as unknown as Env
	const request = deriveRequestContext({
		user: { userId: personIdFromStored(operator), username: 'operator' },
		source: { kind: 'session' },
		orgBinding: {
			org: { id: ownerIdFromStored(orgId), slug: 'rhino' },
			role: 'owner',
		},
	})
	const caller = {
		env,
		callerContext: { baseUrl: 'https://rhino.test', request },
		request,
		userId: operator,
		orgId,
	} as unknown as ExecutionContextCaller

	return { db, orgId, caller }
}

test('formatContexts marks 0.0.0-semantically-released and older 4.0.<m> outdated against Rhino Releases and fails open when unconfigured', async () => {
	let calls = 0
	vi.stubGlobal('fetch', async () => {
		calls += 1
		return Response.json([
			{ tag_name: 'cli-v4.0.123', draft: false, prerelease: false },
			{ tag_name: 'cli-v4.0.999', draft: true, prerelease: false },
		])
	})

	const configured = setupExecutionContextsFixture('ghp_format_contexts_token')
	const rows = await listOrgExecutionContexts(configured.db, configured.orgId)
	const views = await formatContexts(configured.caller, rows)

	expect(calls).toBe(1)
	expect(
		views.map((view) => ({ name: view.name, client: view.client })),
	).toEqual([
		{
			name: 'alpha-box',
			client: {
				name: 'kody-cli',
				version: '0.0.0-semantically-released',
				latestVersion: '4.0.123',
				outdated: true,
			},
		},
		{
			name: 'beta-box',
			client: {
				name: '@kodycodes/cli',
				version: '4.0.122',
				latestVersion: '4.0.123',
				outdated: true,
			},
		},
		{
			name: 'gamma-box',
			client: {
				name: 'kody-cli',
				version: '4.0.123',
				latestVersion: '4.0.123',
				outdated: false,
			},
		},
	])

	resetLatestCliVersionCache()
	calls = 0
	const unconfigured = setupExecutionContextsFixture()
	const unconfiguredViews = await formatContexts(unconfigured.caller, rows)
	expect(calls).toBe(0)
	expect(consoleInfo).not.toHaveBeenCalled()
	expect(unconfiguredViews.map((view) => view.client)).toEqual([
		{
			name: 'kody-cli',
			version: '0.0.0-semantically-released',
			latestVersion: null,
			outdated: false,
		},
		{
			name: '@kodycodes/cli',
			version: '4.0.122',
			latestVersion: null,
			outdated: false,
		},
		{
			name: 'kody-cli',
			version: '4.0.123',
			latestVersion: null,
			outdated: false,
		},
	])
})
