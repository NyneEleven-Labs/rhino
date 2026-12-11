import { expect, test } from 'vitest'
import { readRootPackage } from '#worker/package-runtime/module-graph-workspace.ts'
import {
	buildPackageSearchDocument,
	buildPackageSearchProjection,
	getPackageMcpTool,
	listPackageMcpTools,
	parseAuthoredPackageJson,
} from './manifest.ts'
import {
	packageMcpToolDescriptionMaxLength,
	packageMcpToolNameMaxLength,
	packageMcpToolsMaxCount,
	packageMcpToolTitleMaxLength,
} from './types.ts'

const trainerHubExports = {
	'./get-context': './src/get-context.ts',
	'./get-today': {
		import: './src/get-today.ts',
		types: './src/get-today.d.ts',
	},
	'./get-file': { default: './src/get-file.ts' },
	'./list-file-versions': './src/list-file-versions.ts',
	'./search-exercises': './src/search-exercises.ts',
	'./log-set': './src/log-set.ts',
	'./log-session': './src/log-session.ts',
	'./log-review': './src/log-review.ts',
	'./undo-last-write': './src/undo-last-write.ts',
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
		description: ' Read the current training context and active program. ',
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

function makeManifestContent(
	input: {
		name?: string
		exports?: unknown
		mcpTools?: unknown
		omitMcpTools?: boolean
	} = {},
) {
	return JSON.stringify({
		name: input.name ?? '@cam/trainer-hub',
		exports: input.exports ?? trainerHubExports,
		kody: {
			id: (input.name ?? '@cam/trainer-hub').split('/').pop(),
			description: 'Personal training hub package',
			...(input.omitMcpTools
				? {}
				: {
						mcpTools: 'mcpTools' in input ? input.mcpTools : trainerHubMcpTools,
					}),
		},
	})
}

test('parses valid 9-tool @cam/trainer-hub kody.mcpTools manifest and exposes normalized sorted metadata', () => {
	for (const mode of ['authoring', 'published'] as const) {
		const manifest = parseAuthoredPackageJson({
			content: makeManifestContent(),
			manifestPath: 'package.json',
			mode,
		})
		const tools = listPackageMcpTools(manifest)
		expect(tools.map((tool) => tool.name)).toEqual([
			'getContext',
			'getFile',
			'getToday',
			'listFileVersions',
			'logReview',
			'logSession',
			'logSet',
			'searchExercises',
			'undoLastWrite',
		])
		expect(
			tools
				.filter((tool) => tool.annotations?.readOnlyHint === true)
				.map((t) => t.name),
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
				.map((t) => t.name),
		).toEqual(['logReview', 'logSession', 'logSet'])
		expect(
			tools
				.filter((tool) => tool.annotations?.destructiveHint === true)
				.map((t) => t.name),
		).toEqual(['undoLastWrite'])

		const getContext = getPackageMcpTool(manifest, 'getContext')
		expect(getContext).toEqual({
			name: 'getContext',
			exportName: './get-context',
			description: 'Read the current training context and active program.',
			inputSchema: {
				type: 'object',
				properties: {},
				additionalProperties: false,
			},
			annotations: {
				readOnlyHint: true,
			},
		})
		expect(getPackageMcpTool(manifest, 'undoLastWrite')?.title).toBe(
			'Undo Last Write',
		)
		expect(getPackageMcpTool(manifest, 'missingTool')).toBeNull()
		expect(getPackageMcpTool(manifest, 'toString')).toBeNull()
		expect(getPackageMcpTool(manifest, 'constructor')).toBeNull()
		expect(getPackageMcpTool(manifest, '__proto__')).toBeNull()

		// Cloned schema protects the manifest from downstream mutation.
		getContext!.inputSchema['additionalProperties'] = true
		expect(
			getPackageMcpTool(manifest, 'getContext')?.inputSchema[
				'additionalProperties'
			],
		).toBe(false)
	}
})

test('normalizes root ./ export, empty annotations, max-length tool names, and empty mcpTools map', () => {
	const maxToolName = 'a'.repeat(packageMcpToolNameMaxLength)
	const manifest = parseAuthoredPackageJson({
		content: makeManifestContent({
			name: '@acme/tools',
			exports: { '.': './src/index.ts', './extra': './src/extra.ts' },
			mcpTools: {
				[maxToolName]: {
					export: './',
					title: '  Root Tool  ',
					description: '  Calls root export.  ',
					inputSchema: { type: 'object' },
					annotations: {},
				},
				fullHints: {
					export: './extra',
					description: 'All standard MCP annotation hints.',
					inputSchema: {
						type: 'object',
						properties: {
							mode: { enum: ['fast', 'accurate'] },
							tag: { const: 'v1' },
						},
					},
					annotations: {
						title: '  Full Hints Title  ',
						readOnlyHint: false,
						destructiveHint: true,
						idempotentHint: false,
						openWorldHint: true,
					},
				},
			},
		}),
	})

	expect(listPackageMcpTools(manifest)).toEqual([
		{
			name: maxToolName,
			exportName: '.',
			title: 'Root Tool',
			description: 'Calls root export.',
			inputSchema: { type: 'object' },
		},
		{
			name: 'fullHints',
			exportName: './extra',
			description: 'All standard MCP annotation hints.',
			inputSchema: {
				type: 'object',
				properties: {
					mode: { enum: ['fast', 'accurate'] },
					tag: { const: 'v1' },
				},
			},
			annotations: {
				title: 'Full Hints Title',
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: true,
			},
		},
	])

	const emptyTools = parseAuthoredPackageJson({
		content: makeManifestContent({ mcpTools: {} }),
	})
	expect(listPackageMcpTools(emptyTools)).toEqual([])
})

test('buildPackageSearchProjection and buildPackageSearchDocument include mcpTools when declared without altering manifests without them', () => {
	const withTools = parseAuthoredPackageJson({
		content: makeManifestContent(),
	})
	const projectionWithTools = buildPackageSearchProjection(withTools)
	expect(projectionWithTools.mcpTools).toEqual(listPackageMcpTools(withTools))
	const docWithTools = buildPackageSearchDocument(projectionWithTools)
	expect(docWithTools).toContain('mcp-tool:getContext ./get-context')
	expect(docWithTools).toContain(
		'mcp-tool:undoLastWrite ./undo-last-write Undo Last Write',
	)

	const withoutTools = parseAuthoredPackageJson({
		content: makeManifestContent({ omitMcpTools: true }),
	})
	const projectionWithoutTools = buildPackageSearchProjection(withoutTools)
	expect(projectionWithoutTools.mcpTools).toEqual([])
	const docWithoutTools = buildPackageSearchDocument(projectionWithoutTools)
	expect(docWithoutTools).not.toContain('mcp-tool:')
	const { mcpTools: _ignored, ...legacyProjection } = projectionWithoutTools
	expect(buildPackageSearchDocument(legacyProjection)).toBe(docWithoutTools)
})

test('rejects invalid kody.mcpTools declarations in authoring mode', () => {
	const validTool = {
		export: './get-context',
		description: 'Valid tool.',
		inputSchema: { type: 'object' },
	}
	const reject = (content: string, expectedError: RegExp) => {
		expect(() => parseAuthoredPackageJson({ content })).toThrow(expectedError)
	}

	// Non-object mcpTools.
	for (const badMap of [null, [], 'getContext', 42, true]) {
		reject(
			makeManifestContent({ mcpTools: badMap }),
			/kody\.mcpTools must be an object map keyed by MCP tool name/,
		)
	}

	// Invalid tool names.
	for (const badName of [
		'',
		'  ',
		' getContext',
		'getContext ',
		'get context',
		'get/context',
		'get:context',
		'.hidden',
		'-flag',
		'_private',
		'constructor',
		'prototype',
		'a'.repeat(packageMcpToolNameMaxLength + 1),
	]) {
		reject(
			makeManifestContent({ mcpTools: { [badName]: validTool } }),
			/valid MCP tool identifier/,
		)
	}

	// Raw JSON `"__proto__"` key.
	reject(
		`{
			"name": "@cam/trainer-hub",
			"exports": ${JSON.stringify(trainerHubExports)},
			"kody": {
				"id": "trainer-hub",
				"description": "Personal training hub package",
				"mcpTools": {
					"__proto__": ${JSON.stringify(validTool)}
				}
			}
		}`,
		/valid MCP tool identifier/,
	)

	// Tool count cap (64 ok, 65 fails).
	const atCap = Object.fromEntries(
		Array.from({ length: packageMcpToolsMaxCount }, (_, index) => [
			`tool_${index}`,
			validTool,
		]),
	)
	expect(
		listPackageMcpTools(
			parseAuthoredPackageJson({
				content: makeManifestContent({ mcpTools: atCap }),
			}),
		),
	).toHaveLength(packageMcpToolsMaxCount)
	const overCap = { ...atCap, tool_over: validTool }
	reject(
		makeManifestContent({ mcpTools: overCap }),
		/kody\.mcpTools can declare at most 64 tools/,
	)

	// Tool entry field errors.
	reject(
		makeManifestContent({
			mcpTools: {
				t: { export: './get-context', inputSchema: { type: 'object' } },
			},
		}),
		/description/,
	)
	reject(
		makeManifestContent({
			mcpTools: {
				t: { ...validTool, description: '   ' },
			},
		}),
		/Too small/,
	)
	reject(
		makeManifestContent({
			mcpTools: {
				t: {
					...validTool,
					description: 'a'.repeat(packageMcpToolDescriptionMaxLength + 1),
				},
			},
		}),
		/Too big/,
	)
	reject(
		makeManifestContent({
			mcpTools: {
				t: { ...validTool, title: '  ' },
			},
		}),
		/Too small/,
	)
	reject(
		makeManifestContent({
			mcpTools: {
				t: {
					...validTool,
					title: 'a'.repeat(packageMcpToolTitleMaxLength + 1),
				},
			},
		}),
		/Too big/,
	)
	reject(
		makeManifestContent({
			mcpTools: {
				t: { ...validTool, readOnlyHint: true },
			},
		}),
		/Unrecognized key/,
	)

	// Invalid inputSchema shapes and unsupported JSON Schema keywords.
	for (const badSchema of [undefined, null, 'object', [], 1]) {
		reject(
			makeManifestContent({
				mcpTools: { t: { ...validTool, inputSchema: badSchema } },
			}),
			/inputSchema must be a JSON object schema/,
		)
	}
	for (const nonObjectRoot of [
		{},
		{ type: 'string' },
		{ type: 'array' },
		{ type: ['object', 'null'] },
	]) {
		reject(
			makeManifestContent({
				mcpTools: { t: { ...validTool, inputSchema: nonObjectRoot } },
			}),
			/inputSchema must declare "type": "object"/,
		)
	}
	for (const unsupported of [
		{ type: 'object', $ref: '#/defs/Input' },
		{
			type: 'object',
			properties: { id: { type: 'string', pattern: '^[a-z]+$' } },
		},
		{
			type: 'object',
			properties: { email: { type: 'string', format: 'email' } },
		},
		{ type: 'object', oneOf: [{ type: 'object' }] },
		{ type: 'object', $defs: {} },
		{ type: 'object', additionalProperties: { type: 'string' } },
		{ type: 'object', properties: { tag: { enum: [] } } },
		{ type: 'object', properties: { tag: { type: 'string', minLength: -1 } } },
	]) {
		reject(
			makeManifestContent({
				mcpTools: { t: { ...validTool, inputSchema: unsupported } },
			}),
			/inputSchema is not a supported JSON Schema subset/,
		)
	}

	// Invalid annotations.
	for (const badAnnotations of [
		null,
		[],
		true,
		{ readOnly: true },
		{ unknownHint: true },
		{ readOnlyHint: 'true' },
		{ destructiveHint: 0 },
		{ idempotentHint: null },
		{ openWorldHint: 1 },
		{ title: '' },
		{ title: '   ' },
		{ title: 123 },
		{ title: 'a'.repeat(packageMcpToolTitleMaxLength + 1) },
	]) {
		reject(
			makeManifestContent({
				mcpTools: { t: { ...validTool, annotations: badAnnotations } },
			}),
			/annotations|Unrecognized key|expected|Too small|Too big/,
		)
	}

	// Export target validation errors.
	reject(
		makeManifestContent({
			mcpTools: { t: { ...validTool, export: '   ' } },
		}),
		/export/,
	)
	reject(
		makeManifestContent({
			mcpTools: { t: { ...validTool, export: './missing-export' } },
		}),
		/does not define export "\.\/missing-export"/,
	)
	reject(
		makeManifestContent({
			exports: { './types-only': { types: './src/types.d.ts' } },
			mcpTools: { t: { ...validTool, export: './types-only' } },
		}),
		/does not define a runtime target/,
	)
	for (const sealedExport of ['./secretProvider', 'secretProvider']) {
		reject(
			makeManifestContent({
				exports: { './secretProvider': './src/secret-provider.ts' },
				mcpTools: { t: { ...validTool, export: sealedExport } },
			}),
			/Sealed secret-provider exports can only run at the fetch boundary/,
		)
	}
	reject(
		makeManifestContent({
			exports: {
				'./secretProvider': './src/secret-provider.ts',
				'./alias': './src/secret-provider.ts',
			},
			mcpTools: { t: { ...validTool, export: './alias' } },
		}),
		/Sealed secret-provider exports can only run at the fetch boundary/,
	)
	for (const aliasTarget of [
		'./src/./secret-provider.ts',
		'./src/nested/../secret-provider.ts',
	]) {
		reject(
			makeManifestContent({
				exports: {
					'./secretProvider': './src/secret-provider.ts',
					'./alias': aliasTarget,
				},
				mcpTools: { t: { ...validTool, export: './alias' } },
			}),
			/Sealed secret-provider exports can only run at the fetch boundary/,
		)
	}
	for (const aliasExport of ['./alias-default', './alias-cond']) {
		reject(
			makeManifestContent({
				exports: {
					'./secretProvider': {
						import: './src/secret-a.ts',
						default: './src/secret-b.ts',
					},
					'./alias-default': './src/secret-b.ts',
					'./alias-cond': {
						import: './src/safe.ts',
						default: './src/secret-a.ts',
					},
				},
				mcpTools: { t: { ...validTool, export: aliasExport } },
			}),
			/Sealed secret-provider exports can only run at the fetch boundary/,
		)
	}
})

test('preserves backwards compatibility for manifests without mcpTools and does not brick published snapshots with invalid historical mcpTools', () => {
	const withoutToolsContent = makeManifestContent({ omitMcpTools: true })
	for (const mode of ['authoring', 'published'] as const) {
		const manifest = parseAuthoredPackageJson({
			content: withoutToolsContent,
			mode,
		})
		expect(manifest.kody.mcpTools).toBeUndefined()
		expect(listPackageMcpTools(manifest)).toEqual([])
	}

	const invalidHistoricalCases: Array<string> = [
		makeManifestContent({ mcpTools: 'legacy-string' }),
		makeManifestContent({ mcpTools: ['getContext'] }),
		makeManifestContent({
			mcpTools: {
				'bad name': {
					export: './get-context',
					description: 'Bad tool name',
					inputSchema: { type: 'object' },
				},
			},
		}),
		`{
			"name": "@cam/trainer-hub",
			"exports": ${JSON.stringify(trainerHubExports)},
			"kody": {
				"id": "trainer-hub",
				"description": "Personal training hub package",
				"mcpTools": {
					"__proto__": {
						"export": "./get-context",
						"description": "Proto key",
						"inputSchema": { "type": "object" }
					}
				}
			}
		}`,
		makeManifestContent({
			mcpTools: {
				t: {
					export: './get-context',
					description: 'Unsupported schema',
					inputSchema: {
						type: 'object',
						properties: { q: { type: 'string', pattern: '^a+$' } },
					},
				},
			},
		}),
		makeManifestContent({
			mcpTools: {
				t: {
					export: './get-context',
					description: 'Bad annotations',
					inputSchema: { type: 'object' },
					annotations: { unknownHint: true },
				},
			},
		}),
		makeManifestContent({
			mcpTools: {
				t: {
					export: './missing',
					description: 'Missing export',
					inputSchema: { type: 'object' },
				},
			},
		}),
		makeManifestContent({
			exports: { './types-only': { types: './src/types.d.ts' } },
			mcpTools: {
				t: {
					export: './types-only',
					description: 'Types-only export',
					inputSchema: { type: 'object' },
				},
			},
		}),
		makeManifestContent({
			exports: {
				'./secretProvider': './src/secret-provider.ts',
				'./alias': './src/secret-provider.ts',
			},
			mcpTools: {
				t: {
					export: './alias',
					description: 'Aliased sealed export',
					inputSchema: { type: 'object' },
				},
			},
		}),
	]

	for (const content of invalidHistoricalCases) {
		const published = parseAuthoredPackageJson({ content, mode: 'published' })
		expect(published.kody.mcpTools).toBeUndefined()
		expect(listPackageMcpTools(published)).toEqual([])
		expect(published.kody.id).toBe('trainer-hub')

		const rootPkg = readRootPackage({ 'package.json': content })
		expect(rootPkg).not.toBeNull()
		expect(rootPkg?.manifest.kody.mcpTools).toBeUndefined()
		expect(listPackageMcpTools(rootPkg!.manifest)).toEqual([])
	}
})
