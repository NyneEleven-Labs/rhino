#!/usr/bin/env node
// Cross-platform launcher for @kodycodes/cli tests. Replaces inline POSIX env
// prefixes (`VAR=val tsx --test`) and shell globs (`test/*.test.ts`) so
// `npm run cli:validate` and `npm run test:windows` work under Windows cmd.exe
// as well as POSIX shells without adding a dependency.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packageRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
)

export const testEnv = {
	KODY_CLI_CREDENTIAL_STORE: 'file',
	KODY_DEV_STUB_RUNTIME: '1',
	KODY_SKIP_SKILL_REFRESH: '1',
	KODY_SKIP_GIT_HELPER_REFRESH: '1',
}

export function resolveTestArgs(args, root = packageRoot) {
	if (args.some((arg) => !arg.startsWith('-') && arg.endsWith('.ts'))) {
		return args
	}
	const testDir = path.join(root, 'test')
	const files = readdirSync(testDir)
		.filter((name) => !name.startsWith('.') && name.endsWith('.test.ts'))
		.sort()
		.map((name) => path.join('test', name))
	return [...args, ...files]
}

export function buildTestCommandArgs(files) {
	return [
		'--import',
		'tsx',
		'--test',
		'--test-timeout=300000',
		'--test-force-exit',
		...files,
	]
}

function isExecutedDirectly() {
	const entry = process.argv[1]
	if (!entry || !existsSync(entry)) return false
	return (
		pathToFileURL(realpathSync(entry)).href ===
		pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
	)
}

if (isExecutedDirectly()) {
	const resolvedArgs = resolveTestArgs(process.argv.slice(2))
	const result = spawnSync(
		process.execPath,
		buildTestCommandArgs(resolvedArgs),
		{
			cwd: packageRoot,
			env: { ...process.env, ...testEnv },
			stdio: 'inherit',
		},
	)
	if (result.error) throw result.error
	process.exit(result.status ?? 1)
}
