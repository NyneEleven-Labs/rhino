export type WorkflowRunStatus =
	| 'queued'
	| 'running'
	| 'paused'
	| 'waiting'
	| 'waitingForPause'
	| 'unknown'
	| 'complete'
	| 'errored'
	| 'terminated'
	| 'cancelled'

export const activeWorkflowStatusValues = [
	'queued',
	'running',
	'paused',
	'waiting',
	'waitingForPause',
	'unknown',
] as const satisfies ReadonlyArray<WorkflowRunStatus>

export const terminalWorkflowStatusValues = [
	'complete',
	'errored',
	'terminated',
	'cancelled',
] as const satisfies ReadonlyArray<WorkflowRunStatus>

/**
 * Terminal statuses that mean the durable work did not succeed. `complete` is
 * excluded so a finished run can still satisfy same-key replay. Callers that
 * re-dispatch a failed run use this set so cancelled stays aligned with the
 * cancel projection.
 */
/**
 * Inline workflow code throws an error whose message starts with this prefix
 * to fail its step once, without retries, when the outcome is final (for
 * example failed publish checks). The run ends `errored` with the rest of the
 * message as `last_error`, so a same-key retry starts a fresh run.
 */
export const terminalInlineWorkflowErrorPrefix = 'kody-terminal: '

export const deadTerminalWorkflowStatusValues =
	terminalWorkflowStatusValues.filter((status) => status !== 'complete')

export function isDeadTerminalWorkflowStatus(
	status: string | null | undefined,
): boolean {
	return (
		status != null &&
		(deadTerminalWorkflowStatusValues as ReadonlyArray<string>).includes(status)
	)
}

/**
 * Cloudflare Workflows can report `'running'` while
 * `DynamicCallableWorkflowBase` is sleeping on `step.sleepUntil(runAt)`.
 * Normalize that premature `'running'` status to `'waiting'` until `runAt`
 * arrives, without masking terminal or paused statuses.
 */
export function normalizeWorkflowEngineStatusForRunAt(input: {
	status: string | undefined
	runAt: string
	nowMs?: number
}): string | undefined {
	if (input.status !== 'running') return input.status
	const runAtMs = Date.parse(input.runAt)
	const nowMs = input.nowMs ?? Date.now()
	if (Number.isFinite(runAtMs) && runAtMs > nowMs) {
		return 'waiting'
	}
	return input.status
}
