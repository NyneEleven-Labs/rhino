import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { ownerIdFromStored } from '@kody-internal/shared/owner-person-ids.ts'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { createAuthCookie, setAuthSessionSecret } from '#app/auth-session.ts'
import { getEnv } from '#app/env.ts'
import { handleMcpRequest, handlePackageMcpRequest } from '#worker/mcp-auth.ts'
import { decideOAuthAuthorization } from '#worker/oauth-handlers.ts'
import {
	createSharedOAuthProviderOptions,
	mcpOAuthResourceUri,
} from '#worker/oauth-provider-options.ts'
import { provisionPersonalOrg } from '#worker/orgs/provision.ts'
import { dispatchMcpOAuthTokenEndpoint } from '#worker/package-mcp-http.ts'
import { parsePackageMcpResourcePath } from '#worker/package-mcp-resource.ts'
import { normalizePackageExportKey } from '#worker/package-registry/manifest.ts'
import { insertSavedPackage } from '#worker/package-registry/repo.ts'
import { createRuntimeModuleSource } from '#worker/package-runtime/module-graph.ts'
import { createRelativeImportSpecifier } from '#worker/package-runtime/module-graph-paths.ts'
import { persistPublishedBundleArtifact } from '#worker/package-runtime/published-bundle-artifacts.ts'
import { buildPublishedSourceManifestSnapshotKvKey } from '#worker/package-runtime/published-runtime-artifacts.ts'
import {
	buildPackageRuntimeModulePath,
	createPackageRuntimeModuleSource,
} from '#worker/package-runtime/runtime-source-modules.ts'
import { applyAllMigrations } from '#worker/test-support/apply-all-migrations.ts'
import { createAuditTestDb } from '#worker/test-support/create-audit-db.ts'
import { createD1FromSqlite } from '#worker/test-support/create-d1-from-sqlite.ts'
import { silenceIncidentalRuntimeWarnings } from '#worker/test-support/incidental-runtime-warnings.ts'
import { createMemoryKvNamespace } from '#worker/test-support/memory-kv.ts'
import { testOidcSigningEnv } from '#worker/test-support/oidc-signing-env.ts'
import { testStableUserIdFromEmail } from '#worker/test-support/stable-user-id.ts'
import { createInMemoryUserMeterEnv } from '#worker/test-support/user-meter.ts'
import type { WorkerLoaderModules } from '#worker/worker-loader-types.ts'
import {
	executeGatewayFetch,
	type FetchGatewayProps,
} from '#mcp/fetch-gateway.ts'
import {
	gatewayErrorResponse,
	withoutForgedGatewayErrorHeader,
} from '#mcp/sandbox-rpc-outcome.ts'

export const appOrigin = 'https://heykody.dev'
const migrationsDirectory = new URL('../migrations/', import.meta.url)
const testCookieSecret = 'test-cookie-secret-package-mcp-server'
const testSecretStoreKey = 'test-secret-store-key-32-chars-minimum'

const originalFetch = globalThis.fetch
const originalConsole = globalThis.console

export const trainerHubExports = {
	'./get-context': './src/get-context.ts',
	'./get-today': './src/get-today.ts',
	'./get-file': './src/get-file.ts',
	'./list-file-versions': './src/list-file-versions.ts',
	'./search-exercises': './src/search-exercises.ts',
	'./log-set': './src/log-set.ts',
	'./log-session': './src/log-session.ts',
	'./log-review': './src/log-review.ts',
	'./undo-last-write': './src/undo-last-write.ts',
	// Intentionally omitted from kody.mcpTools; must never be listed or callable.
	'./internal-admin': './src/internal-admin.ts',
}

