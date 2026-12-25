import { describe, expect, test } from 'vitest'
import {
	evaluateMcpHubIdleAlarm,
	mcpClientHubIdleDisconnectMs,
	nextMcpHubIdleAlarmAt,
} from './idle-disconnect.ts'

describe('evaluateMcpHubIdleAlarm', () => {
	const baseTime = 1_700_000_000_000

	test('default idle window is 2 minutes', () => {
		expect(mcpClientHubIdleDisconnectMs).toBe(2 * 60_000)
	})

	test('returns noop when no servers are registered', () => {
		expect(
			evaluateMcpHubIdleAlarm({
				now: baseTime + mcpClientHubIdleDisconnectMs + 10_000,
				lastActivityAt: baseTime,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				activeRpcCount: 0,
				hasPendingLocks: false,
				hasRegisteredServers: false,
			}),
		).toEqual({ action: 'noop' })

		expect(
			evaluateMcpHubIdleAlarm({
				now: baseTime,
				lastActivityAt: baseTime,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				activeRpcCount: 2,
				hasPendingLocks: true,
				hasRegisteredServers: false,
			}),
		).toEqual({ action: 'noop' })
	})

	test('reschedules when an operational RPC is in flight', () => {
		const now = baseTime + mcpClientHubIdleDisconnectMs + 5_000
		expect(
			evaluateMcpHubIdleAlarm({
				now,
				lastActivityAt: baseTime,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				activeRpcCount: 1,
				hasPendingLocks: false,
				hasRegisteredServers: true,
			}),
		).toEqual({
			action: 'reschedule',
			at: now + mcpClientHubIdleDisconnectMs,
		})
	})

	test('reschedules when per-server or connect locks are pending', () => {
		const now = baseTime + mcpClientHubIdleDisconnectMs + 5_000
		expect(
			evaluateMcpHubIdleAlarm({
				now,
				lastActivityAt: baseTime,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				activeRpcCount: 0,
				hasPendingLocks: true,
				hasRegisteredServers: true,
			}),
		).toEqual({
			action: 'reschedule',
			at: now + mcpClientHubIdleDisconnectMs,
		})
	})

	test('reschedules to lastActivityAt + idleTimeoutMs when activity is recent', () => {
		const lastActivityAt = baseTime + 45_000
		const now = baseTime + mcpClientHubIdleDisconnectMs
		expect(
			evaluateMcpHubIdleAlarm({
				now,
				lastActivityAt,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				activeRpcCount: 0,
				hasPendingLocks: false,
				hasRegisteredServers: true,
			}),
		).toEqual({
			action: 'reschedule',
			at: lastActivityAt + mcpClientHubIdleDisconnectMs,
		})
	})

	test('disconnects once the idle window has elapsed (at and past boundary)', () => {
		expect(
			evaluateMcpHubIdleAlarm({
				now: baseTime + mcpClientHubIdleDisconnectMs,
				lastActivityAt: baseTime,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				activeRpcCount: 0,
				hasPendingLocks: false,
				hasRegisteredServers: true,
			}),
		).toEqual({ action: 'disconnect' })

		expect(
			evaluateMcpHubIdleAlarm({
				now: baseTime + mcpClientHubIdleDisconnectMs + 1,
				lastActivityAt: baseTime,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				activeRpcCount: 0,
				hasPendingLocks: false,
				hasRegisteredServers: true,
			}),
		).toEqual({ action: 'disconnect' })
	})

	test('clamps negative idleTimeoutMs to zero', () => {
		expect(
			evaluateMcpHubIdleAlarm({
				now: baseTime,
				lastActivityAt: baseTime,
				idleTimeoutMs: -1_000,
				activeRpcCount: 0,
				hasPendingLocks: false,
				hasRegisteredServers: true,
			}),
		).toEqual({ action: 'disconnect' })

		expect(
			evaluateMcpHubIdleAlarm({
				now: baseTime,
				lastActivityAt: baseTime,
				idleTimeoutMs: -1_000,
				activeRpcCount: 1,
				hasPendingLocks: false,
				hasRegisteredServers: true,
			}),
		).toEqual({ action: 'reschedule', at: baseTime })
	})
})

describe('nextMcpHubIdleAlarmAt', () => {
	const now = 1_700_000_000_000

	test('schedules now + idleTimeoutMs when no alarm is armed', () => {
		expect(
			nextMcpHubIdleAlarmAt({
				now,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				scheduledAlarmAt: null,
			}),
		).toBe(now + mcpClientHubIdleDisconnectMs)
	})

	test('coalesces writes when an alarm is already scheduled within the idle window', () => {
		expect(
			nextMcpHubIdleAlarmAt({
				now,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				scheduledAlarmAt: now + 30_000,
			}),
		).toBeNull()

		expect(
			nextMcpHubIdleAlarmAt({
				now,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				scheduledAlarmAt: now + mcpClientHubIdleDisconnectMs,
			}),
		).toBeNull()
	})

	test('re-arms when the previously scheduled alarm is due or in the past', () => {
		expect(
			nextMcpHubIdleAlarmAt({
				now,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				scheduledAlarmAt: now,
			}),
		).toBe(now + mcpClientHubIdleDisconnectMs)

		expect(
			nextMcpHubIdleAlarmAt({
				now,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				scheduledAlarmAt: now - 5_000,
			}),
		).toBe(now + mcpClientHubIdleDisconnectMs)
	})

	test('tightens the alarm when scheduledAlarmAt is beyond now + idleTimeoutMs or non-finite', () => {
		expect(
			nextMcpHubIdleAlarmAt({
				now,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				scheduledAlarmAt: now + mcpClientHubIdleDisconnectMs + 60_000,
			}),
		).toBe(now + mcpClientHubIdleDisconnectMs)

		expect(
			nextMcpHubIdleAlarmAt({
				now,
				idleTimeoutMs: mcpClientHubIdleDisconnectMs,
				scheduledAlarmAt: Number.NaN,
			}),
		).toBe(now + mcpClientHubIdleDisconnectMs)
	})
})
