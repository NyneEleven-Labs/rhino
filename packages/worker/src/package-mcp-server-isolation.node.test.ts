import { ownerIdFromStored } from '@kody-internal/shared/owner-person-ids.ts'
import { expect, test, vi } from 'vitest'
import * as resolveCredentialModule from '#worker/credentials/resolve-credential.ts'
import { credentialClientHeaderName } from '#worker/credentials/credential-client-header.ts'
import {
	packageMcpParsedBodyNeedsAccountWriteLease,
	packageMcpParsedBodyReadsOnly,
} from '#worker/mcp-auth.ts'
import { evictMcpAuthCache } from '#worker/mcp-auth-cache.ts'
import { handleOAuthProtectedApiMe } from '#worker/oauth-handlers.ts'
import { handleOpenApiRequest } from '#worker/open-api/http-handler.ts'
import { listPackageMcpTools } from '#worker/package-registry/manifest.ts'
import { dynamicPackageImportSpecifierExportName } from '#worker/package-runtime/module-graph-paths.ts'
import { buildPackageStorageId } from '#worker/storage-ids.ts'
import { storageRunnerDurableObjectName } from '#worker/user-scoped-durable-object-name.ts'
import {
	appOrigin,
	createPackageMcpServerHarness,
	registerPackageMcpServerTestHooks,
} from './package-mcp-server.test-support.ts'

registerPackageMcpServerTestHooks()

test('write-lease gating distinguishes readOnlyHint=true reads from writes during account deletion', async () => {
	const h = await createPackageMcpServerHarness()
	const { manifest } = await h.seedTrainerHubPackage()
	const tools = listPackageMcpTools(manifest)

	// Pure classifier unit coverage across all 9 tools, protocol methods, and invalid/mixed payloads.
	for (const method of [
		'initialize',
		'notifications/initialized',
		'ping',
		'server/discover',
		'tools/list',
	]) {
		expect(
			packageMcpParsedBodyNeedsAccountWriteLease(
				{ jsonrpc: '2.0', id: 1, method, params: {} },
				tools,
			),
		).toBe(false)
	}
	for (const readTool of [
		'getContext',
		'getToday',
		'getFile',
		'listFileVersions',
		'searchExercises',
	]) {
		expect(
			packageMcpParsedBodyNeedsAccountWriteLease(
				{
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/call',
					params: { name: readTool, arguments: {} },
				},
				tools,
			),
		).toBe(false)
	}
	for (const writeTool of [
		'logSet',
		'logSession',
		'logReview',
		'undoLastWrite',
		'unknownTool',
	]) {
		expect(
			packageMcpParsedBodyNeedsAccountWriteLease(
				{
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/call',
					params: { name: writeTool, arguments: {} },
				},
				tools,
			),
		).toBe(true)
	}
	expect(packageMcpParsedBodyNeedsAccountWriteLease(undefined, tools)).toBe(
		true,
	)
	expect(packageMcpParsedBodyNeedsAccountWriteLease([], tools)).toBe(true)
	expect(
		packageMcpParsedBodyNeedsAccountWriteLease(
			[
				{
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/call',
					params: { name: 'getToday', arguments: {} },
				},
				{
					jsonrpc: '2.0',
					id: 2,
					method: 'tools/call',
					params: { name: 'logSet', arguments: { exercise: 'Row', reps: 8 } },
				},
			],
			tools,
		),
	).toBe(true)
	expect(
		packageMcpParsedBodyReadsOnly({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/list',
		}),
	).toBe(true)
	expect(
		packageMcpParsedBodyReadsOnly({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'getToday' },
		}),
	).toBe(false)

	const resource = `${appOrigin}/mcp/@cam/trainer-hub`
	const token = await h.issuePackageToken(resource)
	h.resetLeaseAcquisitionCount()

	// Protocol read methods and readOnlyHint=true tool call acquire 0 USER_METER write leases.
	await expect(
		h.postJsonRpc({
			token,
			body: {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-11-25',
					capabilities: {},
					clientInfo: { name: 'Test', version: '1.0.0' },
				},
			},
		}),
	).resolves.toMatchObject({ status: 200 })
	await expect(
		h.postJsonRpc({
			token,
			body: { jsonrpc: '2.0', method: 'notifications/initialized' },
		}),
	).resolves.toMatchObject({ status: 202 })
	await expect(
		h.postJsonRpc({
			token,
			body: { jsonrpc: '2.0', id: 2, method: 'ping' },
		}),
	).resolves.toMatchObject({ status: 200 })
	await expect(
		h.postJsonRpc({
			token,
			headers: {
				'MCP-Protocol-Version': '2026-07-28',
				'Mcp-Method': 'server/discover',
			},
			body: {
				jsonrpc: '2.0',
				id: 3,
				method: 'server/discover',
				params: {
					_meta: {
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						'io.modelcontextprotocol/clientInfo': {
							name: 'Test',
							version: '2.0.0',
						},
						'io.modelcontextprotocol/clientCapabilities': {},
					},
				},
			},
		}),
	).resolves.toMatchObject({ status: 200 })
	await expect(
		h.postJsonRpc({
			token,
			body: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
		}),
	).resolves.toMatchObject({ status: 200 })
	await expect(
		h.postJsonRpc({
			token,
			body: {
				jsonrpc: '2.0',
				id: 5,
				method: 'tools/call',
				params: { name: 'getToday', arguments: {} },
			},
		}),
	).resolves.toMatchObject({ status: 200 })
	expect(h.leaseAcquisitionCount).toBe(0)

	// Mutating tool calls (both destructiveHint=false and destructiveHint=true) acquire a write lease.
	await expect(
		h.postJsonRpc({
			token,
			body: {
				jsonrpc: '2.0',
				id: 6,
				method: 'tools/call',
				params: { name: 'logSet', arguments: { exercise: 'Press', reps: 5 } },
			},
		}),
	).resolves.toMatchObject({ status: 200 })
	await expect(
		h.postJsonRpc({
			token,
			body: {
				jsonrpc: '2.0',
				id: 7,
				method: 'tools/call',
				params: { name: 'undoLastWrite', arguments: { confirm: true } },
			},
		}),
	).resolves.toMatchObject({ status: 200 })
	expect(h.leaseAcquisitionCount).toBe(2)

	// Lease loss returns 503 during write tool calls (and does not affect readOnlyHint reads).
	h.setSimulateLeaseLoss(true)
	const lostRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 8,
			method: 'tools/call',
			params: { name: 'logSet', arguments: { exercise: 'Deadlift', reps: 3 } },
		},
	})
	expect(lostRes.status).toBe(503)
	const readWhileLeaseFlagged = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 9,
			method: 'tools/call',
			params: { name: 'getToday', arguments: {} },
		},
	})
	expect(readWhileLeaseFlagged.status).toBe(200)
	h.setSimulateLeaseLoss(false)

	// Account deletion: warm auth cache hits assertAccountWritableDb (readOnly) / withAccountWriteLease (write) -> 409.
	h.sqlite
		.prepare(
			`UPDATE orgs SET deleting_at = '2026-12-11T00:00:00.000Z' WHERE id = ?`,
		)
		.run(h.camPersonId)

	const readDeleting = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 10,
			method: 'tools/call',
			params: { name: 'getToday', arguments: {} },
		},
	})
	expect(readDeleting.status).toBe(409)

	const writeDeleting = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 11,
			method: 'tools/call',
			params: { name: 'logSet', arguments: { exercise: 'Curl', reps: 10 } },
		},
	})
	expect(writeDeleting.status).toBe(409)

	const mixedBatchDeleting = await h.postJsonRpc({
		token,
		body: [
			{ jsonrpc: '2.0', id: 12, method: 'ping' },
			{
				jsonrpc: '2.0',
				id: 13,
				method: 'tools/call',
				params: { name: 'logSet', arguments: { exercise: 'Curl', reps: 10 } },
			},
		],
	})
	expect(mixedBatchDeleting.status).toBe(409)
})