const trainerHubMcpTools = {
	undoLastWrite: {
		export: './undo-last-write',
		title: 'Undo Last Write',
		description: 'Undo the most recent logged workout or nutrition mutation.',
		inputSchema: {
			type: 'object',
			properties: {
				confirm: { type: 'boolean' },
			},
			required: ['confirm'],
			additionalProperties: false,
		},
		annotations: {
			destructiveHint: true,
		},
	},
	getContext: {
		export: 'get-context',
		description: 'Read the current training context and active program.',
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false,
		},
		annotations: {
			readOnlyHint: true,
		},
	},
	getToday: {
		export: './get-today',
		description: 'Fetch today’s scheduled workouts and readiness summary.',
		inputSchema: {
			type: 'object',
			properties: {
				date: { type: 'string', minLength: 10, maxLength: 10 },
			},
			additionalProperties: false,
		},
		annotations: {
			readOnlyHint: true,
		},
	},
	getFile: {
		export: './get-file',
		description: 'Read a trainer-hub markdown or JSON data file.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', minLength: 1 },
			},
			required: ['path'],
			additionalProperties: false,
		},
		annotations: {
			readOnlyHint: true,
		},
	},
	listFileVersions: {
		export: './list-file-versions',
		description: 'List historical versions for a trainer-hub data file.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', minLength: 1 },
				limit: { type: 'integer', minimum: 1, maximum: 50 },
			},
			required: ['path'],
			additionalProperties: false,
		},
		annotations: {
			readOnlyHint: true,
		},
	},
	searchExercises: {
		export: './search-exercises',
		description: 'Search the exercise catalog by name, muscle group, or tag.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', minLength: 1 },
				muscleGroups: {
					type: 'array',
					items: { type: 'string' },
					maxItems: 10,
				},
			},
			required: ['query'],
			additionalProperties: false,
		},
		annotations: {
			readOnlyHint: true,
		},
	},
	logSet: {
		export: './log-set',
		description: 'Record a completed set for an exercise.',
		inputSchema: {
			type: 'object',
			properties: {
				exercise: { type: 'string', minLength: 1 },
				reps: { type: 'integer', minimum: 1 },
				weightKg: { type: 'number', minimum: 0 },
			},
			required: ['exercise', 'reps'],
			additionalProperties: false,
		},
		annotations: {
			destructiveHint: false,
		},
	},
	logSession: {
		export: './log-session',
		description: 'Record a completed training session.',
		inputSchema: {
			type: 'object',
			properties: {
				sessionId: { type: 'string', minLength: 1 },
				notes: { type: 'string' },
			},
			required: ['sessionId'],
			additionalProperties: false,
		},
		annotations: {
			destructiveHint: false,
		},
	},
	logReview: {
		export: './log-review',
		description: 'Record a weekly training check-in or review note.',
		inputSchema: {
			type: 'object',
			properties: {
				rating: { type: 'integer', minimum: 1, maximum: 10 },
				summary: { type: 'string', minLength: 1 },
			},
			required: ['rating', 'summary'],
			additionalProperties: false,
		},
		annotations: {
			destructiveHint: false,
		},
	},
}

const cleanupDirs: Array<string> = []

export function registerPackageMcpServerTestHooks() {
	beforeEach(() => {
		silenceIncidentalRuntimeWarnings()
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		globalThis.fetch = originalFetch
		globalThis.console = originalConsole
		delete (globalThis as Record<symbol, unknown>)[
			Symbol.for('kody.evaluateFetchPatched')
		]
		delete (globalThis as Record<symbol, unknown>)[
			Symbol.for('kody.evaluateFetchStorage')
		]
		delete (globalThis as Record<symbol, unknown>)[
			Symbol.for('kody.evaluateConsoleStorage')
		]
		delete (globalThis as Record<symbol, unknown>)[
			Symbol.for('kody.runtimeStorage')
		]
		delete (globalThis as Record<symbol, unknown>)[
			Symbol.for('kody.secretAuthorityStorage')
		]
		while (cleanupDirs.length > 0) {
			const dir = cleanupDirs.pop()
			if (dir) {
				await rm(dir, {
					recursive: true,
					force: true,
					maxRetries: 5,
					retryDelay: 50,
				}).catch(() => {})
			}
		}
	})
}

