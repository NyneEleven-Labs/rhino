import type { exports as workerExports } from 'cloudflare:workers'
import {
	McpServer,
	ProtocolError,
	ProtocolErrorCode,
	WebStandardStreamableHTTPServerTransport,
	createMcpHandler,
	isLegacyRequest,
	type CallToolResult,
	type Implementation,
	type Tool,
} from '@modelcontextprotocol/server'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker'
import {
	redactKodyCredentials,
	redactKodyCredentialsDeep,
} from '@kody-internal/shared/api-token-format.ts'
import type { McpCallerContext } from '@kody-internal/shared/chat.ts'
import { getErrorMessage } from '@kody-internal/shared/error-message.ts'
import {
	defaultExecutionResponseLimitBytes,
	formatLimitedExecutionOutput,
	limitExecutionResultValue,
} from '@kody-internal/shared/execution-result-limit.ts'
import { isRecord } from '@kody-internal/shared/is-record.ts'
import { listJsonSchemaSubsetValueErrors } from '@kody-internal/shared/json-schema-subset.ts'
import type { PackageMcpToolManifestEntry } from '#worker/package-registry/manifest.ts'
import type { LoadedPackageManifest } from '#worker/package-registry/source.ts'
import type { SavedPackageRecord } from '#worker/package-registry/types.ts'
import { ensureModuleArtifact } from '#worker/package-invocations/module-artifacts.ts'
import { reportHandledError } from '#worker/outbound/typed-failure.ts'
import { runWithDynamicWorkerEvaluationBudget } from '#worker/dynamic-worker-evaluation-budget.ts'
import {
	defaultMcpContentLimitBytes,
	extractMcpPassthrough,
	limitMcpContentBlocks,
	validateDownstreamMcpContentBlocks,
} from './downstream-mcp-result.ts'
import {
	getInboundRequestSignal,
	runWithInboundRequestSignal,
} from './inbound-request-signal.ts'
import {
	kodyMcpServerVersion,
	kodyMcpServerWebsiteUrl,
} from './kody-mcp-server-info.ts'
import { runBundledModuleWithRegistry } from './run-kody-registry.ts'
import { createExecutionSecretRedactor } from './secrets/execution-secret-redactor.ts'
import { buildKodyToolIcons } from './tools/tool-icons.ts'

export type HandlePackageMcpJsonRpcInput = {
	request: Request
	env: Env
	ctx?: ExecutionContext
	callerContext: McpCallerContext
	savedPackage: SavedPackageRecord
	loadedManifest: LoadedPackageManifest
	tools: ReadonlyArray<PackageMcpToolManifestEntry>
	parsedBody?: unknown
}

function buildPackageMcpServerInfo(input: {
	savedPackage: SavedPackageRecord
	loadedManifest: LoadedPackageManifest
}): Implementation {
	const icons = buildKodyToolIcons(kodyMcpServerWebsiteUrl)
	const version =
		input.loadedManifest.manifest.version?.trim() || kodyMcpServerVersion
	const description =
		input.loadedManifest.manifest.kody.description?.trim() ||
		input.savedPackage.description.trim() ||
		`Package MCP server for ${input.savedPackage.name}.`
	return {
		name: input.savedPackage.name,
		version,
		title: input.savedPackage.name,
		description,
		websiteUrl: kodyMcpServerWebsiteUrl,
		...(icons ? { icons } : {}),
	}
}

function toMcpToolDefinition(tool: PackageMcpToolManifestEntry): Tool {
	return {
		name: tool.name,
		description: tool.description,
		...(tool.title ? { title: tool.title } : {}),
		inputSchema: tool.inputSchema as Tool['inputSchema'],
		...(tool.annotations ? { annotations: tool.annotations } : {}),
	}
}

function buildTextErrorResult(message: string): CallToolResult {
	const redacted = redactKodyCredentials(message)
	const limited = limitExecutionResultValue(
		redacted,
		defaultExecutionResponseLimitBytes,
	)
	return {
		content: [
			{
				type: 'text',
				text: redactKodyCredentials(formatLimitedExecutionOutput(limited)),
			},
		],
		isError: true,
	}
}

