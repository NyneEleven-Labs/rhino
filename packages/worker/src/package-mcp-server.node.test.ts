import {
	Client,
	StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import {
	formatApiToken,
	generateApiTokenId,
	generateApiTokenSecret,
} from '@kody-internal/shared/api-token-format.ts'
import { ownerIdFromStored } from '@kody-internal/shared/owner-person-ids.ts'
import { expect, test } from 'vitest'
import { handlePackageMcpRequest } from '#worker/mcp-auth.ts'
import { parsePackageMcpResourcePath } from '#worker/package-mcp-resource.ts'
import { listPackageMcpTools } from '#worker/package-registry/manifest.ts'
import { buildPublishedSourceManifestSnapshotKvKey } from '#worker/package-runtime/published-runtime-artifacts.ts'
import { buildPackageStorageId } from '#worker/storage-ids.ts'
import { storageRunnerDurableObjectName } from '#worker/user-scoped-durable-object-name.ts'
import {
	appOrigin,
	createPackageMcpServerHarness,
	registerPackageMcpServerTestHooks,
	trainerHubExports,
} from './package-mcp-server.test-support.ts'

registerPackageMcpServerTestHooks()

test('serves 9-tool @cam/trainer-hub fixture across 2025-era and 2026-07-28 MCP clients with exact filtering and annotations', async () => {
	const h = await createPackageMcpServerHarness()
	const { manifest } = await h.seedTrainerHubPackage()
	await h.seedOtherPackage()
	const resource = `${appOrigin}/mcp/@cam/trainer-hub`
	const token = await h.issuePackageToken(resource)
	const target = parsePackageMcpResourcePath('/mcp/@cam/trainer-hub')!

	const customFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request =
			input instanceof Request && init === undefined
				? input
				: new Request(input, init)
		return await handlePackageMcpRequest({
			request,
			env: h.env,
			ctx: h.ctx,
			target,
		})
	}

	// 1. 2025-era Streamable HTTP client (initialize -> notifications/initialized -> ping -> tools/list -> tools/call).
	const legacyTransport = new StreamableHTTPClientTransport(new URL(resource), {
		fetch: customFetch,
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	})
	const legacyClient = new Client(
		{ name: 'TestLegacyClient', version: '1.0.0' },
		{ versionNegotiation: { mode: 'legacy' } },
	)
	try {
		await legacyClient.connect(legacyTransport)
		expect(legacyClient.getServerVersion()?.name).toBe('@cam/trainer-hub')
		expect(legacyClient.getServerCapabilities()).toEqual({ tools: {} })

		await legacyClient.ping()
		const listed = await legacyClient.listTools()
		const expectedTools = listPackageMcpTools(manifest)
		expect(listed.tools).toHaveLength(9)
		expect(listed.tools.map((t) => t.name)).toEqual(
			expectedTools.map((t) => t.name),
		)

		// Verify annotation & inputSchema fidelity and absence of global Kody/other-pkg tools.
		for (const expected of expectedTools) {
			const actual = listed.tools.find((t) => t.name === expected.name)
			expect(actual).toBeDefined()
			expect(actual?.description).toBe(expected.description)
			expect(actual?.title).toBe(expected.title)
			expect(actual?.inputSchema).toEqual(expected.inputSchema)
			expect(actual?.annotations).toEqual(expected.annotations)
		}
		for (const forbidden of [
			'search',
			'execute',
			'api',
			'internalAdmin',
			'otherTool',
		]) {
			expect(listed.tools.some((t) => t.name === forbidden)).toBe(false)
		}

		// Execute a read tool via real 2025-era Streamable HTTP client.
		const ctxResult = await legacyClient.callTool({
			name: 'getContext',
			arguments: {},
		})
		expect(ctxResult.isError).not.toBe(true)
		expect(ctxResult.structuredContent).toEqual({
			program: 'Hypertrophy Block 3',
			week: 4,
		})
	} finally {
		await legacyClient.close().catch(() => undefined)
		await legacyTransport.close().catch(() => undefined)
	}

	// 2. Modern 2026-07-28 requests (server/discover, ping, tools/list, tools/call).
	const modernEnvelope = {
		_meta: {
			'io.modelcontextprotocol/protocolVersion': '2026-07-28',
			'io.modelcontextprotocol/clientInfo': {
				name: 'TestModernClient',
				version: '2.0.0',
			},
			'io.modelcontextprotocol/clientCapabilities': {},
		},
	}
	const discoverRes = await h.postJsonRpc({
		token,
		headers: {
			'MCP-Protocol-Version': '2026-07-28',
			'Mcp-Method': 'server/discover',
		},
		body: {
			jsonrpc: '2.0',
			id: 1,
			method: 'server/discover',
			params: modernEnvelope,
		},
	})
	expect(discoverRes.status).toBe(200)
	const discoverRpc = await h.parseJsonRpcResponse<{
		result: {
			supportedVersions: Array<string>
			capabilities: Record<string, unknown>
			_meta?: {
				'io.modelcontextprotocol/serverInfo'?: { name: string }
			}
		}
	}>(discoverRes)
	expect(discoverRpc.result.capabilities).toEqual({ tools: {} })
	expect(
		discoverRpc.result._meta?.['io.modelcontextprotocol/serverInfo']?.name,
	).toBe('@cam/trainer-hub')

	const legacyPingRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 2,
			method: 'ping',
		},
	})
	expect(legacyPingRes.status).toBe(200)
	expect(
		(
			await h.parseJsonRpcResponse<{ result: Record<string, unknown> }>(
				legacyPingRes,
			)
		).result,
	).toEqual({})

	const modernListRes = await h.postJsonRpc({
		token,
		headers: {
			'MCP-Protocol-Version': '2026-07-28',
			'Mcp-Method': 'tools/list',
		},
		body: {
			jsonrpc: '2.0',
			id: 3,
			method: 'tools/list',
			params: modernEnvelope,
		},
	})
	expect(modernListRes.status).toBe(200)
	const modernListRpc = await h.parseJsonRpcResponse<{
		result: { tools: Array<{ name: string }> }
	}>(modernListRes)
	expect(modernListRpc.result.tools).toHaveLength(9)

	const modernCallRes = await h.postJsonRpc({
		token,
		headers: {
			'MCP-Protocol-Version': '2026-07-28',
			'Mcp-Method': 'tools/call',
			'Mcp-Name': 'searchExercises',
		},
		body: {
			jsonrpc: '2.0',
			id: 4,
			method: 'tools/call',
			params: {
				...modernEnvelope,
				name: 'searchExercises',
				arguments: { query: 'squat', muscleGroups: ['quads'] },
			},
		},
	})
	expect(modernCallRes.status).toBe(200)
	const modernCallRpc = await h.parseJsonRpcResponse<{
		result: { structuredContent?: Record<string, unknown>; isError?: boolean }
	}>(modernCallRes)
	expect(modernCallRpc.result.isError).not.toBe(true)
	expect(modernCallRpc.result.structuredContent).toEqual({
		query: 'squat',
		matches: ['Back Squat', 'Front Squat'],
	})

	// 3. Removing all mcpTools declarations in a new serving commit returns [] on tools/list
	// and rejects prior tools/call without executing package code.
	const emptyCommit = 'commit-th-empty-2'
	await h.bundleKv.kv.put(
		buildPublishedSourceManifestSnapshotKvKey({
			sourceId: 'src-trainer-hub',
			publishedCommit: emptyCommit,
		}),
		JSON.stringify({
			version: 1,
			sourceId: 'src-trainer-hub',
			publishedCommit: emptyCommit,
			manifestPath: 'package.json',
			manifestContent: JSON.stringify({
				name: '@cam/trainer-hub',
				version: '1.2.4',
				exports: trainerHubExports,
				kody: {
					id: 'trainer-hub',
					description: 'Personal training hub package',
				},
			}),
			createdAt: '2026-01-02T00:00:00.000Z',
		}),
	)
	h.sqlite
		.prepare(
			`UPDATE entity_sources SET published_commit = ?, serving_commit = ? WHERE id = 'src-trainer-hub'`,
		)
		.run(emptyCommit, emptyCommit)

	const emptyListRes = await h.postJsonRpc({
		token,
		body: { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} },
	})
	expect(emptyListRes.status).toBe(200)
	expect(
		(
			await h.parseJsonRpcResponse<{ result: { tools: Array<unknown> } }>(
				emptyListRes,
			)
		).result.tools,
	).toEqual([])

	h.nodeLoader.resetCount()
	const staleToolRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 6,
			method: 'tools/call',
			params: { name: 'getContext', arguments: {} },
		},
	})
	const staleToolRpc = await h.parseJsonRpcResponse<{
		error: { code: number; message: string }
	}>(staleToolRes)
	expect(staleToolRpc.error.code).toBe(-32602)
	expect(h.nodeLoader.loaderGetCount).toBe(0)
})

