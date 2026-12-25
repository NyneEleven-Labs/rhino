export const mcpClientHubIdleDisconnectMs = 2 * 60_000

export type McpHubIdleAlarmDecision =
	| { action: 'noop' }
	| { action: 'reschedule'; at: number }
	| { action: 'disconnect' }

/**
 * Decides what `McpClientHub.alarm()` should do when an idle-disconnect alarm
 * fires: ignore empty hubs, reschedule around in-flight RPCs/locks or recent
 * activity, and disconnect once the idle window has elapsed.
 */
export function evaluateMcpHubIdleAlarm(input: {
	now: number
	lastActivityAt: number
	idleTimeoutMs: number
	activeRpcCount: number
	hasPendingLocks: boolean
	hasRegisteredServers: boolean
}): McpHubIdleAlarmDecision {
	if (!input.hasRegisteredServers) {
		return { action: 'noop' }
	}
	const idleTimeoutMs = Math.max(0, input.idleTimeoutMs)
	if (input.activeRpcCount > 0 || input.hasPendingLocks) {
		return { action: 'reschedule', at: input.now + idleTimeoutMs }
	}
	const disconnectAt = input.lastActivityAt + idleTimeoutMs
	if (input.now < disconnectAt) {
		return { action: 'reschedule', at: disconnectAt }
	}
	return { action: 'disconnect' }
}

/**
 * Coalesces idle-alarm writes across bursts of operational RPCs. Returns the
 * next alarm timestamp to persist via `storage.setAlarm`, or `null` when an
 * existing alarm is already scheduled within the current idle window.
 */
export function nextMcpHubIdleAlarmAt(input: {
	now: number
	idleTimeoutMs: number
	scheduledAlarmAt: number | null
}): number | null {
	const idleTimeoutMs = Math.max(0, input.idleTimeoutMs)
	const target = input.now + idleTimeoutMs
	if (
		input.scheduledAlarmAt !== null &&
		Number.isFinite(input.scheduledAlarmAt) &&
		input.scheduledAlarmAt > input.now &&
		input.scheduledAlarmAt <= target
	) {
		return null
	}
	return target
}
