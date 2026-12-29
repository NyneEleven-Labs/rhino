import { expect, test } from 'vitest'
import { fsyncGeneratedDir } from './build-guide-catalog-modules.ts'

function codedError(code: string): Error & { code: string } {
	return Object.assign(new Error(code), { code })
}

function makeFakeOpenDir(syncError?: Error) {
	let closed = false
	const openDir = async () => ({
		async sync() {
			if (syncError) throw syncError
		},
		async close() {
			closed = true
		},
	})
	return {
		openDir,
		wasClosed: () => closed,
	}
}

test('fsyncGeneratedDir ignores EPERM and EINVAL on win32 and closes handle', async () => {
	for (const code of ['EPERM', 'EINVAL'] as const) {
		const fake = makeFakeOpenDir(codedError(code))
		await expect(
			fsyncGeneratedDir('C:\\repo\\generated', {
				platform: 'win32',
				openDir: fake.openDir,
			}),
		).resolves.toBeUndefined()
		expect(fake.wasClosed()).toBe(true)
	}
})

test('fsyncGeneratedDir rethrows other errors on win32 and EPERM/EINVAL on POSIX', async () => {
	const eio = makeFakeOpenDir(codedError('EIO'))
	await expect(
		fsyncGeneratedDir('C:\\repo\\generated', {
			platform: 'win32',
			openDir: eio.openDir,
		}),
	).rejects.toThrow('EIO')
	expect(eio.wasClosed()).toBe(true)

	for (const code of ['EPERM', 'EINVAL'] as const) {
		const posix = makeFakeOpenDir(codedError(code))
		await expect(
			fsyncGeneratedDir('/repo/generated', {
				platform: 'linux',
				openDir: posix.openDir,
			}),
		).rejects.toThrow(code)
		expect(posix.wasClosed()).toBe(true)
	}
})