test('tools/call validates inputSchema, runs bound packageStorage(), caps large outputs, redacts tokens, and rejects undeclared tools without execution', async () => {
	const h = await createPackageMcpServerHarness()
	const largePayload = 'x'.repeat(130_000)
	const secretLeakToken = formatApiToken({
		tokenId: generateApiTokenId(),
		secret: generateApiTokenSecret(),
	})
	await h.seedTrainerHubPackage({
		exportHandlers: {
			'./log-review': `
export default async function logReview(params) {
	if (params.summary === 'throw') {
		throw new Error('Boom with token ${secretLeakToken}');
	}
	if (params.summary === 'oversize') {
		return { blob: ${JSON.stringify(largePayload)} };
	}
	return { leaked: '${secretLeakToken}', rating: params.rating };
}
`.trim(),
		},
	})
	const resource = `${appOrigin}/mcp/@cam/trainer-hub`
	const token = await h.issuePackageToken(resource)

	// Undeclared & platform tool names never run package code.
	h.nodeLoader.resetCount()
	for (const disallowed of [
		'execute',
		'api',
		'search',
		'internalAdmin',
		'nonexistent',
	]) {
		const res = await h.postJsonRpc({
			token,
			body: {
				jsonrpc: '2.0',
				id: `bad-${disallowed}`,
				method: 'tools/call',
				params: { name: disallowed, arguments: {} },
			},
		})
		const rpc = await h.parseJsonRpcResponse<{
			error: { code: number; message: string }
		}>(res)
		expect(rpc.error.code).toBe(-32602)
		expect(rpc.error.message).toContain(disallowed)
	}
	expect(h.nodeLoader.loaderGetCount).toBe(0)

	// Invalid arguments rejected by JsonSchemaSubset before package execution.
	const invalidArgCases = [
		{ name: 'logSet', arguments: { exercise: 'Squat' } }, // missing required `reps`
		{ name: 'logSet', arguments: { exercise: 'Squat', reps: '5' } }, // wrong type
		{ name: 'logSet', arguments: { exercise: 'Squat', reps: 5, extra: true } }, // additionalProperties: false
		{ name: 'logReview', arguments: { rating: 99, summary: 'Great' } }, // exceeds maximum: 10
		{ name: 'getToday', arguments: 'not-an-object' }, // non-object
	]
	for (const badCase of invalidArgCases) {
		const res = await h.postJsonRpc({
			token,
			body: {
				jsonrpc: '2.0',
				id: 'bad-args',
				method: 'tools/call',
				params: badCase,
			},
		})
		const rpc = await h.parseJsonRpcResponse<{
			error: { code: number; message: string }
		}>(res)
		expect(rpc.error.code).toBe(-32602)
		if (typeof badCase.arguments === 'object' && badCase.arguments !== null) {
			expect(rpc.error.message).toContain(badCase.name)
		}
	}
	expect(h.nodeLoader.loaderGetCount).toBe(0)

	// Bound packageStorage() write & read round-trip.
	const logSetRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 10,
			method: 'tools/call',
			params: {
				name: 'logSet',
				arguments: { exercise: 'Back Squat', reps: 5, weightKg: 140 },
			},
		},
	})
	const logSetRpc = await h.parseJsonRpcResponse<{
		result: {
			isError?: boolean
			content: Array<{ type: string; text?: string }>
			structuredContent?: Record<string, unknown>
		}
	}>(logSetRes)
	expect(logSetRpc.result.isError).not.toBe(true)
	expect(logSetRpc.result.structuredContent).toEqual({
		recorded: true,
		totalSets: 1,
	})

	const getTodayRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 11,
			method: 'tools/call',
			params: {
				name: 'getToday',
				arguments: { date: '2026-12-11' },
			},
		},
	})
	const getTodayRpc = await h.parseJsonRpcResponse<{
		result: {
			isError?: boolean
			structuredContent?: Record<string, unknown>
		}
	}>(getTodayRes)
	expect(getTodayRpc.result.isError).not.toBe(true)
	expect(getTodayRpc.result.structuredContent).toEqual({
		date: '2026-12-11',
		loggedSets: [{ exercise: 'Back Squat', reps: 5, weightKg: 140 }],
	})
	const boundStorageId = buildPackageStorageId('pkg-trainer-hub-id')
	const storedBucket = h.storageRunner.buckets.get(
		storageRunnerDurableObjectName(
			ownerIdFromStored(h.camPersonId),
			boundStorageId,
		),
	)
	expect(storedBucket?.get('sets')).toEqual([
		{ exercise: 'Back Squat', reps: 5, weightKg: 140 },
	])

	// Token redaction on success output & execution errors.
	const redactedSuccessRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 12,
			method: 'tools/call',
			params: {
				name: 'logReview',
				arguments: { rating: 8, summary: 'good' },
			},
		},
	})
	const redactedSuccessText = await redactedSuccessRes.text()
	expect(redactedSuccessText).not.toContain(secretLeakToken)
	expect(redactedSuccessText).toContain('kody_at_[redacted]')

	const errorRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 13,
			method: 'tools/call',
			params: {
				name: 'logReview',
				arguments: { rating: 5, summary: 'throw' },
			},
		},
	})
	const errorRpc = await h.parseJsonRpcResponse<{
		result: {
			isError?: boolean
			content: Array<{ type: string; text: string }>
		}
	}>(errorRes)
	expect(errorRpc.result.isError).toBe(true)
	expect(errorRpc.result.content[0]?.text).not.toContain(secretLeakToken)
	expect(errorRpc.result.content[0]?.text).toContain('Boom with token')

	// Response size cap (>100 KiB truncated cleanly).
	const capRes = await h.postJsonRpc({
		token,
		body: {
			jsonrpc: '2.0',
			id: 14,
			method: 'tools/call',
			params: {
				name: 'logReview',
				arguments: { rating: 9, summary: 'oversize' },
			},
		},
	})
	const capRpc = await h.parseJsonRpcResponse<{
		result: {
			content: Array<{ type: string; text: string }>
			structuredContent?: Record<string, unknown>
		}
	}>(capRes)
	expect(capRpc.result.content[0]?.text).toContain('TRUNCATED')
	expect(capRpc.result.structuredContent).toEqual({
		truncated: true,
		type: 'object',
	})
})
