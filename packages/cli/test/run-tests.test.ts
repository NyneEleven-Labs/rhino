import assert from 'node:assert/strict'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
	buildTestCommandArgs,
	resolveTestArgs,
	testEnv,
} from '../scripts/run-tests.mjs'

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('package.json test scripts use the cross-platform node launcher', () => {
	const pkg = JSON.parse(
		readFileSync(path.join(cliRoot, 'package.json'), 'utf8'),
	) as { scripts: Record<string, string> }
	assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs')
	assert.match(pkg.scripts['test:windows'], /^node scripts\/run-tests\.mjs /)
	assert.doesNotMatch(pkg.scripts.test, /^[A-Z_]+=/m)
	assert.doesNotMatch(pkg.scripts['test:windows'], /^[A-Z_]+=/m)
})

test('testEnv sets required isolated CLI test environment variables', () => {
	assert.deepEqual(testEnv, {
		KODY_CLI_CREDENTIAL_STORE: 'file',
		KODY_DEV_STUB_RUNTIME: '1',
		KODY_SKIP_SKILL_REFRESH: '1',
		KODY_SKIP_GIT_HELPER_REFRESH: '1',
	})
})

test('resolveTestArgs discovers sorted test/*.test.ts files by default', () => {
	const tempRoot = mkdtempSync(path.join(tmpdir(), 'kody-cli-run-tests-'))
	try {
		const testDir = path.join(tempRoot, 'test')
		mkdirSync(testDir)
		writeFileSync(path.join(testDir, 'zeta.test.ts'), '')
		writeFileSync(path.join(testDir, 'alpha.test.ts'), '')
		writeFileSync(path.join(testDir, '.hidden.test.ts'), '')
		writeFileSync(path.join(testDir, 'helper.ts'), '')

		assert.deepEqual(resolveTestArgs([], tempRoot), [
			path.join('test', 'alpha.test.ts'),
			path.join('test', 'zeta.test.ts'),
		])
		assert.deepEqual(resolveTestArgs(['--test-name-pattern=foo'], tempRoot), [
			'--test-name-pattern=foo',
			path.join('test', 'alpha.test.ts'),
			path.join('test', 'zeta.test.ts'),
		])
		assert.deepEqual(
			resolveTestArgs(['--test-name-pattern', 'foo'], tempRoot),
			[
				'--test-name-pattern',
				'foo',
				path.join('test', 'alpha.test.ts'),
				path.join('test', 'zeta.test.ts'),
			],
		)
		assert.deepEqual(resolveTestArgs(['test/only.test.ts'], tempRoot), [
			'test/only.test.ts',
		])
	} finally {
		rmSync(tempRoot, { recursive: true, force: true })
	}
})

test('buildTestCommandArgs passes --import tsx and --test flags', () => {
	assert.deepEqual(buildTestCommandArgs(['test/a.test.ts']), [
		'--import',
		'tsx',
		'--test',
		'--test-timeout=300000',
		'--test-force-exit',
		'test/a.test.ts',
	])
})
