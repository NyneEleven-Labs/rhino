import { afterEach, expect, test, vi } from 'vitest'
import { createTimedWaiter, type TimeoutWaiter } from './waiter-timeout.ts'

afterEach(() => {
	vi.useRealTimers()
})

test('early resolve clears the timer immediately and does not fire timeout callbacks', async () => {
	vi.useFakeTimers()
	const onTimeout = vi.fn(() => 'timed_out')
	const onCleanup = vi.fn<(waiter: TimeoutWaiter<string>) => void>()

	const { promise, waiter } = createTimedWaiter<string>({
		timeoutMs: 15 * 60_000,
		onTimeout,
		onCleanup,
	})
	expect(vi.getTimerCount()).toBe(1)

	waiter.resolve('accepted')
	expect(vi.getTimerCount()).toBe(0)
	await expect(promise).resolves.toBe('accepted')

	// Duplicate resolve/cancel and advancing time past the deadline are no-ops.
	waiter.resolve('ignored')
	waiter.cancel()
	vi.advanceTimersByTime(30 * 60_000)
	expect(onCleanup).not.toHaveBeenCalled()
	expect(onTimeout).not.toHaveBeenCalled()
	expect(vi.getTimerCount()).toBe(0)
})

test('cancel clears the timer immediately without invoking onTimeout or onCleanup', async () => {
	vi.useFakeTimers()
	const onTimeout = vi.fn(() => 'timed_out')
	const onCleanup = vi.fn<(waiter: TimeoutWaiter<string>) => void>()

	const { promise, waiter } = createTimedWaiter<string>({
		timeoutMs: 60_000,
		onTimeout,
		onCleanup,
	})
	expect(vi.getTimerCount()).toBe(1)

	let settled = false
	void promise.then(() => {
		settled = true
	})

	waiter.cancel()
	expect(vi.getTimerCount()).toBe(0)

	// Later resolve and timer advancement do nothing after cancel.
	waiter.resolve('late')
	vi.advanceTimersByTime(120_000)
	await Promise.resolve()
	expect(settled).toBe(false)
	expect(onCleanup).not.toHaveBeenCalled()
	expect(onTimeout).not.toHaveBeenCalled()
	expect(vi.getTimerCount()).toBe(0)
})

test('timeout expiry invokes onCleanup before resolving with onTimeout', async () => {
	vi.useFakeTimers()
	const events: Array<string> = []
	let cleanedWaiter: TimeoutWaiter<string> | null = null

	const { promise, waiter } = createTimedWaiter<string>({
		timeoutMs: 5_000,
		onCleanup: (entry) => {
			cleanedWaiter = entry
			events.push('cleanup')
		},
		onTimeout: () => {
			events.push('timeout')
			return 'expired'
		},
	})
	expect(vi.getTimerCount()).toBe(1)

	vi.advanceTimersByTime(4_999)
	expect(events).toEqual([])
	expect(vi.getTimerCount()).toBe(1)

	vi.advanceTimersByTime(1)
	expect(vi.getTimerCount()).toBe(0)
	expect(cleanedWaiter).toBe(waiter)
	expect(events).toEqual(['cleanup', 'timeout'])
	await expect(promise).resolves.toBe('expired')

	// Late settlement attempts after timeout are ignored.
	waiter.resolve('late')
	waiter.cancel()
	expect(events).toEqual(['cleanup', 'timeout'])
})

test('negative timeoutMs clamps to zero and settles cleanly', async () => {
	vi.useFakeTimers()
	const onCleanup = vi.fn<(waiter: TimeoutWaiter<boolean>) => void>()
	const { promise, waiter } = createTimedWaiter<boolean>({
		timeoutMs: -250,
		onTimeout: () => false,
		onCleanup,
	})
	expect(vi.getTimerCount()).toBe(1)

	vi.advanceTimersByTime(0)
	expect(vi.getTimerCount()).toBe(0)
	expect(onCleanup).toHaveBeenCalledWith(waiter)
	await expect(promise).resolves.toBe(false)
})