function formatPackageToolResult(input: {
	packageName: string
	toolName: string
	rawResult: unknown
}): CallToolResult {
	const redactor = createExecutionSecretRedactor()
	const sanitizedResult = redactKodyCredentialsDeep(
		redactor.redactUnknown(input.rawResult),
	)
	const passthrough = extractMcpPassthrough(sanitizedResult)
	const rawContent = passthrough?.content ?? null

	if (rawContent) {
		try {
			const validatedContent = validateDownstreamMcpContentBlocks(rawContent, {
				kind: 'execute',
				label: `${input.packageName} (${input.toolName})`,
			})
			const contentLimited = limitMcpContentBlocks(
				validatedContent,
				defaultMcpContentLimitBytes,
			)
			if (!contentLimited.ok) {
				return buildTextErrorResult(`Error: ${contentLimited.note}`)
			}
			const blocks = contentLimited.blocks.map((block) =>
				block.type === 'text'
					? { ...block, text: redactKodyCredentials(block.text) }
					: block,
			) as CallToolResult['content']
			const companion =
				passthrough?.structuredResult !== undefined &&
				passthrough.structuredResult !== null
					? limitExecutionResultValue(
							redactKodyCredentialsDeep(
								redactor.redactUnknown(passthrough.structuredResult),
							),
							defaultExecutionResponseLimitBytes,
						)
					: null
			const structuredContent =
				companion && isRecord(companion.value) ? companion.value : undefined
			return {
				content: blocks,
				...(structuredContent ? { structuredContent } : {}),
				...(passthrough?.isError ? { isError: true } : {}),
			}
		} catch (error) {
			return buildTextErrorResult(`Error: ${getErrorMessage(error)}`)
		}
	}

	const markerOnlyPassthrough =
		passthrough &&
		(passthrough.isError || passthrough.structuredResult !== null)
			? passthrough
			: null
	const targetValue = markerOnlyPassthrough
		? (markerOnlyPassthrough.structuredResult ?? {})
		: sanitizedResult
	const limited = limitExecutionResultValue(
		targetValue,
		defaultExecutionResponseLimitBytes,
	)
	const formattedText = redactKodyCredentials(
		formatLimitedExecutionOutput({
			value: limited.value,
			truncated: limited.truncated,
			note: limited.note,
			displayText: limited.displayText,
		}),
	)
	const structuredContent = isRecord(limited.value) ? limited.value : undefined
	return {
		content: [{ type: 'text', text: formattedText }],
		...(structuredContent ? { structuredContent } : {}),
		...(markerOnlyPassthrough?.isError ? { isError: true } : {}),
	}
}

/**
 * Serve one authenticated `/mcp/@<scope>/<leaf>` Streamable HTTP JSON-RPC
 * request for the bound package's serving `kody.mcpTools` manifest. Supports
 * both 2025-era Streamable HTTP and modern 2026-07-28 requests statelessly,
 * exposes only the bound package's declared tools, validates `arguments`
 * against the declared `inputSchema` before running package code, and executes
 * the bound export in strict runtime isolation (`isolatedPackageMcp`).
 */
