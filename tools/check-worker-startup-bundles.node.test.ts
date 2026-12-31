import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import {
	collectStartupBundleOverages,
	readOriginStartupEntry,
	readStartupBundleBudget,
} from './check-worker-startup-bundles.ts'

test('bundle budget file rejects non-integer and infinite ceilings', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'startup-bundle-budget-'))
	try {
		const budgetPath = path.join(dir, 'budget.json')
		await writeFile(
			budgetPath,
			JSON.stringify({
				origin: 1,
				platform: Number.POSITIVE_INFINITY,
				runtime: 1,
			}),
		)
		await expect(readStartupBundleBudget(budgetPath)).rejects.toThrow(
			/Invalid startup bundle budget for platform/,
		)
		await writeFile(
			budgetPath,
			JSON.stringify({ origin: 1.5, platform: 1, runtime: 1 }),
		)
		await expect(readStartupBundleBudget(budgetPath)).rejects.toThrow(
			/Invalid startup bundle budget for origin/,
		)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('byte overages are collected for reporting instead of treated as fatal', () => {
	expect(
		collectStartupBundleOverages([
			{ name: 'runtime', size: 3_912_588, maxEntryBytes: 3_912_500 },
		]),
	).toHaveLength(1)
	expect(
		collectStartupBundleOverages([
			{ name: 'runtime', size: 3_912_500, maxEntryBytes: 3_912_500 },
		]),
	).toEqual([])
})

test('readOriginStartupEntry follows static imports when Rolldown omits index.js.map', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'startup-entry-facade-'))
	try {
		const assetsDir = path.join(dir, 'assets')
		await mkdir(assetsDir, { recursive: true })
		const entryPath = path.join(dir, 'index.js')
		const workerChunk = path.join(assetsDir, 'worker-entry-abc123.js')
		const helperChunk = path.join(assetsDir, 'helper-xyz789.js')
		await writeFile(
			entryPath,
			'import{a}from"./assets/helper-xyz789.js";import{b}from"./assets/worker-entry-abc123.js";export{a,b};\n',
		)
		await writeFile(workerChunk, 'export const b = 1;\n')
		await writeFile(
			`${workerChunk}.map`,
			JSON.stringify({ version: 3, sources: ['packages/worker/src/entry.ts'] }),
		)
		await writeFile(
			helperChunk,
			'export const a = "much longer helper chunk";\n',
		)
		await writeFile(
			`${helperChunk}.map`,
			JSON.stringify({
				version: 3,
				sources: ['packages/worker/src/helper.ts'],
			}),
		)

		const result = await readOriginStartupEntry({
			entryPath,
			sourceMapPath: `${entryPath}.map`,
		})
		expect(result.entryPath).toBe(workerChunk)
		expect(result.sourceMapPath).toBe(`${workerChunk}.map`)
		expect(result.sourceMapTexts).toHaveLength(2)

		await writeFile(
			`${entryPath}.map`,
			JSON.stringify({
				version: 3,
				sources: ['packages/worker/src/direct.ts'],
			}),
		)
		const direct = await readOriginStartupEntry({
			entryPath,
			sourceMapPath: `${entryPath}.map`,
		})
		expect(direct.entryPath).toBe(entryPath)
		expect(direct.sourceMapPath).toBe(`${entryPath}.map`)
		expect(direct.sourceMapTexts).toHaveLength(1)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
