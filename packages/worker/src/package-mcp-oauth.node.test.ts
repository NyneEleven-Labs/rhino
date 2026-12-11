import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { ownerIdFromStored } from '@kody-internal/shared/owner-person-ids.ts'
import { expect, test, vi } from 'vitest'
import { createAuthCookie, setAuthSessionSecret } from '#app/auth-session.ts'
import { getEnv } from '#app/env.ts'
import { applyPasswordChange } from '#worker/app/apply-password-change.ts'
import {
	buildCliClientIdMetadataDocument,
	cliClientIdMetadataPath,
	cliOAuthCallbackUrl,
} from '#worker/cli-client-metadata.ts'
import { createDb } from '#worker/db.ts'
import { handleMcpRequest, handlePackageMcpRequest } from '#worker/mcp-auth.ts'
import { evictMcpAuthCache } from '#worker/mcp-auth-cache.ts'
import {
	decideOAuthAuthorization,
	handleAuthorizeInfo,
	handleOAuthProtectedApiMe,
	loadOAuthAuthorizeData,
	tryHandleSilentOidcAuthorize,
} from '#worker/oauth-handlers.ts'
import {
	revokeAllOAuthGrantsBestEffort,
	revokeOAuthGrant,
} from '#worker/oauth-grants.ts'
import { resolveOAuthHelpersForResource } from '#worker/oauth-helpers.ts'
import {
	createSharedOAuthProviderOptions,
	mcpOAuthResourceUri,
} from '#worker/oauth-provider-options.ts'
import { handleOpenApiRequest } from '#worker/open-api/http-handler.ts'
import { revokeOAuthGrantsForOrg } from '#worker/orgs/offboarding.ts'
import { provisionPersonalOrg } from '#worker/orgs/provision.ts'
import { readPackageGrantBinding } from '#worker/package-mcp-binding.ts'
import {
	dispatchMcpOAuthTokenEndpoint,
	handlePackageMcpPreAuthRequest,
} from '#worker/package-mcp-http.ts'
import { parsePackageMcpResourcePath } from '#worker/package-mcp-resource.ts'
import { buildPublishedSourceManifestSnapshotKvKey } from '#worker/package-runtime/published-runtime-artifacts.ts'
import { insertSavedPackage } from '#worker/package-registry/repo.ts'
import { applyAllMigrations } from '#worker/test-support/apply-all-migrations.ts'
import { createCountingD1 } from '#worker/test-support/counting-d1.ts'
import { createAuditTestDb } from '#worker/test-support/create-audit-db.ts'
import { createD1FromSqlite } from '#worker/test-support/create-d1-from-sqlite.ts'
import { createMemoryKvNamespace } from '#worker/test-support/memory-kv.ts'
import { testOidcSigningEnv } from '#worker/test-support/oidc-signing-env.ts'
import { testStableUserIdFromEmail } from '#worker/test-support/stable-user-id.ts'
import { createInMemoryUserMeterEnv } from '#worker/test-support/user-meter.ts'

const appOrigin = 'https://heykody.dev'
const migrationsDirectory = new URL('../migrations/', import.meta.url)
const testCookieSecret = 'test-cookie-secret-package-mcp-oauth'
const testSecretStoreKey = 'test-secret-store-key-32-chars-minimum'

function createPkcePair(verifier = 'package-mcp-verifier-0123456789abcdef') {
	const challenge = createHash('sha256').update(verifier).digest('base64url')
	return { verifier, challenge }
}