export async function handlePackageMcpJsonRpcRequest(
	input: HandlePackageMcpJsonRpcInput,
): Promise<Response> {
	const {
		request,
		env,
		ctx,
		callerContext,
		savedPackage,
		loadedManifest,
		tools,
	} = input
	const toolsByName = new Map(tools.map((tool) => [tool.name, tool]))
	const listedTools = tools.map(toMcpToolDefinition)

	const createServer = () => {
		const server = new McpServer(
			buildPackageMcpServerInfo({ savedPackage, loadedManifest }),
			{
				jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
			},
		)
		// Only expose `tools`; never register prompts, resources, skills,
		// MCP Events, search, execute, api, or other packages.
		server.server.registerCapabilities({ tools: {} })
		server.server.setRequestHandler('tools/list', async () => ({
			tools: listedTools,
		}))
		server.server.setRequestHandler(
			'tools/call',
			async (toolRequest): Promise<CallToolResult> => {
				const toolName =
					typeof toolRequest.params?.name === 'string'
						? toolRequest.params.name
						: ''
				const tool = toolsByName.get(toolName)
				if (!tool) {
					throw new ProtocolError(
						ProtocolErrorCode.InvalidParams,
						`Tool "${toolName}" is not declared in ${savedPackage.name} kody.mcpTools.`,
					)
				}

				const rawArgs = toolRequest.params?.arguments
				if (rawArgs !== undefined && !isRecord(rawArgs)) {
					throw new ProtocolError(
						ProtocolErrorCode.InvalidParams,
						`Invalid arguments for tool "${tool.name}": arguments must be a JSON object.`,
					)
				}
				const validatedArgs = (rawArgs ?? {}) as Record<string, unknown>
				const validationErrors = listJsonSchemaSubsetValueErrors(
					tool.inputSchema,
					validatedArgs,
					'arguments',
				)
				if (validationErrors.length > 0) {
					throw new ProtocolError(
						ProtocolErrorCode.InvalidParams,
						`Invalid arguments for tool "${tool.name}": ${validationErrors.join('; ')}`,
					)
				}

				try {
					const { artifact } = await ensureModuleArtifact({
						env,
						baseUrl: callerContext.baseUrl,
						packageManifest: loadedManifest,
						savedPackage,
						selector: { kind: 'export', exportName: tool.exportName },
						userId: savedPackage.userId,
					})
					const runResult = await runBundledModuleWithRegistry(
						env,
						callerContext,
						{
							mainModule: artifact.mainModule,
							modules: artifact.modules,
							dependencies: artifact.dependencies,
							...(artifact.packageBindingRewrite === undefined
								? {}
								: {
										packageBindingRewrite: artifact.packageBindingRewrite,
									}),
						},
						validatedArgs,
						{
							isolatedPackageMcp: { packageId: savedPackage.id },
							packageContext: {
								packageId: savedPackage.id,
								kodyId: savedPackage.kodyId,
								sourceId: savedPackage.sourceId,
							},
							runSurface: 'export',
							signal: getInboundRequestSignal(),
							...(ctx?.exports
								? {
										executorExports: ctx.exports as typeof workerExports,
									}
								: {}),
							...(ctx?.waitUntil
								? { waitUntil: (promise) => ctx.waitUntil(promise) }
								: {}),
						},
					)
					if (runResult.error) {
						return server.server.projectCallToolResult(
							buildTextErrorResult(runResult.error),
							undefined,
						)
					}
					return server.server.projectCallToolResult(
						formatPackageToolResult({
							packageName: savedPackage.name,
							toolName: tool.name,
							rawResult: runResult.result,
						}),
						undefined,
					)
				} catch (error) {
					reportHandledError('package-mcp-tool-call', error)
					return server.server.projectCallToolResult(
						buildTextErrorResult(getErrorMessage(error)),
						undefined,
					)
				}
			},
		)
		return server
	}

	const modernHandler = createMcpHandler(async () => createServer(), {
		legacy: 'reject',
		onerror: (error) => console.warn('package-mcp-server-error', error),
	})

	return runWithInboundRequestSignal(request.signal, () =>
		runWithDynamicWorkerEvaluationBudget(async () => {
			const requestOptions =
				input.parsedBody === undefined
					? undefined
					: { parsedBody: input.parsedBody }
			if (!(await isLegacyRequest(request, input.parsedBody))) {
				return await modernHandler.fetch(request, requestOptions)
			}
			if (request.method.toUpperCase() !== 'POST') {
				return Response.json(
					{
						jsonrpc: '2.0',
						error: {
							code: -32000,
							message: 'Method not allowed.',
						},
						id: null,
					},
					{
						status: 405,
						headers: {
							Allow: 'POST',
							'Content-Type': 'application/json',
						},
					},
				)
			}
			const server = createServer()
			const transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			})
			await server.connect(transport)
			try {
				return await transport.handleRequest(request, requestOptions)
			} finally {
				// Best-effort per-request transport teardown after response synthesis.
				await transport.close().catch(() => {})
				// Best-effort per-request server teardown after response synthesis.
				await server.close().catch(() => {})
			}
		}),
	)
}
