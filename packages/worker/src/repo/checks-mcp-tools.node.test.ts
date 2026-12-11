import { expect, test, vi } from 'vitest'

const mockModule = vi.hoisted(() => ({
	createFileSystemSnapshot: vi.fn(),
	createTypescriptLanguageService: vi.fn(),
	buildKodyAppBundle: vi.fn(),
	buildKodyImportableModuleBundle: vi.fn(),
	buildKodyModuleBundle: vi.fn(),
}))

vi.mock('#worker/worker-bundler-modules.ts', () => ({
	importWorkerBundler: async () => ({
		createFileSystemSnapshot: (...args: Array<unknown>) =>
			mockModule.createFileSystemSnapshot(...args),
	}),
	importWorkerBundlerTypescript: async () => ({
		createTypescriptLanguageService: (...args: Array<unknown>) =>
			mockModule.createTypescriptLanguageService(...args),
	}),
}))

vi.mock('#worker/package-runtime/module-graph.ts', () => ({
	buildKodyAppBundle: (...args: Array<unknown>) =>
		mockModule.buildKodyAppBundle(...args),
	buildKodyImportableModuleBundle: (...args: Array<unknown>) =>
		mockModule.buildKodyImportableModuleBundle(...args),
	buildKodyModuleBundle: (...args: Array<unknown>) =>
		mockModule.buildKodyModuleBundle(...args),
}))

import { listPackageMcpTools } from '#worker/package-registry/manifest.ts'
import { packageMcpToolsMaxCount } from '#worker/package-registry/types.ts'
import { runRepoChecks } from './checks.ts'
import { withRequiredPackageDocs } from './checks-test-docs.ts'

const trainerHubExports: Record<string, string> = {
	'./get-context': './src/get-context.ts',
	'./get-today': './src/get-today.ts',
	'./get-file': './src/get-file.ts',
	'./list-file-versions': './src/list-file-versions.ts',
	'./search-exercises': './src/search-exercises.ts',
	'./log-set': './src/log-set.ts',
	'./log-session': './src/log-session.ts',
	'./log-review': './src/log-review.ts',
	'./undo-last-write': './src/undo-last-write.ts',
}