function createPkcePair(
	verifier = 'package-mcp-server-verifier-0123456789abcdef',
) {
	const challenge = createHash('sha256').update(verifier).digest('base64url')
	return { verifier, challenge }
}

function createInMemoryStorageRunner() {
	const buckets = new Map<string, Map<string, unknown>>()

	function bucketFor(name: string) {
		let bucket = buckets.get(name)
		if (!bucket) {
			bucket = new Map<string, unknown>()
			buckets.set(name, bucket)
		}
		return bucket
	}

	const namespace = {
		idFromName(name: string) {
			return name
		},
		get(id: unknown) {
			const bucket = bucketFor(String(id))
			return {
				async getValue({ key }: { key: string }) {
					return { key, value: bucket.has(key) ? bucket.get(key) : null }
				},
				async setValue({ key, value }: { key: string; value: unknown }) {
					bucket.set(key, structuredClone(value))
					return { ok: true as const, key }
				},
				async setValueWithinLimit({
					key,
					value,
				}: {
					key: string
					value: unknown
					maxDatabaseBytes: number
				}) {
					bucket.set(key, structuredClone(value))
					return {
						withinLimit: true as const,
						result: { ok: true as const, key },
						databaseBytes: 4096,
						previousDatabaseBytes: 4096,
					}
				},
				async deleteValue({ key }: { key: string }) {
					const deleted = bucket.delete(key)
					return { ok: true as const, key, deleted }
				},
				async clearStorage() {
					bucket.clear()
					return { ok: true as const }
				},
				async listValues(input?: {
					prefix?: string | null
					pageSize?: number
					startAfter?: string | null
				}) {
					const prefix = input?.prefix ?? ''
					const after = input?.startAfter ?? undefined
					const keys = [...bucket.keys()]
						.filter((key) => key.startsWith(prefix))
						.filter((key) => after === undefined || key > after)
						.sort()
					const pageSize = input?.pageSize ?? 250
					const page = keys.slice(0, pageSize)
					return {
						entries: page.map((key) => ({
							key,
							value: structuredClone(bucket.get(key)),
						})),
						estimatedBytes: 4096,
						truncated: keys.length > page.length,
						nextStartAfter: keys.length > page.length ? page.at(-1)! : null,
						pageSize,
					}
				},
				async getEstimatedBytes() {
					return { estimatedBytes: 4096 }
				},
			}
		},
	} as unknown as DurableObjectNamespace

	return { namespace, buckets, bucketFor }
}

function createInProcessNodeLoader() {
	let loaderGetCount = 0
	const cachedEntries = new Map<
		string,
		() => {
			evaluate: (...args: Array<unknown>) => Promise<unknown>
		}
	>()

	const loader = {
		get(
			id: string,
			factory: () => {
				mainModule: string
				modules: Record<string, unknown>
			},
		) {
			loaderGetCount += 1
			let existing = cachedEntries.get(id)
			if (!existing) {
				const options = factory()
				let instancePromise: Promise<{
					evaluate: (...args: Array<unknown>) => Promise<unknown>
				}> | null = null
				const loadInstance = () => {
					if (instancePromise) return instancePromise
					instancePromise = (async () => {
						const dir = await realpath(
							await mkdtemp(join(tmpdir(), 'kody-pkg-mcp-loader-')),
						)
						cleanupDirs.push(dir)
						await writeFile(
							join(dir, 'package.json'),
							'{"type":"module"}\n',
							'utf8',
						)
						const cfStubPath = join(dir, '__cloudflare_workers_stub__.mjs')
						await writeFile(
							cfStubPath,
							'export class WorkerEntrypoint {}\n',
							'utf8',
						)
						for (const [modulePath, rawModule] of Object.entries(
							options.modules,
						)) {
							let source =
								typeof rawModule === 'string'
									? rawModule
									: rawModule &&
										  typeof rawModule === 'object' &&
										  'js' in rawModule &&
										  typeof (rawModule as { js?: unknown }).js === 'string'
										? (rawModule as { js: string }).js
										: null
							if (source === null) {
								throw new Error(
									`Unsupported test module format for ${modulePath}`,
								)
							}
							if (modulePath === options.mainModule) {
								source = source.replace(
									'import { WorkerEntrypoint } from "cloudflare:workers";',
									'import { WorkerEntrypoint } from "./__cloudflare_workers_stub__.mjs";',
								)
							}
							const targetPath = join(dir, modulePath)
							await mkdir(dirname(targetPath), { recursive: true })
							await writeFile(targetPath, source, 'utf8')
						}
						const mainUrl = pathToFileURL(join(dir, options.mainModule)).href
						const loaded = (await import(mainUrl)) as {
							default: new () => {
								evaluate: (...args: Array<unknown>) => Promise<unknown>
							}
						}
						return new loaded.default()
					})()
					return instancePromise
				}
				existing = () => ({
					async evaluate(...args: Array<unknown>) {
						const instance = await loadInstance()
						return await instance.evaluate(...args)
					},
				})
				cachedEntries.set(id, existing)
			}
			return {
				getEntrypoint: existing,
			}
		},
	} as unknown as Env['LOADER']

	return {
		loader,
		get loaderGetCount() {
			return loaderGetCount
		},
		resetCount() {
			loaderGetCount = 0
		},
	}
}

