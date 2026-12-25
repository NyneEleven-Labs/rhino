export type TimeoutWaiter<T> = {
	resolve: (value: T) => void
	cancel: () => void
}

/**
 * Creates a one-shot waiter backed by a timer that is cleared immediately on
 * early resolution, explicit cancellation, or timeout expiry so no dangling
 * timeout handle keeps a Durable Object awake after the waiter settles.
 */
export function createTimedWaiter<T>(input: {
	timeoutMs: number
	onTimeout: () => T
	onCleanup: (waiter: TimeoutWaiter<T>) => void
}): {
	promise: Promise<T>
	waiter: TimeoutWaiter<T>
} {
	let settled = false
	let resolvePromise!: (value: T) => void
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve
	})
	const waiter: TimeoutWaiter<T> = {
		resolve(value: T) {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolvePromise(value)
		},
		cancel() {
			if (settled) return
			settled = true
			clearTimeout(timer)
		},
	}
	const timer = setTimeout(
		() => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			input.onCleanup(waiter)
			resolvePromise(input.onTimeout())
		},
		Math.max(0, input.timeoutMs),
	)
	return { promise, waiter }
}
