import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DurableObject } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import { ExecutionContextSessionV1 } from './session-do.ts'

test('ExecutionContextSessionV1 is a direct DurableObject subclass without Sentry DO instrumentation', () => {
	expect(Object.getPrototypeOf(ExecutionContextSessionV1)).toBe(DurableObject)

	const source = readFileSync(
		resolve(import.meta.dirname, './session-do.ts'),
		'utf8',
	)
	expect(source).not.toContain('instrumentDurableObjectWithSentry')
	expect(source).not.toContain('@sentry/cloudflare')
	expect(source).not.toMatch(/\bsetTimeout\s*\(/)
	expect(source).toContain('ctx.setWebSocketAutoResponse(')
	expect(source).toContain('this.ctx.acceptWebSocket(')
})