async function createPackageOAuthHarness() {
	const sqlite = new DatabaseSync(':memory:')
	applyAllMigrations(sqlite, migrationsDirectory)
	const rawDb = createD1FromSqlite(sqlite)
	const countingDb = createCountingD1(rawDb)
	const oauthKv = createMemoryKvNamespace()
	const bundleKv = createMemoryKvNamespace()
	const userMeter = createInMemoryUserMeterEnv()

	setAuthSessionSecret(testCookieSecret)

	const aliceEmail = 'alice@example.com'
	const alicePersonId = testStableUserIdFromEmail(aliceEmail)
	sqlite
		.prepare(
			`INSERT INTO users (
				id, username, email, display_name, password_hash,
				stable_user_id, personal_org_id, email_verified_at
			) VALUES (1, 'alice', ?, 'Alice', 'hash-alice', ?, ?, '2026-01-01T00:00:00.000Z')`,
		)
		.run(aliceEmail, alicePersonId, alicePersonId)
	await provisionPersonalOrg(rawDb, {
		stableUserId: alicePersonId,
		username: 'alice',
	})

	const bobEmail = 'bob@example.com'
	const bobPersonId = testStableUserIdFromEmail(bobEmail)
	sqlite
		.prepare(
			`INSERT INTO users (
				id, username, email, display_name, password_hash,
				stable_user_id, personal_org_id, email_verified_at
			) VALUES (2, 'bob', ?, 'Bob', 'hash-bob', ?, ?, '2026-01-01T00:00:00.000Z')`,
		)
		.run(bobEmail, bobPersonId, bobPersonId)
	await provisionPersonalOrg(rawDb, {
		stableUserId: bobPersonId,
		username: 'bob',
	})

	// Seed a team org owned by Alice where Bob holds only `member` (no package:execute).
	const acmeOrgId = 'org-acme-1'
	sqlite
		.prepare(
			`INSERT INTO orgs (id, slug, display_name, created_by_user_id, created_at, updated_at)
			 VALUES (?, 'acme', 'Acme', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		)
		.run(acmeOrgId, alicePersonId)
	sqlite
		.prepare(
			`INSERT INTO org_memberships (user_id, org_id, role, created_at)
			 VALUES (?, ?, 'owner', '2026-01-01T00:00:00.000Z'),
			        (?, ?, 'member', '2026-01-01T00:00:00.000Z')`,
		)
		.run(alicePersonId, acmeOrgId, bobPersonId, acmeOrgId)

	// Register a confidential/public test OAuth client in OAUTH_KV.
	const clientId = 'client-1'
	const clientRedirectUri = 'https://client.example/callback'
	await oauthKv.kv.put(
		`client:${clientId}`,
		JSON.stringify({
			clientId,
			clientName: 'Demo Agent',
			redirectUris: [clientRedirectUri],
			grantTypes: ['authorization_code', 'refresh_token'],
			responseTypes: ['code'],
			tokenEndpointAuthMethod: 'none',
		}),
	)

	const env = getEnv({
		APP_DB: countingDb.db,
		AUDIT_DB: createAuditTestDb(),
		OAUTH_KV: oauthKv.kv,
		BUNDLE_ARTIFACTS_KV: bundleKv.kv,
		STORAGE_RUNNER: {} as DurableObjectNamespace,
		PACKAGE_REALTIME_SESSION: {} as DurableObjectNamespace,
		MCP_CLIENT_HUB: {} as DurableObjectNamespace,
		APP_BASE_URL: appOrigin,
		COOKIE_SECRET: testCookieSecret,
		SECRET_STORE_KEY: testSecretStoreKey,
		SENTRY_ENVIRONMENT: 'test',
		...testOidcSigningEnv,
		...userMeter.env,
	} as unknown as Env)

	const waitUntilPromises: Array<Promise<unknown>> = []
	const ctx = {
		waitUntil(promise: Promise<unknown>) {
			waitUntilPromises.push(promise)
		},
		passThroughOnException() {},
	} as unknown as ExecutionContext

	const mcpProvider = new OAuthProvider({
		...createSharedOAuthProviderOptions(mcpOAuthResourceUri(appOrigin)),
		apiHandler: {
			async fetch(
				request: Request,
				providerEnv: Env,
				providerCtx: ExecutionContext,
			) {
				return handleMcpRequest({
					request,
					env: providerEnv,
					ctx: providerCtx,
					fetchMcp: async () => new Response('legacy-mcp-ok', { status: 200 }),
				})
			},
		},
		defaultHandler: {
			async fetch() {
				return new Response('default-fallthrough', { status: 404 })
			},
		},
	})

	async function seedPackage(input: {
		id: string
		orgId: string
		name: `@${string}/${string}`
		sourceId: string
		publishedCommit?: string
		mcpTools?: Array<{
			name: string
			title?: string
			description: string
			handler: string
			annotations?: Record<string, boolean>
		}> | null
		omitManifestSnapshot?: boolean
	}) {
		const commit = input.publishedCommit ?? 'commit-1'
		const now = '2026-01-01T00:00:00.000Z'
		await rawDb
			.prepare(
				`INSERT INTO entity_sources (
					id, user_id, entity_kind, entity_id, repo_id,
					published_commit, serving_commit, manifest_path, source_root,
					created_at, updated_at
				) VALUES (?, ?, 'package', ?, ?, ?, ?, 'package.json', '/', ?, ?)`,
			)
			.bind(
				input.sourceId,
				input.orgId,
				input.id,
				`repo-${input.sourceId}`,
				input.omitManifestSnapshot ? null : commit,
				input.omitManifestSnapshot ? null : commit,
				now,
				now,
			)
			.run()

		await insertSavedPackage(
			rawDb,
			{
				id: input.id,
				user_id: ownerIdFromStored(input.orgId),
				name: input.name,
				description: `Package ${input.name}`,
				tags_json: '[]',
				search_text: null,
				source_id: input.sourceId,
				has_app: 0,
				has_skills: 0,
				hidden: 0,
				is_private: 1,
			},
			null,
			{ stamp: false },
		)

		if (!input.omitManifestSnapshot) {
			const manifest = {
				name: input.name,
				exports: { '.': './src/index.ts' },
				kody: {
					id: input.name.split('/')[1]!,
					description: `Manifest for ${input.name}`,
					...(input.mcpTools !== undefined && input.mcpTools !== null
						? {
								mcpTools: Object.fromEntries(
									input.mcpTools.map((tool) => [
										tool.name,
										{
											export: '.',
											...(tool.title ? { title: tool.title } : {}),
											description: tool.description,
											inputSchema: {
												type: 'object',
												properties: {},
											},
											...(tool.annotations
												? { annotations: tool.annotations }
												: {}),
										},
									]),
								),
							}
						: {}),
				},
			}
			await bundleKv.kv.put(
				buildPublishedSourceManifestSnapshotKvKey({
					sourceId: input.sourceId,
					publishedCommit: commit,
				}),
				JSON.stringify({
					version: 1,
					sourceId: input.sourceId,
					publishedCommit: commit,
					manifestPath: 'package.json',
					manifestContent: JSON.stringify(manifest),
					createdAt: now,
				}),
			)
		}
	}

	async function sessionCookieHeader(
		personId = alicePersonId,
		email = aliceEmail,
	) {
		const setCookie = await createAuthCookie(
			{ stableUserId: personId, email, rememberMe: false },
			true,
		)
		return setCookie.split(';')[0]!
	}

	function buildAuthorizeUrl(params: {
		clientId?: string
		redirectUri?: string
		resource?: string
		org?: string
		scope?: string
		state?: string
		prompt?: string
		codeChallenge?: string
	}) {
		const url = new URL(`${appOrigin}/oauth/authorize`)
		url.searchParams.set('response_type', 'code')
		url.searchParams.set('client_id', params.clientId ?? clientId)
		url.searchParams.set(
			'redirect_uri',
			params.redirectUri ?? clientRedirectUri,
		)
		url.searchParams.set('scope', params.scope ?? 'openid profile email')
		url.searchParams.set('state', params.state ?? 'state-1')
		url.searchParams.set('code_challenge_method', 'S256')
		url.searchParams.set(
			'code_challenge',
			params.codeChallenge ?? createPkcePair().challenge,
		)
		if (params.resource !== undefined) {
			url.searchParams.set('resource', params.resource)
		}
		if (params.org !== undefined) {
			url.searchParams.set('org', params.org)
		}
		if (params.prompt !== undefined) {
			url.searchParams.set('prompt', params.prompt)
		}
		return url
	}

	async function approveAndIssueCode(params: {
		personId?: string
		email?: string
		clientId?: string
		redirectUri?: string
		resource?: string
		org?: string
		formOrg?: string
		scope?: string
		codeChallenge?: string
	}) {
		const pkce = createPkcePair()
		const url = buildAuthorizeUrl({
			clientId: params.clientId,
			redirectUri: params.redirectUri,
			resource: params.resource,
			org: params.org,
			scope: params.scope,
			codeChallenge: params.codeChallenge ?? pkce.challenge,
		})
		const cookie = await sessionCookieHeader(params.personId, params.email)
		const formData = new FormData()
		formData.set('decision', 'approve')
		if (params.formOrg) {
			formData.set('org', params.formOrg)
		}
		const decision = await decideOAuthAuthorization({
			request: new Request(url.toString(), {
				method: 'POST',
				headers: { Cookie: cookie },
			}),
			env,
			authorizeUrl: url,
			formData,
		})
		if (!decision.data.ok || !decision.data.redirectTo) {
			throw new Error(
				`Expected authorization success, got: ${JSON.stringify(decision.data)}`,
			)
		}
		const redirectUrl = new URL(decision.data.redirectTo)
		const code = redirectUrl.searchParams.get('code')
		if (!code) throw new Error('Missing code on redirectTo')
		return { code, pkce, redirectUrl, decision }
	}

	async function exchangeCode(params: {
		code: string
		codeVerifier: string
		clientId?: string
		redirectUri?: string
		resource?: string | null
	}) {
		const body = new URLSearchParams({
			grant_type: 'authorization_code',
			code: params.code,
			client_id: params.clientId ?? clientId,
			redirect_uri: params.redirectUri ?? clientRedirectUri,
			code_verifier: params.codeVerifier,
		})
		if (params.resource) {
			body.set('resource', params.resource)
		}
		return dispatchMcpOAuthTokenEndpoint({
			request: new Request(`${appOrigin}/oauth/token`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					Origin: 'https://client.example',
				},
				body: body.toString(),
			}),
			env,
			ctx,
			appOrigin,
			defaultFetchProvider: (providerRequest) =>
				mcpProvider.fetch(providerRequest, env, ctx),
		})
	}

	async function refreshToken(params: {
		refreshToken: string
		clientId?: string
		resource?: string | null
	}) {
		const body = new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: params.refreshToken,
			client_id: params.clientId ?? clientId,
		})
		if (params.resource) {
			body.set('resource', params.resource)
		}
		return dispatchMcpOAuthTokenEndpoint({
			request: new Request(`${appOrigin}/oauth/token`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					Origin: 'https://client.example',
				},
				body: body.toString(),
			}),
			env,
			ctx,
			appOrigin,
			defaultFetchProvider: (providerRequest) =>
				mcpProvider.fetch(providerRequest, env, ctx),
		})
	}

	async function drainWaitUntil() {
		await Promise.all(waitUntilPromises.splice(0))
	}

	return {
		sqlite,
		rawDb,
		countingDb,
		oauthKv,
		bundleKv,
		env,
		ctx,
		mcpProvider,
		alicePersonId,
		aliceEmail,
		bobPersonId,
		bobEmail,
		acmeOrgId,
		clientId,
		clientRedirectUri,
		seedPackage,
		sessionCookieHeader,
		buildAuthorizeUrl,
		approveAndIssueCode,
		exchangeCode,
		refreshToken,
		drainWaitUntil,
	}
}

test('RFC 9728 package PRM and /mcp/@scope/leaf pre-auth responses work without touching D1', async () => {
	const h = await createPackageOAuthHarness()
	h.countingDb.reset()

	// Private/non-existent package PRM succeeds with zero D1 queries.
	const prmUrl = `${appOrigin}/.well-known/oauth-protected-resource/mcp/@alice/private-secret-pkg`
	const prmGet = handlePackageMcpPreAuthRequest({
		request: new Request(prmUrl, {
			headers: { Origin: 'https://gemini.google.com' },
		}),
		appOrigin,
	})!
	expect(prmGet.status).toBe(200)
	expect(prmGet.headers.get('Access-Control-Allow-Origin')).toBe(
		'https://gemini.google.com',
	)
	await expect(prmGet.json()).resolves.toEqual({
		resource: `${appOrigin}/mcp/@alice/private-secret-pkg`,
		authorization_servers: [appOrigin],
		scopes_supported: ['openid', 'profile', 'email'],
		bearer_methods_supported: ['header'],
	})
	expect(h.countingDb.roundTrips).toBe(0)

	const prmHead = handlePackageMcpPreAuthRequest({
		request: new Request(prmUrl, { method: 'HEAD' }),
		appOrigin,
	})!
	expect(prmHead.status).toBe(200)
	expect(prmHead.body).toBeNull()

	const prmOptions = handlePackageMcpPreAuthRequest({
		request: new Request(prmUrl, {
			method: 'OPTIONS',
			headers: { Origin: 'https://gemini.google.com' },
		}),
		appOrigin,
	})!
	expect(prmOptions.status).toBe(204)
	expect(prmOptions.headers.get('Access-Control-Allow-Origin')).toBe(
		'https://gemini.google.com',
	)

	// Invalid PRM paths 404 without querying D1.
	for (const badPath of [
		'/.well-known/oauth-protected-resource/mcp/@Bad/pkg',
		'/.well-known/oauth-protected-resource/mcp/@alice/pkg/',
		'/.well-known/oauth-protected-resource/mcp/@alice/pkg/extra',
		'/.well-known/oauth-protected-resource/mcp/not-scoped',
	]) {
		const res = handlePackageMcpPreAuthRequest({
			request: new Request(`${appOrigin}${badPath}`, {
				headers: { Origin: 'https://gemini.google.com' },
			}),
			appOrigin,
		})!
		expect(res.status).toBe(404)
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(
			'https://gemini.google.com',
		)
	}
	expect(h.countingDb.roundTrips).toBe(0)

	// Trailing-slash 308 redirect preserves query params and attaches MCP CORS.
	const redirectRes = handlePackageMcpPreAuthRequest({
		request: new Request(`${appOrigin}/mcp/@alice/pkg-a/?foo=1`, {
			headers: { Origin: 'https://gemini.google.com' },
		}),
		appOrigin,
	})!
	expect(redirectRes.status).toBe(308)
	expect(redirectRes.headers.get('Location')).toBe(
		`${appOrigin}/mcp/@alice/pkg-a?foo=1`,
	)
	expect(redirectRes.headers.get('Access-Control-Allow-Origin')).toBe(
		'https://gemini.google.com',
	)

	// Preflight OPTIONS on /mcp/@alice/pkg-a exposes WWW-Authenticate.
	const preflightRes = handlePackageMcpPreAuthRequest({
		request: new Request(`${appOrigin}/mcp/@alice/pkg-a`, {
			method: 'OPTIONS',
			headers: { Origin: 'https://gemini.google.com' },
		}),
		appOrigin,
	})!
	expect(preflightRes.status).toBe(204)
	expect(preflightRes.headers.get('Access-Control-Expose-Headers')).toContain(
		'WWW-Authenticate',
	)

	// Browser HTML GET gets landing page without 401.
	const htmlRes = handlePackageMcpPreAuthRequest({
		request: new Request(`${appOrigin}/mcp/@alice/pkg-a`, {
			headers: { Accept: 'text/html,application/xhtml+xml' },
		}),
		appOrigin,
	})!
	expect(htmlRes.status).toBe(200)
	expect(htmlRes.headers.get('Content-Type')).toContain('text/html')
	expect(await htmlRes.text()).toContain('@alice/pkg-a')

	// Unauthenticated MCP call gets 401 + non-empty JSON + package PRM WWW-Authenticate.
	const unauthRes = handlePackageMcpPreAuthRequest({
		request: new Request(`${appOrigin}/mcp/@alice/pkg-a`, {
			method: 'POST',
			headers: { Origin: 'https://gemini.google.com' },
		}),
		appOrigin,
	})!
	expect(unauthRes.status).toBe(401)
	expect(unauthRes.headers.get('WWW-Authenticate')).toContain(
		`resource_metadata="${appOrigin}/.well-known/oauth-protected-resource/mcp/@alice/pkg-a"`,
	)
	expect(unauthRes.headers.get('Access-Control-Expose-Headers')).toContain(
		'WWW-Authenticate',
	)
	await expect(unauthRes.json()).resolves.toMatchObject({
		error_description: expect.any(String),
	})

	// Syntactically invalid /mcp/@... path returns 404.
	const invalidMcpRes = handlePackageMcpPreAuthRequest({
		request: new Request(`${appOrigin}/mcp/@Bad/pkg`),
		appOrigin,
	})!
	expect(invalidMcpRes.status).toBe(404)
})

test('package-scoped authorize enforces org, package, permission, and mcpTools gates, blocks guest, and populates consent metadata', async () => {
	const h = await createPackageOAuthHarness()
	await h.seedPackage({
		id: 'pkg-acme-tools',
		orgId: h.acmeOrgId,
		name: '@acme/pkg-tools',
		sourceId: 'src-acme-tools',
		mcpTools: [
			{
				name: 'read_notes',
				title: 'Read Notes',
				description: 'Read notes in this package',
				handler: './src/read.ts',
				annotations: { readOnlyHint: true },
			},
		],
	})
	await h.seedPackage({
		id: 'pkg-no-tools',
		orgId: h.alicePersonId,
		name: '@alice/no-tools',
		sourceId: 'src-no-tools',
		mcpTools: [],
	})
	await h.seedPackage({
		id: 'pkg-no-manifest',
		orgId: h.alicePersonId,
		name: '@alice/no-manifest',
		sourceId: 'src-no-manifest',
		omitManifestSnapshot: true,
	})

	const pkgResourceWithOrg = `${appOrigin}/mcp/@acme/pkg-tools?org=acme&profile=retired`
	const canonicalPkgResource = `${appOrigin}/mcp/@acme/pkg-tools`

	// Signed-out load must not leak package tools or query package tables, and guest must be rejected.
	h.countingDb.reset()
	const signedOutUrl = h.buildAuthorizeUrl({ resource: pkgResourceWithOrg })
	const signedOutInfoRes = await handleAuthorizeInfo(
		new Request(signedOutUrl.toString()),
		h.env,
	)
	expect(signedOutInfoRes.status).toBe(200)
	const signedOutInfo = (await signedOutInfoRes.json()) as {
		ok: boolean
		packageScope?: {
			packageName: string
			resource: string
			tools: unknown
		}
	}
	expect(signedOutInfo.ok).toBe(true)
	expect(signedOutInfo.packageScope).toEqual({
		packageName: '@acme/pkg-tools',
		resource: canonicalPkgResource,
		tools: null,
	})
	expect(
		h.countingDb.statements.some((sql) => sql.includes('saved_packages')),
	).toBe(false)

	const guestForm = new FormData()
	guestForm.set('decision', 'guest')
	const guestResult = await decideOAuthAuthorization({
		request: new Request(signedOutUrl.toString(), { method: 'POST' }),
		env: h.env,
		authorizeUrl: signedOutUrl,
		formData: guestForm,
	})
	expect(guestResult.status).toBe(400)
	expect(guestResult.data).toMatchObject({
		ok: false,
		code: 'guest_not_allowed',
	})

	// Signed-in Alice sees declared MCP tools and canonicalized resource.
	const aliceCookie = await h.sessionCookieHeader(h.alicePersonId, h.aliceEmail)
	const aliceLoaded = await loadOAuthAuthorizeData(
		new Request(signedOutUrl.toString(), { headers: { Cookie: aliceCookie } }),
		h.env,
		signedOutUrl,
	)
	expect(aliceLoaded.data).toMatchObject({
		ok: true,
		selectedOrgSlug: 'acme',
		requiredOrgSlug: 'acme',
		packageScope: {
			packageName: '@acme/pkg-tools',
			resource: canonicalPkgResource,
			tools: [
				{
					name: 'read_notes',
					title: 'Read Notes',
					description: 'Read notes in this package',
					annotations: { readOnlyHint: true },
				},
			],
		},
	})

	// Fail-closed checks:
	// 1. Bob lacks `package:execute` on @acme/pkg-tools (only member role, no grant).
	const bobCookie = await h.sessionCookieHeader(h.bobPersonId, h.bobEmail)
	const bobLoad = await loadOAuthAuthorizeData(
		new Request(signedOutUrl.toString(), { headers: { Cookie: bobCookie } }),
		h.env,
		signedOutUrl,
	)
	expect(bobLoad.data).toMatchObject({
		ok: false,
		error: expect.stringContaining('package:execute'),
	})

	// 2. Non-existent org / inaccessible org.
	const badOrgUrl = h.buildAuthorizeUrl({
		resource: `${appOrigin}/mcp/@alice/no-tools?org=bob`,
	})
	const badOrgLoad = await loadOAuthAuthorizeData(
		new Request(badOrgUrl.toString(), { headers: { Cookie: aliceCookie } }),
		h.env,
		badOrgUrl,
	)
	expect(badOrgLoad.data).toMatchObject({ ok: false })

	// 3. Package missing kody.mcpTools.
	const noToolsUrl = h.buildAuthorizeUrl({
		resource: `${appOrigin}/mcp/@alice/no-tools`,
	})
	const noToolsLoad = await loadOAuthAuthorizeData(
		new Request(noToolsUrl.toString(), { headers: { Cookie: aliceCookie } }),
		h.env,
		noToolsUrl,
	)
	expect(noToolsLoad.data).toMatchObject({
		ok: false,
		error: expect.stringContaining('does not declare any MCP tools'),
	})

	// 4. Package missing published manifest snapshot.
	const noManifestUrl = h.buildAuthorizeUrl({
		resource: `${appOrigin}/mcp/@alice/no-manifest`,
	})
	const noManifestLoad = await loadOAuthAuthorizeData(
		new Request(noManifestUrl.toString(), { headers: { Cookie: aliceCookie } }),
		h.env,
		noManifestUrl,
	)
	expect(noManifestLoad.data).toMatchObject({
		ok: false,
		error: expect.stringContaining('published manifest'),
	})

	// 5. Malformed or foreign resource URI.
	for (const badResource of [
		'https://evil.example/mcp/@acme/pkg-tools',
		`${appOrigin}/api/packages`,
		`${appOrigin}/mcp/@Bad/pkg`,
	]) {
		const badResUrl = h.buildAuthorizeUrl({ resource: badResource })
		const badResLoad = await loadOAuthAuthorizeData(
			new Request(badResUrl.toString(), { headers: { Cookie: aliceCookie } }),
			h.env,
			badResUrl,
		)
		expect(badResLoad.data).toMatchObject({
			ok: false,
			error: expect.stringContaining('Unsupported or malformed'),
		})
	}
})

test('authorize, exchange, and refresh preserve immutable package binding and reject resource widening', async () => {
	const h = await createPackageOAuthHarness()
	await h.seedPackage({
		id: 'pkg-a-id',
		orgId: h.alicePersonId,
		name: '@alice/pkg-a',
		sourceId: 'src-pkg-a',
		mcpTools: [
			{
				name: 'tool_a',
				description: 'Tool A',
				handler: './src/a.ts',
			},
		],
	})
	await h.seedPackage({
		id: 'pkg-b-id',
		orgId: h.alicePersonId,
		name: '@alice/pkg-b',
		sourceId: 'src-pkg-b',
		mcpTools: [
			{
				name: 'tool_b',
				description: 'Tool B',
				handler: './src/b.ts',
			},
		],
	})

	const pkgAResource = `${appOrigin}/mcp/@alice/pkg-a`
	const pkgBResource = `${appOrigin}/mcp/@alice/pkg-b`
	const mcpResource = mcpOAuthResourceUri(appOrigin)

	// Mint package-scoped grant via ?org=alice&profile=old (stripped cleanly).
	const auth1 = await h.approveAndIssueCode({
		resource: `${pkgAResource}?org=alice&profile=old`,
	})
	// Check stored grant in OAUTH_KV has exact resource + immutable metadata.
	const [userIdFromCode, grantId] = auth1.code.split(':')
	const storedGrant = (await h.oauthKv.kv.get(
		`grant:${userIdFromCode}:${grantId}`,
		{ type: 'json' },
	)) as { resource?: string; metadata?: Record<string, unknown> }
	expect(storedGrant.resource).toBe(pkgAResource)
	expect(storedGrant.metadata).toMatchObject({
		orgId: h.alicePersonId,
		personId: h.alicePersonId,
		packageId: 'pkg-a-id',
		packageName: '@alice/pkg-a',
		packageResource: pkgAResource,
	})

	// Widening code exchange to /mcp or another package or malformed resource fails with invalid_target.
	const widenExchange = await h.exchangeCode({
		code: auth1.code,
		codeVerifier: auth1.pkce.verifier,
		resource: mcpResource,
	})
	expect(widenExchange.status).toBe(400)
	await expect(widenExchange.json()).resolves.toMatchObject({
		error: 'invalid_target',
	})

	const crossPkgExchange = await h.exchangeCode({
		code: auth1.code,
		codeVerifier: auth1.pkce.verifier,
		resource: pkgBResource,
	})
	expect(crossPkgExchange.status).toBe(400)
	await expect(crossPkgExchange.json()).resolves.toMatchObject({
		error: 'invalid_target',
	})

	const badExchange = await h.exchangeCode({
		code: auth1.code,
		codeVerifier: auth1.pkce.verifier,
		resource: `${appOrigin}/api`,
	})
	expect(badExchange.status).toBe(400)
	await expect(badExchange.json()).resolves.toMatchObject({
		error: 'invalid_target',
	})

	// Successful exchange with explicit package resource (with ?org= hint stripped).
	const tokenRes = await h.exchangeCode({
		code: auth1.code,
		codeVerifier: auth1.pkce.verifier,
		resource: `${pkgAResource}?org=alice`,
	})
	expect(tokenRes.status).toBe(200)
	const tokenBody = (await tokenRes.json()) as {
		access_token: string
		refresh_token: string
		resource: string
	}
	expect(tokenBody.resource).toBe(pkgAResource)

	const pkgHelpers = (await resolveOAuthHelpersForResource(
		h.env,
		pkgAResource,
	))!
	const unwrapped1 = await pkgHelpers.unwrapToken(tokenBody.access_token)
	expect(unwrapped1?.audience).toBe(pkgAResource)
	expect(readPackageGrantBinding(unwrapped1?.grant.props)).toEqual({
		orgId: h.alicePersonId,
		personId: h.alicePersonId,
		packageId: 'pkg-a-id',
		packageName: '@alice/pkg-a',
		packageResource: pkgAResource,
	})

	// Exchange with omitted `resource` after approving package resource still binds to pkg-a.
	const authOmittedExchange = await h.approveAndIssueCode({
		resource: pkgAResource,
	})
	const omittedExchangeRes = await h.exchangeCode({
		code: authOmittedExchange.code,
		codeVerifier: authOmittedExchange.pkce.verifier,
		resource: null,
	})
	expect(omittedExchangeRes.status).toBe(200)
	const omittedExchangeBody = (await omittedExchangeRes.json()) as {
		access_token: string
		refresh_token: string
		resource: string
	}
	expect(omittedExchangeBody.resource).toBe(pkgAResource)

	// Refresh attempting to widen to /mcp or pkg-b is rejected.
	const widenRefresh = await h.refreshToken({
		refreshToken: tokenBody.refresh_token,
		resource: mcpResource,
	})
	expect(widenRefresh.status).toBe(400)
	await expect(widenRefresh.json()).resolves.toMatchObject({
		error: 'invalid_target',
	})

	const crossPkgRefresh = await h.refreshToken({
		refreshToken: tokenBody.refresh_token,
		resource: pkgBResource,
	})
	expect(crossPkgRefresh.status).toBe(400)
	await expect(crossPkgRefresh.json()).resolves.toMatchObject({
		error: 'invalid_target',
	})

	// Valid refresh rotates tokens and keeps immutable package binding + audience.
	const rotatedRes = await h.refreshToken({
		refreshToken: tokenBody.refresh_token,
		resource: pkgAResource,
	})
	expect(rotatedRes.status).toBe(200)
	const rotatedBody = (await rotatedRes.json()) as {
		access_token: string
		refresh_token: string
		resource: string
	}
	expect(rotatedBody.resource).toBe(pkgAResource)
	const unwrapped2 = await pkgHelpers.unwrapToken(rotatedBody.access_token)
	expect(unwrapped2?.audience).toBe(pkgAResource)
	expect(readPackageGrantBinding(unwrapped2?.grant.props)).toEqual({
		orgId: h.alicePersonId,
		personId: h.alicePersonId,
		packageId: 'pkg-a-id',
		packageName: '@alice/pkg-a',
		packageResource: pkgAResource,
	})

	// Refresh-family replay of the old refresh token with a widened resource fails rather than returning snapshot.
	const replayWidened = await h.refreshToken({
		refreshToken: tokenBody.refresh_token,
		resource: mcpResource,
	})
	expect(replayWidened.status).toBe(400)
	await expect(replayWidened.json()).resolves.toMatchObject({
		error: 'invalid_target',
	})

	// Existing /mcp OAuth flow omitting `resource` continues to work without regression.
	const mcpAuth = await h.approveAndIssueCode({
		resource: undefined,
		formOrg: 'alice',
	})
	const mcpExchange = await h.exchangeCode({
		code: mcpAuth.code,
		codeVerifier: mcpAuth.pkce.verifier,
		resource: null,
	})
	expect(mcpExchange.status).toBe(200)
	const mcpExchangeBody = (await mcpExchange.json()) as {
		access_token: string
		resource: string
	}
	expect(mcpExchangeBody.resource).toBe(mcpResource)
})

test('silent OIDC (prompt=none) reuses matching package consent and blocks cross-resource/recreated reuse', async () => {
	const h = await createPackageOAuthHarness()
	await h.seedPackage({
		id: 'pkg-a-v1',
		orgId: h.alicePersonId,
		name: '@alice/pkg-a',
		sourceId: 'src-a-1',
		mcpTools: [
			{
				name: 'tool_a',
				description: 'Tool A',
				handler: './src/a.ts',
			},
		],
	})
	await h.seedPackage({
		id: 'pkg-b-1',
		orgId: h.alicePersonId,
		name: '@alice/pkg-b',
		sourceId: 'src-b-1',
		mcpTools: [
			{
				name: 'tool_b',
				description: 'Tool B',
				handler: './src/b.ts',
			},
		],
	})

	const pkgAResource = `${appOrigin}/mcp/@alice/pkg-a`
	const pkgBResource = `${appOrigin}/mcp/@alice/pkg-b`
	const cookie = await h.sessionCookieHeader(h.alicePersonId, h.aliceEmail)

	// Grant consent ONLY for pkg-a.
	await h.approveAndIssueCode({ resource: pkgAResource })

	const runSilent = async (resource?: string, org?: string) => {
		const url = h.buildAuthorizeUrl({ prompt: 'none', resource, org })
		const res = await tryHandleSilentOidcAuthorize(
			new Request(url.toString(), { headers: { Cookie: cookie } }),
			h.env,
		)
		if (!res) throw new Error('Expected redirect response from prompt=none')
		return new URL(res.headers.get('Location')!)
	}

	// Exact match succeeds silently.
	const matched = await runSilent(pkgAResource)
	expect(matched.searchParams.get('code')).toBeTruthy()
	expect(matched.searchParams.get('error')).toBeNull()

	// pkg-a consent must NOT silently authorize pkg-b or /mcp (explicit or omitted).
	expect((await runSilent(pkgBResource)).searchParams.get('error')).toBe(
		'consent_required',
	)
	expect(
		(await runSilent(mcpOAuthResourceUri(appOrigin), 'alice')).searchParams.get(
			'error',
		),
	).toBe('consent_required')
	expect((await runSilent(undefined, 'alice')).searchParams.get('error')).toBe(
		'consent_required',
	)

	// Replace pkg-a with a new packageId: silent consent for old packageId must NOT carry over.
	h.sqlite.prepare(`DELETE FROM saved_packages WHERE id = 'pkg-a-v1'`).run()
	await h.seedPackage({
		id: 'pkg-a-v2',
		orgId: h.alicePersonId,
		name: '@alice/pkg-a',
		sourceId: 'src-a-2',
		mcpTools: [
			{
				name: 'tool_a',
				description: 'Tool A v2',
				handler: './src/a.ts',
			},
		],
	})
	expect((await runSilent(pkgAResource)).searchParams.get('error')).toBe(
		'consent_required',
	)

	// Approve /mcp consent and verify it does NOT silently authorize pkg-b.
	await h.approveAndIssueCode({ resource: undefined, formOrg: 'alice' })
	expect(
		(await runSilent(undefined, 'alice')).searchParams.get('code'),
	).toBeTruthy()
	expect((await runSilent(pkgBResource)).searchParams.get('error')).toBe(
		'consent_required',
	)
})

test('strict non-escalation rejects package tokens on /mcp, Open API, /api/me, and other/replaced packages', async () => {
	const h = await createPackageOAuthHarness()
	await h.seedPackage({
		id: 'pkg-a-id',
		orgId: h.alicePersonId,
		name: '@alice/pkg-a',
		sourceId: 'src-a',
		mcpTools: [
			{ name: 'tool_a', description: 'Tool A', handler: './src/a.ts' },
		],
	})
	await h.seedPackage({
		id: 'pkg-b-id',
		orgId: h.alicePersonId,
		name: '@alice/pkg-b',
		sourceId: 'src-b',
		mcpTools: [
			{ name: 'tool_b', description: 'Tool B', handler: './src/b.ts' },
		],
	})

	// Serve CIMD metadata for the official CLI client_id so we can mint a real package
	// token using the CLI client_id too (proving CapabilityProxy & /v1/tokens/device still reject it).
	const cliClientId = `${appOrigin}${cliClientIdMetadataPath}`
	const fetchSpy = vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async (input) => {
			const url =
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.toString()
						: input.url
			if (url === cliClientId) {
				return Response.json(buildCliClientIdMetadataDocument(appOrigin), {
					headers: { 'Cache-Control': 'public, max-age=300' },
				})
			}
			throw new Error(`Unexpected external fetch in offline test: ${url}`)
		})

	try {
		const pkgAResource = `${appOrigin}/mcp/@alice/pkg-a`
		const pkgATarget = parsePackageMcpResourcePath('/mcp/@alice/pkg-a')!
		const pkgBTarget = parsePackageMcpResourcePath('/mcp/@alice/pkg-b')!

		// Mint package-A token using CLI clientId (worst-case privilege escalation test).
		const pkgAAuth = await h.approveAndIssueCode({
			clientId: cliClientId,
			redirectUri: cliOAuthCallbackUrl,
			resource: pkgAResource,
		})
		const pkgATokenRes = await h.exchangeCode({
			code: pkgAAuth.code,
			codeVerifier: pkgAAuth.pkce.verifier,
			clientId: cliClientId,
			redirectUri: cliOAuthCallbackUrl,
			resource: pkgAResource,
		})
		expect(pkgATokenRes.status).toBe(200)
		const pkgAToken = ((await pkgATokenRes.json()) as { access_token: string })
			.access_token

		// Mint full /mcp token.
		const mcpAuth = await h.approveAndIssueCode({
			resource: undefined,
			formOrg: 'alice',
		})
		const mcpTokenRes = await h.exchangeCode({
			code: mcpAuth.code,
			codeVerifier: mcpAuth.pkce.verifier,
			resource: null,
		})
		expect(mcpTokenRes.status).toBe(200)
		const mcpToken = ((await mcpTokenRes.json()) as { access_token: string })
			.access_token

		// 1. Package-A token rejected by /mcp (both via OAuthProvider.fetch and handleMcpRequest).
		const mcpViaProvider = await h.mcpProvider.fetch(
			new Request(`${appOrigin}/mcp`, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${pkgAToken}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
			}),
			h.env,
			h.ctx,
		)
		expect(mcpViaProvider.status).toBe(401)

		const mcpHelpers = (await resolveOAuthHelpersForResource(
			h.env,
			mcpOAuthResourceUri(appOrigin),
		))!
		const envWithHelpers = {
			...h.env,
			OAUTH_PROVIDER: mcpHelpers,
		} as unknown as Env
		const mcpDirect = await handleMcpRequest({
			request: new Request(`${appOrigin}/mcp`, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${pkgAToken}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
			}),
			env: envWithHelpers,
			ctx: h.ctx,
			fetchMcp: async () => new Response('should-not-run', { status: 200 }),
		})
		expect(mcpDirect.status).toBe(401)
		expect(mcpDirect.headers.get('WWW-Authenticate')).toContain('invalid_token')

		// 2. Package-A token (even with CLI client_id) rejected by Open API routes,
		// CapabilityProxy, and POST /v1/tokens/device.
		for (const [method, path, body] of [
			['POST', '/v1/execute', { code: 'export default () => 1' }],
			['GET', '/v1/capability-proxy/session', undefined],
			[
				'POST',
				'/v1/capability-proxy/call',
				{ path: ['kody', 'search'], args: [] },
			],
			['POST', '/v1/tokens/device', { lifetime: 'short' }],
		] as const) {
			const apiRes = await handleOpenApiRequest({
				request: new Request(`https://api.kody.test${path}`, {
					method,
					headers: {
						Authorization: `Bearer ${pkgAToken}`,
						...(body ? { 'Content-Type': 'application/json' } : {}),
					},
					...(body ? { body: JSON.stringify(body) } : {}),
				}),
				env: h.env,
				appOrigin,
				waitUntil: h.ctx.waitUntil.bind(h.ctx),
			})
			expect(apiRes.status).toBe(401)
		}

		// 3. Package-A token rejected by /api/me; /mcp token accepted by /api/me.
		const apiMePkg = await handleOAuthProtectedApiMe(
			new Request(`${appOrigin}/api/me`, {
				headers: { Authorization: `Bearer ${pkgAToken}` },
			}),
			h.env,
		)
		expect(apiMePkg.status).toBe(401)

		const apiMeMcp = await handleOAuthProtectedApiMe(
			new Request(`${appOrigin}/api/me`, {
				headers: { Authorization: `Bearer ${mcpToken}` },
			}),
			h.env,
		)
		expect(apiMeMcp.status).toBe(200)

		// 4. Package-A token rejected by /mcp/@alice/pkg-b.
		const crossPkgRes = await handlePackageMcpRequest({
			request: new Request(`${appOrigin}/mcp/@alice/pkg-b`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${pkgAToken}` },
			}),
			env: h.env,
			target: pkgBTarget,
		})
		expect(crossPkgRes.status).toBe(401)
		expect(crossPkgRes.headers.get('WWW-Authenticate')).toContain(
			'invalid_token',
		)

		// 5. /mcp token rejected by /mcp/@alice/pkg-a.
		const mcpOnPkgRes = await handlePackageMcpRequest({
			request: new Request(`${appOrigin}/mcp/@alice/pkg-a`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${mcpToken}` },
			}),
			env: h.env,
			target: pkgATarget,
		})
		expect(mcpOnPkgRes.status).toBe(401)
		expect(mcpOnPkgRes.headers.get('WWW-Authenticate')).toContain(
			'invalid_token',
		)

		// 6. Package-A token succeeds (200 tools/list) while pkg-a-id is live, then 401s when pkg-a is
		// deleted & recreated with a different packageId.
		const okList = await handlePackageMcpRequest({
			request: new Request(`${appOrigin}/mcp/@alice/pkg-a`, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${pkgAToken}`,
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/list',
					params: {},
				}),
			}),
			env: h.env,
			target: pkgATarget,
		})
		expect(okList.status).toBe(200)
		const okListBody = await okList.text()
		expect(okListBody).toContain('"tool_a"')

		h.sqlite.prepare(`DELETE FROM saved_packages WHERE id = 'pkg-a-id'`).run()
		await h.seedPackage({
			id: 'pkg-a-replacement',
			orgId: h.alicePersonId,
			name: '@alice/pkg-a',
			sourceId: 'src-a-replacement',
			mcpTools: [
				{ name: 'tool_a', description: 'New tool A', handler: './src/a.ts' },
			],
		})
		const stalePkgIdRes = await handlePackageMcpRequest({
			request: new Request(`${appOrigin}/mcp/@alice/pkg-a`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${pkgAToken}` },
			}),
			env: h.env,
			target: pkgATarget,
		})
		expect(stalePkgIdRes.status).toBe(401)
		expect(stalePkgIdRes.headers.get('WWW-Authenticate')).toContain(
			'invalid_token',
		)
	} finally {
		fetchSpy.mockRestore()
	}
})