const trainerHubMcpTools = {
	getContext: {
		export: './get-context',
		description: 'Read current training context.',
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	getToday: {
		export: './get-today',
		description: 'Get today’s workouts.',
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	getFile: {
		export: './get-file',
		description: 'Read a training file.',
		inputSchema: {
			type: 'object',
			properties: { path: { type: 'string', minLength: 1 } },
			required: ['path'],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	listFileVersions: {
		export: './list-file-versions',
		description: 'List versions of a training file.',
		inputSchema: {
			type: 'object',
			properties: { path: { type: 'string', minLength: 1 } },
			required: ['path'],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	searchExercises: {
		export: './search-exercises',
		description: 'Search exercises.',
		inputSchema: {
			type: 'object',
			properties: { query: { type: 'string', minLength: 1 } },
			required: ['query'],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	logSet: {
		export: './log-set',
		description: 'Log an exercise set.',
		inputSchema: {
			type: 'object',
			properties: { exercise: { type: 'string' }, reps: { type: 'integer' } },
			required: ['exercise', 'reps'],
			additionalProperties: false,
		},
		annotations: { destructiveHint: false },
	},
	logSession: {
		export: './log-session',
		description: 'Log a workout session.',
		inputSchema: {
			type: 'object',
			properties: { sessionId: { type: 'string' } },
			required: ['sessionId'],
			additionalProperties: false,
		},
		annotations: { destructiveHint: false },
	},
	logReview: {
		export: './log-review',
		description: 'Log a training review.',
		inputSchema: {
			type: 'object',
			properties: { summary: { type: 'string' } },
			required: ['summary'],
			additionalProperties: false,
		},
		annotations: { destructiveHint: false },
	},
	undoLastWrite: {
		export: './undo-last-write',
		description: 'Undo the last logged mutation.',
		inputSchema: {
			type: 'object',
			properties: { confirm: { type: 'boolean' } },
			required: ['confirm'],
			additionalProperties: false,
		},
		annotations: { destructiveHint: true },
	},
}

function makeSourceFiles(packageJsonContent: string): Map<string, string> {
	const files = new Map<string, string>([['package.json', packageJsonContent]])
	for (const target of Object.values(trainerHubExports)) {
		files.set(
			target.replace(/^\.\//, ''),
			'export default async function run() {\n  return { ok: true }\n}\n',
		)
	}
	files.set(
		'src/secret-provider.ts',
		'export default async function secretProvider() {\n  return { value: "x" }\n}\n',
	)
	files.set('src/types.d.ts', 'export type Contract = { ok: boolean }\n')
	return withRequiredPackageDocs(files)
}

async function runChecks(packageJsonContent: string) {
	const files = makeSourceFiles(packageJsonContent)
	for (const build of [
		mockModule.buildKodyAppBundle,
		mockModule.buildKodyModuleBundle,
		mockModule.buildKodyImportableModuleBundle,
	]) {
		build.mockReset()
		build.mockResolvedValue({
			mainModule: 'dist/out.js',
			modules: { 'dist/out.js': 'export default async function run() {}' },
			dependencies: [],
		})
	}
	const snapshotFiles = new Map(files)
	const snapshot = {
		read: vi.fn((path: string) => snapshotFiles.get(path) ?? null),
	}
	mockModule.createFileSystemSnapshot.mockResolvedValue(snapshot)
	mockModule.createTypescriptLanguageService.mockResolvedValue({
		fileSystem: { ...snapshot, write: vi.fn() },
		languageService: {
			dispose: vi.fn(),
			getSemanticDiagnostics: vi.fn(() => []),
		},
	})
	return await runRepoChecks({
		workspace: {
			async readFile(path: string) {
				return files.get(path) ?? null
			},
			async glob() {
				return Array.from(files.keys()).map((path) => ({
					path,
					type: 'file',
				}))
			},
		},
		manifestPath: 'package.json',
		sourceRoot: '/',
	})
}

function makePackageJson(
	input: {
		exports?: unknown
		mcpTools?: unknown
		omitMcpTools?: boolean
	} = {},
) {
	return JSON.stringify({
		name: '@cam/trainer-hub',
		exports: input.exports ?? trainerHubExports,
		kody: {
			id: 'trainer-hub',
			description: 'Personal training hub package',
			...(input.omitMcpTools
				? {}
				: {
						mcpTools: 'mcpTools' in input ? input.mcpTools : trainerHubMcpTools,
					}),
		},
	})
}

test('runRepoChecks passes a valid 9-tool @cam/trainer-hub kody.mcpTools manifest', async () => {
	const result = await runChecks(makePackageJson())
	expect(result.ok).toBe(true)
	expect(result.results.find((entry) => entry.kind === 'manifest')?.ok).toBe(
		true,
	)
	const tools = listPackageMcpTools(result.manifest!)
	expect(tools).toHaveLength(9)
	expect(
		tools
			.filter((tool) => tool.annotations?.readOnlyHint === true)
			.map((tool) => tool.name),
	).toEqual([
		'getContext',
		'getFile',
		'getToday',
		'listFileVersions',
		'searchExercises',
	])
	expect(
		tools
			.filter((tool) => tool.annotations?.destructiveHint === false)
			.map((tool) => tool.name),
	).toEqual(['logReview', 'logSession', 'logSet'])
	expect(
		tools
			.filter((tool) => tool.annotations?.destructiveHint === true)
			.map((tool) => tool.name),
	).toEqual(['undoLastWrite'])
})

test('runRepoChecks preserves packages without kody.mcpTools', async () => {
	const result = await runChecks(makePackageJson({ omitMcpTools: true }))
	expect(result.ok).toBe(true)
	expect(listPackageMcpTools(result.manifest!)).toEqual([])
})

test('runRepoChecks fails publish manifest validation on invalid kody.mcpTools declarations', async () => {
	const validTool = {
		export: './get-context',
		description: 'Read context.',
		inputSchema: { type: 'object' },
	}
	const overCap = Object.fromEntries(
		Array.from({ length: packageMcpToolsMaxCount + 1 }, (_, index) => [
			`tool_${index}`,
			validTool,
		]),
	)
	const cases: Array<[string, RegExp]> = [
		[
			makePackageJson({
				mcpTools: { broken: { ...validTool, export: './missing' } },
			}),
			/does not define export "\.\/missing"/,
		],
		[
			makePackageJson({
				exports: { './types-only': { types: './src/types.d.ts' } },
				mcpTools: { broken: { ...validTool, export: './types-only' } },
			}),
			/does not define a runtime target/,
		],
		[
			makePackageJson({
				exports: {
					'./secretProvider': './src/secret-provider.ts',
					'./alias': './src/secret-provider.ts',
				},
				mcpTools: { broken: { ...validTool, export: './secretProvider' } },
			}),
			/Sealed secret-provider exports/,
		],
		[
			makePackageJson({
				exports: {
					'./secretProvider': './src/secret-provider.ts',
					'./alias': './src/secret-provider.ts',
				},
				mcpTools: { broken: { ...validTool, export: './alias' } },
			}),
			/Sealed secret-provider exports/,
		],
		[
			makePackageJson({ mcpTools: { '': validTool } }),
			/valid MCP tool identifier/,
		],
		[
			makePackageJson({ mcpTools: { 'bad name': validTool } }),
			/valid MCP tool identifier/,
		],
		[
			makePackageJson({
				mcpTools: { broken: { ...validTool, description: '' } },
			}),
			/description|Too small/,
		],
		[
			makePackageJson({
				mcpTools: {
					broken: { ...validTool, inputSchema: { type: 'string' } },
				},
			}),
			/inputSchema must declare "type": "object"/,
		],
		[
			makePackageJson({
				mcpTools: {
					broken: {
						...validTool,
						inputSchema: {
							type: 'object',
							properties: { id: { type: 'string', $ref: '#/defs/Id' } },
						},
					},
				},
			}),
			/unsupported keyword "\$ref"/,
		],
		[
			makePackageJson({
				mcpTools: {
					broken: {
						...validTool,
						annotations: { readOnlyHint: 'yes' },
					},
				},
			}),
			/readOnlyHint|expected boolean/,
		],
		[
			makePackageJson({
				mcpTools: {
					broken: {
						...validTool,
						annotations: { customHint: true },
					},
				},
			}),
			/Unrecognized key/,
		],
		[makePackageJson({ mcpTools: overCap }), /at most 64 tools/],
	]

	for (const [content, expectedError] of cases) {
		const result = await runChecks(content)
		expect(result.ok).toBe(false)
		expect(result.manifest).toBeNull()
		expect(result.results).toEqual([
			{
				kind: 'manifest',
				ok: false,
				message: expect.stringMatching(expectedError),
			},
		])
	}
})
