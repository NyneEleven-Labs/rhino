import { expect, test } from 'vitest'
import { fsyncDir } from './fsync-dir.ts'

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

test('fsyncDir ignores EPERM and EINVAL on win32 and closes handle', async () => {
	for (const code of ['EPERM', 'EINVAL'] as const) {
		const fake = makeFakeOpenDir(codedError(code))
		await expect(
			fsyncDir('C:\\repo\\generated', {
				platform: 'win32',
				openDir: fake.openDir,
			}),
		).resolves.toBeUndefined()
		expect(fake.wasClosed()).toBe(true)
	}
})

test('fsyncDir rethrows other errors on win32 and EPERM/EINVAL on POSIX', async () => {
	const eio = makeFakeOpenDir(codedError('EIO'))
	await expect(
		fsyncDir('C:\\repo\\generated', {
			platform: 'win32',
			openDir: eio.openDir,
		}),
	).rejects.toThrow('EIO')
	expect(eio.wasClosed()).toBe(true)

	for (const code of ['EPERM', 'EINVAL'] as const) {
		const posix = makeFakeOpenDir(codedError(code))
		await expect(
			fsyncDir('/repo/generated', {
				platform: 'linux',
				openDir: posix.openDir,
			}),
		).rejects.toThrow(code)
		expect(posix.wasClosed()).toBe(true)
	}
})