test('package-scoped runtime gates enforce email/suspension/password/org/execute/deletion and grant revocation', async () => {
	const h = await createPackageOAuthHarness()
	await h.seedPackage({
		id: 'pkg-gated-id',
		orgId: h.acmeOrgId,
		name: '@acme/pkg-gated',
		sourceId: 'src-gated',
		mcpTools: [
			{ name: 'tool_g', description: 'Gated tool', handler: './src/g.ts' },
		],
	})
	const pkgResource = `${appOrigin}/mcp/@acme/pkg-gated`
	const target = parsePackageMcpResourcePath('/mcp/@acme/pkg-gated')!

	const auth = await h.approveAndIssueCode({
		resource: `${pkgResource}?org=acme`,
	})
	const tokenRes = await h.exchangeCode({
		code: auth.code,
		codeVerifier: auth.pkce.verifier,
		resource: pkgResource,
	})
	expect(tokenRes.status).toBe(200)
	const { access_token: token, refresh_token: rt } =
		(await tokenRes.json()) as {
			access_token: string
			refresh_token: string
		}

	const callPkg = () => {
		evictMcpAuthCache(token)
		return handlePackageMcpRequest({
			request: new Request(pkgResource, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/list',
					params: {},
				}),
			}),
			env: h.env,
			target,
		})
	}

	const okRes = await callPkg()
	expect(okRes.status).toBe(200)
	expect(await okRes.text()).toContain('"tool_g"')

	// Unverified email -> 403.
	h.sqlite
		.prepare(
			`UPDATE users SET email_verified_at = NULL WHERE stable_user_id = ?`,
		)
		.run(h.alicePersonId)
	expect((await callPkg()).status).toBe(403)
	h.sqlite
		.prepare(
			`UPDATE users SET email_verified_at = '2026-01-01T00:00:00.000Z' WHERE stable_user_id = ?`,
		)
		.run(h.alicePersonId)

	// Suspended -> 403.
	h.sqlite
		.prepare(
			`UPDATE users SET suspended_at = '2026-01-02T00:00:00.000Z' WHERE stable_user_id = ?`,
		)
		.run(h.alicePersonId)
	expect((await callPkg()).status).toBe(403)
	h.sqlite
		.prepare(`UPDATE users SET suspended_at = NULL WHERE stable_user_id = ?`)
		.run(h.alicePersonId)

	// Account deleting -> fails closed (403 email/account gate from buildMcpAuthContextCached).
	h.sqlite
		.prepare(
			`UPDATE users SET deleting_at = '2026-01-02T00:00:00.000Z' WHERE stable_user_id = ?`,
		)
		.run(h.alicePersonId)
	expect((await callPkg()).status).toBe(403)
	h.sqlite
		.prepare(`UPDATE users SET deleting_at = NULL WHERE stable_user_id = ?`)
		.run(h.alicePersonId)

	// Live org role downgrade (owner -> member without package:execute) -> 403.
	h.sqlite
		.prepare(
			`UPDATE org_memberships SET role = 'member' WHERE user_id = ? AND org_id = ?`,
		)
		.run(h.alicePersonId, h.acmeOrgId)
	expect((await callPkg()).status).toBe(403)

	// Removed org membership -> 401.
	h.sqlite
		.prepare(
			`UPDATE org_memberships SET deleted_at = '2026-01-02T00:00:00.000Z' WHERE user_id = ? AND org_id = ?`,
		)
		.run(h.alicePersonId, h.acmeOrgId)
	expect((await callPkg()).status).toBe(401)
	h.sqlite
		.prepare(
			`UPDATE org_memberships SET role = 'owner', deleted_at = NULL WHERE user_id = ? AND org_id = ?`,
		)
		.run(h.alicePersonId, h.acmeOrgId)

	// Password changed after token issuance -> 401.
	h.sqlite
		.prepare(
			`UPDATE users SET password_changed_at = ? WHERE stable_user_id = ?`,
		)
		.run(new Date(Date.now() + 60_000).toISOString(), h.alicePersonId)
	expect((await callPkg()).status).toBe(401)
	h.sqlite
		.prepare(
			`UPDATE users SET password_changed_at = NULL WHERE stable_user_id = ?`,
		)
		.run(h.alicePersonId)

	// Grant revocation paths revoke package-scoped grants cleanly:
	// (a) org offboarding (`revokeOAuthGrantsForOrg`)
	const pkgHelpers = (await resolveOAuthHelpersForResource(h.env, pkgResource))!
	await expect(
		revokeOAuthGrantsForOrg({
			helpers: pkgHelpers,
			memberUserId: h.alicePersonId,
			orgId: ownerIdFromStored(h.acmeOrgId),
		}),
	).resolves.toBe(1)
	const refreshAfterOrgRevoke = await h.refreshToken({
		refreshToken: rt,
		resource: pkgResource,
	})
	expect(refreshAfterOrgRevoke.status).toBe(400)

	// (b) applyPasswordChange revokes package-scoped grant
	const auth2 = await h.approveAndIssueCode({
		resource: `${pkgResource}?org=acme`,
	})
	const tok2 = (await (
		await h.exchangeCode({
			code: auth2.code,
			codeVerifier: auth2.pkce.verifier,
			resource: pkgResource,
		})
	).json()) as { access_token: string; refresh_token: string }
	const pwResult = await applyPasswordChange({
		db: createDb(h.env.APP_DB),
		d1: h.env.APP_DB,
		helpers: pkgHelpers,
		userId: 1,
		stableUserId: ownerIdFromStored(h.alicePersonId),
		password: 'new-strong-password-123!',
	})
	expect(pwResult.ok).toBe(true)
	expect(
		(
			await h.refreshToken({
				refreshToken: tok2.refresh_token,
				resource: pkgResource,
			})
		).status,
	).toBe(400)

	// (c) account deletion best-effort & explicit user revoke
	h.sqlite
		.prepare(
			`UPDATE users SET password_changed_at = NULL WHERE stable_user_id = ?`,
		)
		.run(h.alicePersonId)
	await h.approveAndIssueCode({ resource: `${pkgResource}?org=acme` })
	const warnings: Array<string> = []
	await expect(
		revokeAllOAuthGrantsBestEffort({
			helpers: pkgHelpers,
			userId: h.alicePersonId,
			warnings,
		}),
	).resolves.toBe(1)
	expect(warnings).toEqual([])

	const auth4 = await h.approveAndIssueCode({
		resource: `${pkgResource}?org=acme`,
	})
	const [, grant4Id] = auth4.code.split(':')
	await revokeOAuthGrant(pkgHelpers, grant4Id!, h.alicePersonId)
	expect(
		await h.oauthKv.kv.get(`grant:${h.alicePersonId}:${grant4Id}`),
	).toBeNull()
})
