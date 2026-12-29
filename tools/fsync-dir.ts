import { open } from 'node:fs/promises'

type DirectoryHandle = {
	sync: () => Promise<void>
	close: () => Promise<void>
}

const nonSyncableDirErrorCodes = new Set(['EPERM', 'EINVAL'])

function getErrorCode(error: unknown): string | undefined {
	if (error && typeof error === 'object' && 'code' in error) {
		return typeof error.code === 'string' ? error.code : undefined
	}
	return undefined
}

export async function fsyncDir(
	dir: string,
	options: {
		platform?: NodeJS.Platform
		openDir?: (dir: string, flags: 'r') => Promise<DirectoryHandle>
	} = {},
) {
	const platform = options.platform ?? process.platform
	const openDir = options.openDir ?? open
	const handle = await openDir(dir, 'r')
	try {
		await handle.sync()
	} catch (error) {
		// Windows NTFS rejects FlushFileBuffers on read-only directory handles
		// with EPERM (or EINVAL on some filesystems).
		const code = getErrorCode(error)
		if (
			platform === 'win32' &&
			code !== undefined &&
			nonSyncableDirErrorCodes.has(code)
		) {
			return
		}
		throw error
	} finally {
		await handle.close()
	}
}