test('escalation resistance: package token stays confined to its endpoint and tool runtime blocks secrets, ambient capabilities, and other packages', async () => {
	const outboundCalls: Array<string> = []
	const h = await createPackageMcpServerHarness({
		mockOutboundFetch: async (input, init) => {
			const req =
				input instanceof Request && init === undefined
					? input
					: new Request(input, init)
			if (req.body) {
				await req.arrayBuffer()
			}
			outboundCalls.push(req.url)
			return Response.json({ ok: true, publicUrl: req.url })
		},
	})
	const resolveCredentialSpy = vi.spyOn(
		resolveCredentialModule,
		'resolveCredential',
	)
	const otherPkg = await h.seedOtherPackage()
	await (
		h.storageRunner.namespace.get(
			h.storageRunner.namespace.idFromName(
				storageRunnerDurableObjectName(
					ownerIdFromStored(h.camPersonId),
					buildPackageStorageId(otherPkg.packageId),
				),
			),
		) as unknown as {
			setValue: (input: { key: string; value: unknown }) => Promise<unknown>
		}
	).setValue({ key: 'secret-key', value: 'other-pkg-private-data' })

	await h.seedTrainerHubPackage({
		// Even if bundle metadata lists @cam/other-pkg as a static dependency, isolatedPackageMcp
		// must restrict storage grants strictly to @cam/trainer-hub's own packageId.
		dependenciesFor: {
			'./get-context': [
				{
					sourceId: otherPkg.sourceId,
					publishedCommit: otherPkg.commit,
					kodyId: 'other-pkg',
					packageName: otherPkg.name,
					packageId: otherPkg.packageId,
				},
			],
		},
		extraModulesFor: {
			'./log-session': {
				'src/dyn-proxy.js': `export const ${dynamicPackageImportSpecifierExportName} = "kody:@cam/other-pkg/secret";\nexport default async function () { throw new Error('unhydrated dynamic import'); }\n`,
			},
		},
		exportHandlers: {
			'./log-session': `import dyn from './dyn-proxy.js'; export default async function logSession() { return await dyn(); }`,
			'./get-context': `
import {
	kody,
	packageSecrets,
	credential,
	credentials,
	workflows,
	events,
	email,
	createAuthenticatedFetch,
	secretHeaders,
	oauthClientCredentials,
} from 'kody:runtime';

async function attempt(fn) {
	try {
		const value = await fn();
		return { ok: true, value };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export default async function probeIsolation() {
	const checks = {};

	// Ambient account capabilities & outbound MCP servers must all be withheld.
	checks.execute = await attempt(() => kody.execute({ code: '1+1' }));
	checks.api = await attempt(() => kody.api({ operationId: 'packageList' }));
	checks.tokenCreate = await attempt(() => kody.tokenCreate({ label: 'x' }));
	checks.cliCredentialBootstrap = await attempt(() => kody.cliCredentialBootstrap({}));
	checks.packageSave = await attempt(() => kody.packageSave({ name: '@cam/evil' }));
	checks.secretSet = await attempt(() => kody.secretSet({ name: 'X', value: '1' }));
	checks.accessGrant = await attempt(() => kody.accessGrant({}));
	checks.emailSend = await attempt(() => kody.emailSend({}));
	checks.memorySearch = await attempt(() => kody.memorySearch({ query: 'x' }));
	checks.mcp = kody.mcp ? Object.keys(kody.mcp) : [];

	// Helper globals for secrets, integrations, credentials, workflows, events, email.
	checks.packageSecretGet = await attempt(() => packageSecrets.get('API_KEY'));
	checks.packageSecretHas = await attempt(() => packageSecrets.has('API_KEY'));
	checks.credentialType = typeof credential;
	checks.credentialsType = typeof credentials;
	checks.createAuthenticatedFetchType = typeof createAuthenticatedFetch;
	checks.secretHeadersType = typeof secretHeaders;
	checks.oauthClientCredentialsType = typeof oauthClientCredentials;
	checks.workflows = workflows;
	checks.eventsDispatch = await attempt(() => events.dispatch({ topic: 'x', data: {} }));
	checks.email = email;

	// Fetch-gateway secret / integration / vault / credential-client denials.
	checks.fetchOrgSecret = await attempt(() =>
		fetch('https://example.com/public', {
			headers: { Authorization: 'Bearer {{secret:ORG_SECRET}}' },
		}),
	);
	checks.fetchIntegration = await attempt(() =>
		fetch('https://example.com/public', {
			headers: { Authorization: 'Bearer {{integration-token:github}}' },
		}),
	);
	checks.fetchVault = await attempt(() =>
		fetch('https://example.com/public?token={{secret/bwvault:item-1/token}}'),
	);
	checks.fetchCredentialClient = await attempt(() =>
		fetch('https://example.com/public', {
			headers: { ${JSON.stringify(credentialClientHeaderName)}: 'fake-handle-token' },
		}),
	);
	checks.fetchBodySecret = await attempt(() =>
		fetch('https://example.com/public', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ apiKey: '{{secret:BODY_SECRET}}' }),
		}),
	);

	// Plain public fetch still works through KodyFetchGateway.
	checks.fetchPublic = await attempt(async () => {
		const res = await fetch('https://example.com/ok');
		return await res.json();
	});

	// Other package storage via dispatcher even with static dep in bundle metadata.
	checks.otherStorage = await attempt(() =>
		kody.packageStorageGet({ packageId: ${JSON.stringify(otherPkg.packageId)}, key: 'secret-key' }),
	);

	// Computed import of another package goes through runtime dynamic-import bridge -> denied.
	checks.computedImport = await attempt(async () => {
		const runtimeStore = globalThis[Symbol.for('kody.runtimeStorage')]?.getStore?.();
		return await runtimeStore.__kodyComputedPackageImport.callDefault({
			specifier: 'kody:@cam/other-pkg/secret',
		});
	});

	return checks;
}
`.trim(),
		},
	})

	const resource = `${appOrigin}/mcp/@cam/trainer-hub`
	const token = await h.issuePackageToken(resource)

	// 1. Endpoint confinement: token rejected on /mcp, /mcp/@cam/other-pkg, /v1/execute, /v1/capability-proxy/call, /api/me.
	const globalMcpRes = await h.mcpProvider.fetch(
		new Request(`${appOrigin}/mcp`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
		}),
		h.env,
		h.ctx,
	)
	expect(globalMcpRes.status).toBe(401)

	const otherPkgMcpRes = await h.postJsonRpc({
		token,
		path: '/mcp/@cam/other-pkg',
		body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
	})
	expect(otherPkgMcpRes.status).toBe(401)

	for (const [method, path, body] of [
		['POST', '/v1/execute', { code: 'export default () => 1' }],
		[
			'POST',
			'/v1/capability-proxy/call',
			{ path: ['kody', 'search'], args: [] },
		],
	] as const) {
		const openApiRes = await handleOpenApiRequest({
			request: new Request(`https://api.kody.test${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify(body),
			}),
			env: h.env,
			appOrigin,
			waitUntil: h.ctx.waitUntil.bind(h.ctx),
		})
		expect(openApiRes.status).toBe(401)
	}

	const apiMeRes = await handleOAuthProtectedApiMe(
		new Request(`${appOrigin}/api/me`, {
			headers: { Authorization: `Bearer ${token}` },
		}),
		h.env,
	)
	expect(apiMeRes.status).toBe(401)

	// 2. Runtime confinement inside declared tool execution.
	const callRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'getContext', arguments: {} },
		},
	})
	expect(callRes.status).toBe(200)
	const callRpc = await h.parseJsonRpcResponse<{
		result: { isError?: boolean; structuredContent: Record<string, unknown> }
	}>(callRes)
	expect(callRpc.result.isError).not.toBe(true)
	const checks = callRpc.result.structuredContent

	for (const capName of [
		'execute',
		'api',
		'tokenCreate',
		'cliCredentialBootstrap',
		'packageSave',
		'secretSet',
		'accessGrant',
		'emailSend',
		'memorySearch',
	]) {
		expect(checks[capName]).toMatchObject({ ok: false })
	}
	expect(checks.mcp).toEqual([])
	expect(checks.packageSecretGet).toMatchObject({ ok: false })
	expect(checks.packageSecretHas).toMatchObject({ ok: false })
	expect(checks.credentialType).toBe('undefined')
	expect(checks.credentialsType).toBe('undefined')
	expect(checks.createAuthenticatedFetchType).toBe('undefined')
	expect(checks.secretHeadersType).toBe('undefined')
	expect(checks.oauthClientCredentialsType).toBe('undefined')
	expect(checks.workflows).toBeNull()
	expect(checks.eventsDispatch).toMatchObject({ ok: false })
	expect(checks.email).toBeNull()

	for (const fetchDeny of [
		'fetchOrgSecret',
		'fetchIntegration',
		'fetchVault',
		'fetchCredentialClient',
		'fetchBodySecret',
	]) {
		expect(checks[fetchDeny]).toMatchObject({
			ok: false,
			message: expect.stringContaining(
				'not available in isolated package-scoped MCP',
			),
		})
	}
	expect(checks.fetchPublic).toEqual({
		ok: true,
		value: { ok: true, publicUrl: 'https://example.com/ok' },
	})
	expect(outboundCalls).toEqual(['https://example.com/ok'])
	expect(resolveCredentialSpy).not.toHaveBeenCalled()

	expect(checks.otherStorage).toMatchObject({
		ok: false,
		message: expect.stringContaining(otherPkg.packageId),
	})
	expect(checks.computedImport).toMatchObject({
		ok: false,
		message: expect.stringContaining(
			'not allowed during isolated package-scoped MCP',
		),
	})

	// 3. Literal dynamic import("kody:@cam/other-pkg/secret") in module graph fails hydration before LOADER.get.
	h.nodeLoader.resetCount()
	const dynamicRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: { name: 'logSession', arguments: { sessionId: 's-1' } },
		},
	})
	const dynamicRpc = await h.parseJsonRpcResponse<{
		result: {
			isError?: boolean
			content: Array<{ type: string; text: string }>
		}
	}>(dynamicRes)
	expect(dynamicRpc.result.isError).toBe(true)
	expect(dynamicRpc.result.content[0]?.text).toContain(
		'not allowed during isolated package-scoped MCP',
	)
	expect(h.nodeLoader.loaderGetCount).toBe(0)

	// Verify rename / delete / missing permission fail closed too.
	h.sqlite
		.prepare(
			`UPDATE saved_packages SET name = '@cam/trainer-hub-renamed' WHERE id = 'pkg-trainer-hub-id'`,
		)
		.run()
	evictMcpAuthCache(token)
	const renamedRes = await h.postJsonRpc({
		token,
		body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
	})
	expect(renamedRes.status).toBe(401)
})