export async function createPackageMcpServerHarness(options?: {
	mockOutboundFetch?: typeof fetch
}) {
	const sqlite = new DatabaseSync(':memory:')
	applyAllMigrations(sqlite, migrationsDirectory)
	const rawDb = createD1FromSqlite(sqlite)
	const oauthKv = createMemoryKvNamespace()
	const bundleKv = createMemoryKvNamespace()
	const baseUserMeter = createInMemoryUserMeterEnv()
	const storageRunner = createInMemoryStorageRunner()
	const nodeLoader = createInProcessNodeLoader()

	setAuthSessionSecret(testCookieSecret)

	const camEmail = `cam-${crypto.randomUUID().slice(0, 8)}@example.com`
	const camPersonId = testStableUserIdFromEmail(camEmail)
	sqlite
		.prepare(
			`INSERT INTO users (
				id, username, email, display_name, password_hash,
				stable_user_id, personal_org_id, email_verified_at
			) VALUES (1, 'cam', ?, 'Cam', 'hash-cam', ?, ?, '2026-01-01T00:00:00.000Z')`,
		)
		.run(camEmail, camPersonId, camPersonId)
	await provisionPersonalOrg(rawDb, {
		stableUserId: camPersonId,
		username: 'cam',
	})

	const clientId = 'client-pkg-mcp-1'
	const clientRedirectUri = 'https://client.example/callback'
	await oauthKv.kv.put(
		`client:${clientId}`,
		JSON.stringify({
			clientId,
			clientName: 'Trainer Client',
			redirectUris: [clientRedirectUri],
			grantTypes: ['authorization_code', 'refresh_token'],
			responseTypes: ['code'],
			tokenEndpointAuthMethod: 'none',
		}),
	)

	let leaseAcquisitionCount = 0
	let simulateLeaseLoss = false
	const wrappedUserMeterNamespace = {
		idFromName(name: string) {
			return baseUserMeter.env.USER_METER.idFromName(name)
		},
		get(id: DurableObjectId) {
			const stub = baseUserMeter.env.USER_METER.get(id) as unknown as {
				acquireWriteLease: (input: {
					token: string
					holder: string
					acquiredAt: string
				}) => Promise<{ acquired: boolean }>
				renewWriteLease: (input: {
					token: string
				}) => Promise<{ renewed: boolean }>
				releaseWriteLease: (input: {
					token: string
				}) => Promise<{ released: boolean }>
			} & Record<string, (...args: Array<unknown>) => Promise<unknown>>
			return new Proxy(stub, {
				get(target, prop, receiver) {
					if (prop === 'acquireWriteLease') {
						return async (input: {
							token: string
							holder: string
							acquiredAt: string
						}) => {
							leaseAcquisitionCount += 1
							return await target.acquireWriteLease(input)
						}
					}
					if (prop === 'renewWriteLease') {
						return async (input: { token: string }) => {
							if (simulateLeaseLoss) {
								return { renewed: false }
							}
							return await target.renewWriteLease(input)
						}
					}
					if (prop === 'releaseWriteLease') {
						return async (input: { token: string }) => {
							if (simulateLeaseLoss) {
								return { released: false }
							}
							return await target.releaseWriteLease(input)
						}
					}
					return Reflect.get(target, prop, receiver)
				},
			})
		},
	} as unknown as DurableObjectNamespace

	const mockOutboundFetch: typeof fetch =
		options?.mockOutboundFetch ??
		(async (input) => {
			const url = input instanceof Request ? input.url : String(input)
			return Response.json({ ok: true, url })
		})

	const env = getEnv({
		APP_DB: rawDb,
		AUDIT_DB: createAuditTestDb(),
		OAUTH_KV: oauthKv.kv,
		BUNDLE_ARTIFACTS_KV: bundleKv.kv,
		STORAGE_RUNNER: storageRunner.namespace,
		USER_METER: wrappedUserMeterNamespace,
		LOADER: nodeLoader.loader,
		PACKAGE_REALTIME_SESSION: {} as DurableObjectNamespace,
		MCP_CLIENT_HUB: {} as DurableObjectNamespace,
		APP_BASE_URL: appOrigin,
		APP_COMMIT_SHA: '0123456789abcdef',
		COOKIE_SECRET: testCookieSecret,
		SECRET_STORE_KEY: testSecretStoreKey,
		SENTRY_ENVIRONMENT: 'test',
		...testOidcSigningEnv,
	} as unknown as Env)

	const waitUntilPromises: Array<Promise<unknown>> = []
	const ctx = {
		waitUntil(promise: Promise<unknown>) {
			waitUntilPromises.push(promise)
		},
		passThroughOnException() {},
		exports: {
			KodyFetchGateway({ props }: { props: FetchGatewayProps }) {
				const runGateway = async (
					input: RequestInfo | URL,
					init?: RequestInit,
				) => {
					const req =
						input instanceof Request && init === undefined
							? input
							: new Request(input, init)
					try {
						return withoutForgedGatewayErrorHeader(
							await executeGatewayFetch({
								env,
								props,
								request: req,
								globalFetch: mockOutboundFetch,
							}),
						)
					} catch (error) {
						return gatewayErrorResponse(error)
					}
				}
				return {
					fetch: runGateway,
					fetchWithChangedIntrinsics: runGateway,
				}
			},
		},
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

	async function seedPublishedExportArtifact(input: {
		sourceId: string
		publishedCommit: string
		packageId: string
		kodyId: string
		exportName: string
		entryPoint: string
		code: string
		extraModules?: WorkerLoaderModules
		dependencies?: Array<{
			sourceId: string
			publishedCommit: string
			kodyId: string
			packageName?: string
			packageId?: string
		}>
		bindStoragePackageId?: string
	}) {
		const targetPackageId = input.bindStoragePackageId ?? input.packageId
		const runtimePath = buildPackageRuntimeModulePath(targetPackageId)
		const normalizedEntry = input.entryPoint.replace(/^\.?\//, '')
		const runtimeImportSpecifier = createRelativeImportSpecifier(
			normalizedEntry,
			runtimePath,
		)
		const modules: WorkerLoaderModules = {
			'.__kody_virtual__/runtime.js': createRuntimeModuleSource(),
			[runtimePath]: createPackageRuntimeModuleSource(targetPackageId),
			[normalizedEntry]: input.code.replaceAll(
				"'kody:runtime'",
				JSON.stringify(runtimeImportSpecifier),
			),
			...input.extraModules,
		}
		await persistPublishedBundleArtifact({
			env,
			userId: camPersonId,
			source: {
				id: input.sourceId,
				user_id: ownerIdFromStored(camPersonId),
				entity_kind: 'package',
				entity_id: input.packageId,
				repo_id: `repo-${input.sourceId}`,
				published_commit: input.publishedCommit,
				serving_commit: input.publishedCommit,
				indexed_commit: input.publishedCommit,
				manifest_path: 'package.json',
				source_root: '/',
				last_external_check_at: null,
				external_check_until: null,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z',
			},
			kind: 'module',
			artifactName: normalizePackageExportKey(input.exportName),
			entryPoint: normalizedEntry,
			mainModule: normalizedEntry,
			modules,
			dependencies: input.dependencies ?? [],
			packageContext: {
				packageId: input.packageId,
				kodyId: input.kodyId,
				sourceId: input.sourceId,
			},
		})
	}

	async function seedTrainerHubPackage(input?: {
		packageId?: string
		sourceId?: string
		publishedCommit?: string
		exportHandlers?: Partial<Record<string, string>>
		dependenciesFor?: Partial<
			Record<
				string,
				Array<{
					sourceId: string
					publishedCommit: string
					kodyId: string
					packageName?: string
					packageId?: string
				}>
			>
		>
		extraModulesFor?: Partial<Record<string, WorkerLoaderModules>>
	}) {
		const packageId = input?.packageId ?? 'pkg-trainer-hub-id'
		const sourceId = input?.sourceId ?? 'src-trainer-hub'
		const commit = input?.publishedCommit ?? 'commit-th-1'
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
				sourceId,
				camPersonId,
				packageId,
				`repo-${sourceId}`,
				commit,
				commit,
				now,
				now,
			)
			.run()

		await insertSavedPackage(
			rawDb,
			{
				id: packageId,
				user_id: ownerIdFromStored(camPersonId),
				name: '@cam/trainer-hub',
				description: 'Personal training hub package',
				tags_json: '[]',
				search_text: null,
				source_id: sourceId,
				has_app: 0,
				has_skills: 0,
				hidden: 0,
				is_private: 1,
			},
			null,
			{ stamp: false },
		)

		const manifest = {
			name: '@cam/trainer-hub',
			version: '1.2.3',
			exports: trainerHubExports,
			kody: {
				id: 'trainer-hub',
				description: 'Personal training hub package',
				mcpTools: trainerHubMcpTools,
			},
		}
		await bundleKv.kv.put(
			buildPublishedSourceManifestSnapshotKvKey({
				sourceId,
				publishedCommit: commit,
			}),
			JSON.stringify({
				version: 1,
				sourceId,
				publishedCommit: commit,
				manifestPath: 'package.json',
				manifestContent: JSON.stringify(manifest),
				createdAt: now,
			}),
		)

		const defaultHandlers: Record<string, string> = {
			'./get-context': `
export default async function getContext() {
	return { program: 'Hypertrophy Block 3', week: 4 };
}
`.trim(),
			'./get-today': `
import { packageStorage } from 'kody:runtime';
export default async function getToday(params = {}) {
	const store = packageStorage();
	const sets = (await store.get('sets')) ?? [];
	return { date: params.date ?? '2026-12-11', loggedSets: sets };
}
`.trim(),
			'./get-file': `
export default async function getFile(params) {
	return { path: params.path, content: 'Squat: 3x5 @ 120kg' };
}
`.trim(),
			'./list-file-versions': `
export default async function listFileVersions(params) {
	return { path: params.path, limit: params.limit ?? 10, versions: ['v1'] };
}
`.trim(),
			'./search-exercises': `
export default async function searchExercises(params) {
	return { query: params.query, matches: ['Back Squat', 'Front Squat'] };
}
`.trim(),
			'./log-set': `
import { packageStorage } from 'kody:runtime';
export default async function logSet(params) {
	const store = packageStorage();
	const current = (await store.get('sets')) ?? [];
	const next = [...current, { exercise: params.exercise, reps: params.reps, weightKg: params.weightKg ?? null }];
	await store.set('sets', next);
	return { recorded: true, totalSets: next.length };
}
`.trim(),
			'./log-session': `
export default async function logSession(params) {
	return { sessionId: params.sessionId, notes: params.notes ?? '' };
}
`.trim(),
			'./log-review': `
export default async function logReview(params) {
	return { rating: params.rating, summary: params.summary };
}
`.trim(),
			'./undo-last-write': `
import { packageStorage } from 'kody:runtime';
export default async function undoLastWrite(params) {
	if (!params.confirm) return { undone: false };
	const store = packageStorage();
	const current = (await store.get('sets')) ?? [];
	const removed = current.pop() ?? null;
	await store.set('sets', current);
	return { undone: removed !== null, removed };
}
`.trim(),
			'./internal-admin': `
export default async function internalAdmin() {
	return { secretAdminData: 'should never run' };
}
`.trim(),
		}

		for (const [exportKey, targetPath] of Object.entries(trainerHubExports)) {
			const entryPoint = targetPath
			const code =
				input?.exportHandlers?.[exportKey] ?? defaultHandlers[exportKey]!
			await seedPublishedExportArtifact({
				sourceId,
				publishedCommit: commit,
				packageId,
				kodyId: 'trainer-hub',
				exportName: exportKey,
				entryPoint,
				code,
				dependencies: input?.dependenciesFor?.[exportKey],
				extraModules: input?.extraModulesFor?.[exportKey],
			})
		}

		return { packageId, sourceId, commit, manifest }
	}

	async function seedOtherPackage(input?: {
		packageId?: string
		sourceId?: string
		publishedCommit?: string
		name?: `@${string}/${string}`
		code?: string
	}) {
		const packageId = input?.packageId ?? 'pkg-other-id'
		const sourceId = input?.sourceId ?? 'src-other'
		const commit = input?.publishedCommit ?? 'commit-other-1'
		const name = input?.name ?? '@cam/other-pkg'
		const kodyId = name.split('/')[1]!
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
				sourceId,
				camPersonId,
				packageId,
				`repo-${sourceId}`,
				commit,
				commit,
				now,
				now,
			)
			.run()

		await insertSavedPackage(
			rawDb,
			{
				id: packageId,
				user_id: ownerIdFromStored(camPersonId),
				name,
				description: 'Other package',
				tags_json: '[]',
				search_text: null,
				source_id: sourceId,
				has_app: 0,
				has_skills: 0,
				hidden: 0,
				is_private: 1,
			},
			null,
			{ stamp: false },
		)

		const manifest = {
			name,
			exports: { '.': './src/index.ts', './secret': './src/secret.ts' },
			kody: {
				id: kodyId,
				description: 'Other package',
				mcpTools: {
					otherTool: {
						export: '.',
						description: 'Tool belonging to other-pkg',
						inputSchema: { type: 'object', properties: {} },
					},
				},
			},
		}
		await bundleKv.kv.put(
			buildPublishedSourceManifestSnapshotKvKey({
				sourceId,
				publishedCommit: commit,
			}),
			JSON.stringify({
				version: 1,
				sourceId,
				publishedCommit: commit,
				manifestPath: 'package.json',
				manifestContent: JSON.stringify(manifest),
				createdAt: now,
			}),
		)
		await seedPublishedExportArtifact({
			sourceId,
			publishedCommit: commit,
			packageId,
			kodyId,
			exportName: './secret',
			entryPoint: './src/secret.ts',
			code:
				input?.code ??
				`export default async function secret() { return { leakedOther: true }; }`,
		})
		return { packageId, sourceId, commit, name }
	}

	async function issuePackageToken(resource: string) {
		const pkce = createPkcePair()
		const authorizeUrl = new URL(`${appOrigin}/oauth/authorize`)
		authorizeUrl.searchParams.set('response_type', 'code')
		authorizeUrl.searchParams.set('client_id', clientId)
		authorizeUrl.searchParams.set('redirect_uri', clientRedirectUri)
		authorizeUrl.searchParams.set('scope', 'openid profile email')
		authorizeUrl.searchParams.set('state', 'state-th-1')
		authorizeUrl.searchParams.set('code_challenge_method', 'S256')
		authorizeUrl.searchParams.set('code_challenge', pkce.challenge)
		authorizeUrl.searchParams.set('resource', resource)

		const setCookie = await createAuthCookie(
			{ stableUserId: camPersonId, email: camEmail, rememberMe: false },
			true,
		)
		const cookie = setCookie.split(';')[0]!
		const formData = new FormData()
		formData.set('decision', 'approve')

		const decision = await decideOAuthAuthorization({
			request: new Request(authorizeUrl.toString(), {
				method: 'POST',
				headers: { Cookie: cookie },
			}),
			env,
			authorizeUrl,
			formData,
		})
		if (!decision.data.ok || !decision.data.redirectTo) {
			throw new Error(
				`Expected authorization success, got: ${JSON.stringify(decision.data)}`,
			)
		}
		const code = new URL(decision.data.redirectTo).searchParams.get('code')!
		const tokenRes = await dispatchMcpOAuthTokenEndpoint({
			request: new Request(`${appOrigin}/oauth/token`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					Origin: 'https://client.example',
				},
				body: new URLSearchParams({
					grant_type: 'authorization_code',
					code,
					client_id: clientId,
					redirect_uri: clientRedirectUri,
					code_verifier: pkce.verifier,
					resource,
				}).toString(),
			}),
			env,
			ctx,
			appOrigin,
			defaultFetchProvider: (providerRequest) =>
				mcpProvider.fetch(providerRequest, env, ctx),
		})
		expect(tokenRes.status).toBe(200)
		const payload = (await tokenRes.json()) as {
			access_token: string
			refresh_token: string
		}
		return payload.access_token
	}

	async function postJsonRpc(input: {
		token: string
		path?: string
		body: unknown
		headers?: Record<string, string>
	}) {
		const path = input.path ?? '/mcp/@cam/trainer-hub'
		const target = parsePackageMcpResourcePath(path)!
		return await handlePackageMcpRequest({
			request: new Request(`${appOrigin}${path}`, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${input.token}`,
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
					...input.headers,
				},
				body:
					typeof input.body === 'string'
						? input.body
						: JSON.stringify(input.body),
			}),
			env,
			ctx,
			target,
		})
	}

	async function parseJsonRpcResponse<T = Record<string, unknown>>(
		response: Response,
	): Promise<T> {
		const contentType = response.headers.get('content-type') ?? ''
		const text = await response.text()
		if (contentType.includes('text/event-stream')) {
			const dataLines = text
				.split('\n')
				.filter((line) => line.startsWith('data:'))
				.map((line) => line.slice('data:'.length).trim())
				.filter((line) => line.length > 0)
			expect(dataLines.length).toBeGreaterThan(0)
			return JSON.parse(dataLines.at(-1)!) as T
		}
		return JSON.parse(text) as T
	}

	return {
		sqlite,
		rawDb,
		bundleKv,
		storageRunner,
		nodeLoader,
		baseUserMeter,
		env,
		ctx,
		mcpProvider,
		camPersonId,
		camEmail,
		seedTrainerHubPackage,
		seedOtherPackage,
		seedPublishedExportArtifact,
		issuePackageToken,
		postJsonRpc,
		parseJsonRpcResponse,
		get leaseAcquisitionCount() {
			return leaseAcquisitionCount
		},
		resetLeaseAcquisitionCount() {
			leaseAcquisitionCount = 0
		},
		setSimulateLeaseLoss(value: boolean) {
			simulateLeaseLoss = value
		},
		async drainWaitUntil() {
			await Promise.all(waitUntilPromises.splice(0))
		},
	}
}
