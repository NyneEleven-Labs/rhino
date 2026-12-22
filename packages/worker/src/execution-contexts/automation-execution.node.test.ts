import { expect, test, vi } from 'vitest'
import type { McpCallerContext } from '@kody-internal/shared/chat.ts'
import type { RunRecordHandle } from '#worker/run-records/types.ts'
import { runAutomationOnContext } from './automation-execution.ts'
import {
	automationExecutionSchema,
	automationQueueDefaultMinutes,
	automationQueueExpiresAt,
	automationQueueMaxMinutes,
	parseAutomationExecution,
} from './automation-execution-schema.ts'
import { exportKeyForPath } from './automation-handler.ts'
import {
	automationTargetId,
	packageExportSpecifier,
} from './automation-settings.ts'

const routeExecuteMock = vi.hoisted(() => vi.fn())

vi.mock('./flag.ts', () => ({
	isExecutionContextsEnabledFor: async () => true,
}))

vi.mock('./routing.ts', async (original) => ({
	...(await original<object>()),
	routeExecute: routeExecuteMock,
}))

test('execution setting mirrors execute routing rules', () => {
	expect(
		automationExecutionSchema.safeParse({ context: 'studio' }).success,
	).toBe(true)
	expect(
		automationExecutionSchema.safeParse({ chain: ['a', 'b', 'c', 'cloud'] })
			.success,
	).toBe(true)
	expect(
		automationExecutionSchema.safeParse({
			chain: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'cloud'],
		}).success,
	).toBe(true)
	for (const bad of [
		{},
		{ fallback: 'chain' },
		{ chain: ['cloud', 'a'] },
		{ chain: ['a', 'a'] },
		{ chain: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] },
		{ context: 'a', queueMinutes: 5 },
		{
			context: 'a',
			whenOffline: 'queue',
			queueMinutes: automationQueueMaxMinutes + 1,
		},
		{ context: 'a', requires: ['gpu'] },
		{ context: 'a', extra: true },
	]) {
		expect(automationExecutionSchema.safeParse(bad).success).toBe(false)
	}
	expect(parseAutomationExecution({ chain: ['cloud', 'a'] })).toBe(null)
})

test('queue expiry defaults to an hour', () => {
	const now = 1_000_000
	expect(
		automationQueueExpiresAt({ context: 'a', whenOffline: 'queue' }, now),
	).toBe(now + automationQueueDefaultMinutes * 60_000)
	expect(
		automationQueueExpiresAt(
			{ context: 'a', whenOffline: 'queue', queueMinutes: 5 },
			now,
		),
	).toBe(now + 5 * 60_000)
})

test('maps declared handler paths to importable package exports', () => {
	const exports = {
		'.': './src/index.ts',
		'./sync': { import: './src/sync.ts' },
	}
	expect(exportKeyForPath(exports, 'src/sync.ts')).toBe('./sync')
	expect(exportKeyForPath(exports, './src/missing.ts')).toBe(null)
	expect(packageExportSpecifier('@me/pkg', './sync')).toBe('kody:@me/pkg/sync')
	expect(packageExportSpecifier('@me/pkg', '.')).toBe('kody:@me/pkg')
	expect(automationTargetId({ kind: 'job', jobId: 'job-1' })).toBe('job-1')
})

test('runAutomationOnContext forwards contextId on queued deferred runs', async () => {
	const expiresAt = Date.UTC(2026, 11, 22, 4, 0, 0)
	routeExecuteMock.mockResolvedValueOnce({
		kind: 'queued',
		runId: 'run_1',
		contextId: 'ec_123',
		contextName: 'ryzen-pilot',
		expiresAt,
		metadata: {
			id: 'ec_123',
			name: 'ryzen-pilot',
			yours: true,
			attempts: [{ target: 'ec_123', name: 'ryzen-pilot', outcome: 'queued' }],
			fellBackToCloud: false,
		},
	})

	const outcome = await runAutomationOnContext({
		env: { APP_DB: {} } as Env,
		callerContext: {
			baseUrl: 'https://kody.example',
			request: {
				actor: { userId: 'usr_1', username: 'cam' },
				org: { id: 'org_1', slug: 'acme' },
				credential: { kind: 'session', scopes: null, profileId: null },
			},
		} as unknown as McpCallerContext,
		routing: {
			setting: { context: 'ryzen-pilot', whenOffline: 'queue' },
			contextCode: 'export default () => {}',
		},
		runRecord: { id: 'run_1' } as RunRecordHandle,
		params: {},
		waitMs: 5_000,
	})

	expect(outcome).toMatchObject({
		kind: 'done',
		deferred: {
			state: 'queued',
			runId: 'run_1',
			context: 'ryzen-pilot',
			contextId: 'ec_123',
			expiresAt: new Date(expiresAt).toISOString(),
		},
	})
})
