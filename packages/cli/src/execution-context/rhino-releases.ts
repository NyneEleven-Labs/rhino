import { spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import semver from 'semver'
import { killProcessTree } from '../process-tree.js'
import { windowsFileLaunch } from './windows-command.js'

/**
 * Rhino fork CLI distribution via private GitHub Releases (`NyneEleven-Labs/rhino`).
 *
 * Discovers non-draft, non-prerelease `cli-v<semver>` releases that publish
 * both a `.tgz` package tarball and a `.tgz.sha256` checksum asset, resolves
 * GitHub auth with strict precedence, downloads assets without forwarding
 * `Authorization` across cross-origin blob-storage redirects, and verifies
 * SHA-256 digests before extraction or global installation.
 */

export const rhinoReleaseRepo = 'NyneEleven-Labs/rhino'
const rhinoReleaseApiOrigin = 'https://api.github.com'
const rhinoReleaseTagPrefix = 'cli-v'
const rhinoReleaseTokenEnvVar = 'RHINO_CLI_RELEASE_TOKEN'
const githubTokenEnvVar = 'GH_TOKEN'
export const rhinoReleaseUserAgent = 'kody-cli-rhino-updater'
const maxTarballBytes = 64 * 1024 * 1024

const maxChecksumBytes = 64 * 1024
const maxRedirects = 5
const maxReleasePages = 5
const defaultGhTimeoutMs = 10_000
const githubApiVersion = '2022-11-28'
const redirectStatuses = new Set([301, 302, 303, 307, 308])
const safeAssetNamePattern = /^[A-Za-z0-9._-]+$/
const sha256HexPattern = /^[0-9a-fA-F]{64}$/
const sha256LinePattern = /^([0-9a-fA-F]{64}) {2}([^\r\n]+)$/

export type ForkCliRelease = {
	version: string
	tagName: string
	tarballName: string
	tarballUrl: string
	checksumName: string
	checksumUrl: string
}

export type VerifiedForkCliRelease = {
	version: string
	tarballName: string
	tarball: Buffer
	sha256: string
	integrity: string
}

export type ResolvedGitHubToken = {
	token: string
	source: 'RHINO_CLI_RELEASE_TOKEN' | 'GH_TOKEN' | 'gh'
}

type GhAuthTokenResult = {
	ok: boolean
	stdout: string
	stderr: string
	error?: string
	timedOut?: boolean
	code?: number | null
}

export type GhAuthTokenRunner = (input: {
	env: NodeJS.ProcessEnv
	timeoutMs: number
	platform: NodeJS.Platform
}) => Promise<GhAuthTokenResult>

export type ProcessLaunch = {
	file: string
	argv: Array<string>
	verbatim: boolean
}

function readEnvVar(
	env: NodeJS.ProcessEnv,
	name: string,
	platform: NodeJS.Platform,
): string | undefined {
	if (platform !== 'win32') return env[name]
	const key = Object.keys(env).find(
		(candidate) => candidate.toUpperCase() === name.toUpperCase(),
	)
	return key === undefined ? undefined : env[key]
}

/** Redacts explicit tokens, GitHub PAT formats, and Bearer credentials from error text. */
export function sanitizeReleaseError(
	error: unknown,
	token?: string | null,
): string {
	let text = error instanceof Error ? error.message : String(error)
	if (token) {
		const trimmed = token.trim()
		const candidates = new Set(
			[
				token,
				trimmed,
				encodeURIComponent(token),
				trimmed ? encodeURIComponent(trimmed) : '',
			].filter(Boolean),
		)
		for (const candidate of candidates) {
			text = text.replaceAll(candidate, '[redacted]')
		}
	}
	text = text.replace(
		/(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})/g,
		'[redacted]',
	)
	text = text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
	return text
}

/** Finds `npm.cmd` (Windows) or `npm` (POSIX) next to Node or on PATH. */
export function findNpmExecutable(
	options: {
		env?: NodeJS.ProcessEnv
		platform?: NodeJS.Platform
		execPath?: string
		isElectron?: boolean
		exists?: (path: string) => boolean
	} = {},
): string | null {
	const platform = options.platform ?? process.platform
	const env = options.env ?? process.env
	const execPath = options.execPath ?? process.execPath
	const isElectron = options.isElectron ?? Boolean(process.versions.electron)
	const exists = options.exists ?? existsSync
	const pathApi = platform === 'win32' ? win32 : posix
	const bin = platform === 'win32' ? 'npm.cmd' : 'npm'
	const pathDelimiter = platform === 'win32' ? ';' : ':'
	const pathValue = readEnvVar(env, 'PATH', platform) ?? ''
	const dirs = [
		...(isElectron ? [] : [pathApi.dirname(execPath)]),
		...pathValue.split(pathDelimiter),
		...(platform === 'win32'
			? []
			: ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
	].filter(Boolean)
	for (const dir of dirs) {
		const candidate = pathApi.join(dir, bin)
		if (exists(candidate)) return candidate
	}
	return null
}

/** Builds a Windows-safe process launch (wrapping `.cmd`/`.bat` via `cmd.exe` verbatim). */
export function prepareCommandLaunch(input: {
	command: string
	args: Array<string>
	platform?: NodeJS.Platform
	env?: NodeJS.ProcessEnv
	exists?: (path: string) => boolean
}): ProcessLaunch {
	const platform = input.platform ?? process.platform
	if (platform === 'win32') {
		return windowsFileLaunch(
			input.command,
			input.args,
			input.env ?? process.env,
			input.exists,
		)
	}
	return { file: input.command, argv: input.args, verbatim: false }
}

/** Resolves `npm` and prepares a Windows-safe launch without unescaped `shell: true`. */
export function prepareNpmLaunch(input: {
	args: Array<string>
	npmPath?: string
	allowFallbackName?: boolean
	env?: NodeJS.ProcessEnv
	platform?: NodeJS.Platform
	execPath?: string
	isElectron?: boolean
	exists?: (path: string) => boolean
}): ProcessLaunch | null {
	const platform = input.platform ?? process.platform
	const env = input.env ?? process.env
	const resolved =
		input.npmPath ??
		findNpmExecutable({
			env,
			platform,
			...(input.execPath ? { execPath: input.execPath } : {}),
			...(input.isElectron !== undefined
				? { isElectron: input.isElectron }
				: {}),
			...(input.exists ? { exists: input.exists } : {}),
		}) ??
		(input.allowFallbackName
			? platform === 'win32'
				? 'npm.cmd'
				: 'npm'
			: null)
	if (!resolved) return null
	return prepareCommandLaunch({
		command: resolved,
		args: input.args,
		platform,
		env,
		...(input.exists ? { exists: input.exists } : {}),
	})
}

async function defaultRunGhAuthToken(input: {
	env: NodeJS.ProcessEnv
	timeoutMs: number
	platform: NodeJS.Platform
}): Promise<GhAuthTokenResult> {
	const ghEnv: NodeJS.ProcessEnv = {
		...input.env,
		GH_PROMPT_DISABLED: '1',
		GIT_TERMINAL_PROMPT: '0',
	}
	const launch = prepareCommandLaunch({
		command: 'gh',
		args: ['auth', 'token'],
		platform: input.platform,
		env: ghEnv,
	})
	return await new Promise<GhAuthTokenResult>((resolve) => {
		let stdout = ''
		let stderr = ''
		let settled = false
		const finish = (result: GhAuthTokenResult) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(result)
		}
		const child = spawn(launch.file, launch.argv, {
			env: ghEnv,
			stdio: ['ignore', 'pipe', 'pipe'],
			windowsHide: true,
			windowsVerbatimArguments: launch.verbatim,
		})
		child.stdout?.on('data', (chunk: Buffer) => {
			if (stdout.length < 16_384) {
				stdout = `${stdout}${chunk.toString('utf8')}`.slice(0, 16_384)
			}
		})
		child.stderr?.on('data', (chunk: Buffer) => {
			stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4_000)
		})
		const timer = setTimeout(() => {
			if (input.platform === 'win32' && child.pid) {
				killProcessTree(child.pid, 'win32')
			} else {
				child.kill('SIGKILL')
			}
			child.stdout?.destroy()
			child.stderr?.destroy()
			finish({
				ok: false,
				stdout,
				stderr,
				timedOut: true,
				error: `gh auth token timed out after ${Math.round(input.timeoutMs / 1000)}s`,
				code: null,
			})
		}, input.timeoutMs)
		timer.unref?.()
		child.once('error', (error: NodeJS.ErrnoException) => {
			finish({
				ok: false,
				stdout,
				stderr,
				error:
					error.code === 'ENOENT'
						? 'gh CLI not found'
						: sanitizeReleaseError(error),
				code: null,
			})
		})
		child.once('close', (code) => {
			finish({
				ok: code === 0,
				stdout,
				stderr,
				code,
			})
		})
	})
}

/**
 * Resolves a GitHub token in strict order:
 * 1. `RHINO_CLI_RELEASE_TOKEN`
 * 2. `GH_TOKEN`
 * 3. `gh auth token` CLI fallback (with a bounded timeout)
 */
export async function resolveGitHubReleaseToken(
	options: {
		env?: NodeJS.ProcessEnv
		ghTimeoutMs?: number
		platform?: NodeJS.Platform
		runGhAuthToken?: GhAuthTokenRunner
	} = {},
): Promise<ResolvedGitHubToken> {
	const platform = options.platform ?? process.platform
	const env = options.env ?? process.env
	const rhinoToken = readEnvVar(env, rhinoReleaseTokenEnvVar, platform)?.trim()
	if (rhinoToken) {
		return { token: rhinoToken, source: 'RHINO_CLI_RELEASE_TOKEN' }
	}
	const ghEnvToken = readEnvVar(env, githubTokenEnvVar, platform)?.trim()
	if (ghEnvToken) {
		return { token: ghEnvToken, source: 'GH_TOKEN' }
	}
	const timeoutMs = options.ghTimeoutMs ?? defaultGhTimeoutMs
	const runner = options.runGhAuthToken ?? defaultRunGhAuthToken
	const result = await runner({ env, timeoutMs, platform })
	if (result.ok) {
		const token = result.stdout.trim()
		if (token && !/[\s\0]/.test(token)) {
			return { token, source: 'gh' }
		}
	}
	let reason: string
	if (result.timedOut) {
		reason = 'gh auth token timed out'
	} else if (result.error) {
		reason = sanitizeReleaseError(result.error)
	} else if (!result.ok) {
		reason = `gh auth token failed${result.code !== undefined && result.code !== null ? ` (exit ${result.code})` : ''}`
	} else {
		reason = 'gh auth token returned no valid token'
	}
	throw new Error(
		`GitHub authentication is required to download @kodycodes/cli from ${rhinoReleaseRepo} (${reason}). Set ${rhinoReleaseTokenEnvVar} or ${githubTokenEnvVar}, or run \`gh auth login\`.`,
	)
}

/**
 * Selects the highest plain-semver non-draft, non-prerelease `cli-v<semver>`
 * release that includes both a `.tgz` asset and a matching `.tgz.sha256`
 * asset hosted on `apiOrigin`.
 */
export function selectLatestForkCliRelease(
	releases: ReadonlyArray<unknown>,
	options: { apiOrigin?: string } = {},
): ForkCliRelease | null {
	const expectedApiOrigin = new URL(options.apiOrigin ?? rhinoReleaseApiOrigin)
		.origin
	let best: ForkCliRelease | null = null
	for (const entry of releases) {
		if (!entry || typeof entry !== 'object') continue
		const release = entry as {
			draft?: unknown
			prerelease?: unknown
			tag_name?: unknown
			assets?: unknown
		}
		if (Boolean(release.draft) || Boolean(release.prerelease)) continue
		if (
			typeof release.tag_name !== 'string' ||
			!release.tag_name.startsWith(rhinoReleaseTagPrefix)
		) {
			continue
		}
		const version = release.tag_name.slice(rhinoReleaseTagPrefix.length)
		const parsed = semver.parse(version)
		if (
			!parsed ||
			parsed.version !== version ||
			parsed.prerelease.length > 0 ||
			parsed.build.length > 0
		) {
			continue
		}
		if (!Array.isArray(release.assets)) continue
		const assetMap = new Map<string, string>()
		for (const rawAsset of release.assets) {
			if (!rawAsset || typeof rawAsset !== 'object') continue
			const asset = rawAsset as { name?: unknown; url?: unknown }
			if (
				typeof asset.name !== 'string' ||
				!safeAssetNamePattern.test(asset.name) ||
				asset.name.includes('..') ||
				typeof asset.url !== 'string'
			) {
				continue
			}
			let assetUrl: URL
			try {
				assetUrl = new URL(asset.url)
			} catch {
				continue
			}
			if (assetUrl.origin !== expectedApiOrigin) continue
			assetMap.set(asset.name, assetUrl.toString())
		}
		const candidates = [...assetMap.keys()]
			.filter((name) => name.endsWith('.tgz') && assetMap.has(`${name}.sha256`))
			.sort()
		if (candidates.length === 0) continue
		const preferred = `kodycodes-cli-${version}.tgz`
		const tarballName = candidates.includes(preferred)
			? preferred
			: candidates[0]!
		const checksumName = `${tarballName}.sha256`
		const candidate: ForkCliRelease = {
			version,
			tagName: release.tag_name,
			tarballName,
			tarballUrl: assetMap.get(tarballName)!,
			checksumName,
			checksumUrl: assetMap.get(checksumName)!,
		}
		if (!best || semver.compare(candidate.version, best.version) > 0) {
			best = candidate
		}
	}
	return best
}

function parseNextLinkHeader(linkHeader: string | null): string | null {
	if (!linkHeader) return null
	for (const part of linkHeader.split(',')) {
		const match = /<([^>]+)>[^;]*;\s*rel=["']?next["']?/i.exec(part)
		if (match?.[1]) return match[1]
	}
	return null
}

function assertSafeRedirectUrl(input: {
	location: string | null
	status: number
	currentUrl: URL
	expectedProtocol: string
}): URL {
	if (!input.location) {
		throw new Error(`GitHub redirect (${input.status}) had no Location header`)
	}
	const nextUrl = new URL(input.location, input.currentUrl)
	if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
		throw new Error('unexpected redirect protocol from GitHub')
	}
	if (input.expectedProtocol === 'https:' && nextUrl.protocol !== 'https:') {
		throw new Error('refusing insecure HTTP redirect from GitHub')
	}
	return nextUrl
}

async function fetchGitHubApiJson(input: {
	url: string
	token: string
	apiOrigin: string
	apiProtocol: string
	fetchFn: typeof fetch
	signal: AbortSignal
}): Promise<{ data: unknown; linkHeader: string | null; responseUrl: URL }> {
	let currentUrl = new URL(input.url)
	for (let hop = 0; hop <= maxRedirects; hop += 1) {
		if (currentUrl.origin !== input.apiOrigin) {
			throw new Error('refusing cross-origin redirect on GitHub API request')
		}
		const response = await input.fetchFn(currentUrl.toString(), {
			headers: {
				accept: 'application/vnd.github+json',
				authorization: `Bearer ${input.token}`,
				'user-agent': rhinoReleaseUserAgent,
				'x-github-api-version': githubApiVersion,
			},
			redirect: 'manual',
			signal: input.signal,
		})
		if (redirectStatuses.has(response.status)) {
			await response.body?.cancel().catch(() => {})
			if (hop === maxRedirects) {
				throw new Error('too many redirects querying GitHub Releases')
			}
			currentUrl = assertSafeRedirectUrl({
				location: response.headers.get('location'),
				status: response.status,
				currentUrl,
				expectedProtocol: input.apiProtocol,
			})
			continue
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {})
			if (response.status === 401) {
				throw new Error(
					`GitHub rejected release authentication (401). Check ${rhinoReleaseTokenEnvVar}, ${githubTokenEnvVar}, or \`gh auth login\`.`,
				)
			}
			if (response.status === 403) {
				throw new Error(
					`GitHub denied access to releases (403). Check token repository permissions or rate limits.`,
				)
			}
			if (response.status === 404) {
				throw new Error(
					`GitHub releases endpoint answered 404. Check repository access permissions.`,
				)
			}
			throw new Error(`GitHub releases API answered ${response.status}`)
		}
		return {
			data: await response.json(),
			linkHeader: response.headers.get('link'),
			responseUrl: currentUrl,
		}
	}
	throw new Error('too many redirects querying GitHub Releases')
}

/**
 * Fetches releases from `NyneEleven-Labs/rhino` (with pagination fallback if page 1
 * holds only non-CLI releases) and selects the newest valid `cli-v<semver>` release.
 */
export async function fetchLatestForkCliRelease(options: {
	token: string
	fetchFn?: typeof fetch
	apiOrigin?: string
	repo?: string
	timeoutMs?: number
}): Promise<ForkCliRelease> {
	const parsedOrigin = new URL(options.apiOrigin ?? rhinoReleaseApiOrigin)
	const apiOrigin = parsedOrigin.origin
	const apiProtocol = parsedOrigin.protocol
	const repo = options.repo ?? rhinoReleaseRepo
	const fetchImpl = options.fetchFn ?? fetch
	const signal = AbortSignal.timeout(options.timeoutMs ?? 30_000)
	let pageUrl = `${apiOrigin}/repos/${repo}/releases?per_page=100`
	try {
		for (let page = 0; page < maxReleasePages; page += 1) {
			const { data, linkHeader, responseUrl } = await fetchGitHubApiJson({
				url: pageUrl,
				token: options.token,
				apiOrigin,
				apiProtocol,
				fetchFn: fetchImpl,
				signal,
			})
			if (!Array.isArray(data)) {
				throw new Error('GitHub releases API returned an unexpected payload')
			}
			const selected = selectLatestForkCliRelease(data, { apiOrigin })
			if (selected) return selected
			const nextHref = parseNextLinkHeader(linkHeader)
			if (!nextHref) break
			const nextUrl = new URL(nextHref, responseUrl)
			if (
				nextUrl.origin !== apiOrigin ||
				(apiProtocol === 'https:' && nextUrl.protocol !== 'https:')
			) {
				break
			}
			pageUrl = nextUrl.toString()
		}
		throw new Error(
			`No non-draft, non-prerelease ${rhinoReleaseTagPrefix}<semver> release with .tgz and .tgz.sha256 assets was found on ${repo}`,
		)
	} catch (error) {
		throw new Error(sanitizeReleaseError(error, options.token))
	}
}

async function readResponseWithLimit(
	response: Response,
	maxBytes: number,
	tooLargeMessage: string,
): Promise<Buffer> {
	const contentLength = response.headers.get('content-length')
	if (contentLength !== null && contentLength.trim() !== '') {
		const declared = Number(contentLength)
		if (Number.isFinite(declared) && declared > maxBytes) {
			await response.body?.cancel().catch(() => {})
			throw new Error(tooLargeMessage)
		}
	}
	if (!response.body) {
		const bytes = Buffer.from(await response.arrayBuffer())
		if (bytes.byteLength > maxBytes) throw new Error(tooLargeMessage)
		return bytes
	}
	const reader = response.body.getReader()
	const chunks: Array<Uint8Array> = []
	let totalBytes = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		if (!value) continue
		if (totalBytes + value.byteLength > maxBytes) {
			await reader.cancel().catch(() => {})
			throw new Error(tooLargeMessage)
		}
		chunks.push(value)
		totalBytes += value.byteLength
	}
	return Buffer.concat(chunks, totalBytes)
}

/**
 * Downloads a private GitHub Release asset by its GitHub API asset URL.
 * Sends `Accept: application/octet-stream`, `Authorization: Bearer <token>`,
 * and `User-Agent` only to `apiOrigin`, never across cross-origin storage redirects.
 */
export async function downloadGitHubReleaseAsset(options: {
	url: string
	token: string
	apiOrigin?: string
	fetchFn?: typeof fetch
	timeoutMs?: number
	maxBytes: number
	tooLargeMessage?: string
}): Promise<Buffer> {
	const parsedApi = new URL(options.apiOrigin ?? rhinoReleaseApiOrigin)
	const expectedOrigin = parsedApi.origin
	const expectedProtocol = parsedApi.protocol
	const fetchImpl = options.fetchFn ?? fetch
	const tooLargeMessage = options.tooLargeMessage ?? 'tarball is too large'
	try {
		let currentUrl = new URL(options.url)
		if (currentUrl.origin !== expectedOrigin) {
			throw new Error('unexpected release asset URL origin')
		}
		const signal = AbortSignal.timeout(options.timeoutMs ?? 5 * 60_000)
		let crossedOrigin = false
		for (let hop = 0; hop <= maxRedirects; hop += 1) {
			const sendApiHeaders =
				!crossedOrigin && currentUrl.origin === expectedOrigin
			const response = await fetchImpl(currentUrl.toString(), {
				...(sendApiHeaders
					? {
							headers: {
								accept: 'application/octet-stream',
								authorization: `Bearer ${options.token}`,
								'user-agent': rhinoReleaseUserAgent,
								'x-github-api-version': githubApiVersion,
							},
						}
					: {}),
				redirect: 'manual',
				signal,
			})
			if (redirectStatuses.has(response.status)) {
				await response.body?.cancel().catch(() => {})
				if (hop === maxRedirects) {
					throw new Error('too many redirects while downloading release asset')
				}
				const nextUrl = assertSafeRedirectUrl({
					location: response.headers.get('location'),
					status: response.status,
					currentUrl,
					expectedProtocol,
				})
				if (nextUrl.origin !== expectedOrigin) crossedOrigin = true
				currentUrl = nextUrl
				continue
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {})
				throw new Error(`release asset download answered ${response.status}`)
			}
			return await readResponseWithLimit(
				response,
				options.maxBytes,
				tooLargeMessage,
			)
		}
		throw new Error('too many redirects while downloading release asset')
	} catch (error) {
		throw new Error(sanitizeReleaseError(error, options.token))
	}
}

/**
 * Parses a `.sha256` asset body in either `<64-hex>  <filename>` or bare
 * `<64-hex>` format, rejecting empty or malformed contents.
 */
export function parseReleaseSha256(
	text: string,
	expectedFileName?: string,
): string {
	const trimmed = text.replace(/^\uFEFF/, '').trim()
	if (!trimmed || /[\r\n]/.test(trimmed)) {
		throw new Error('release checksum asset is empty or malformed')
	}
	if (sha256HexPattern.test(trimmed)) {
		return trimmed.toLowerCase()
	}
	const match = sha256LinePattern.exec(trimmed)
	if (!match?.[1] || !match[2]) {
		throw new Error(
			'release checksum asset is malformed (expected "<64-hex>  <filename>" or "<64-hex>")',
		)
	}
	if (expectedFileName !== undefined && match[2] !== expectedFileName) {
		throw new Error(
			`release checksum names ${match[2]}, expected ${expectedFileName}`,
		)
	}
	return match[1].toLowerCase()
}

/** Verifies `tarball` SHA-256 against `checksumText`, returning lowercase hex on success. */
export function verifyTarballSha256(input: {
	tarball: Uint8Array
	checksumText: string
	tarballName: string
	version?: string
}): string {
	const expected = parseReleaseSha256(input.checksumText, input.tarballName)
	const actual = createHash('sha256').update(input.tarball).digest('hex')
	if (
		!timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'))
	) {
		const target = input.version
			? `@kodycodes/cli@${input.version}`
			: input.tarballName
		throw new Error(
			`SHA-256 checksum mismatch for ${target}: release lists ${expected}, downloaded ${actual}`,
		)
	}
	return actual
}

/**
 * Downloads the `.sha256` checksum asset first, validates its format, then
 * downloads the `.tgz` tarball and verifies its SHA-256 digest before returning.
 */
export async function downloadVerifiedForkCliRelease(options: {
	release: ForkCliRelease
	token: string
	apiOrigin?: string
	fetchFn?: typeof fetch
	timeoutMs?: number
	maxTarballBytes?: number
}): Promise<VerifiedForkCliRelease> {
	const checksumBytes = await downloadGitHubReleaseAsset({
		url: options.release.checksumUrl,
		token: options.token,
		...(options.apiOrigin ? { apiOrigin: options.apiOrigin } : {}),
		...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
		...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
		maxBytes: maxChecksumBytes,
		tooLargeMessage: 'release checksum asset is too large',
	})
	const checksumText = checksumBytes.toString('utf8')
	parseReleaseSha256(checksumText, options.release.tarballName)
	const tarball = await downloadGitHubReleaseAsset({
		url: options.release.tarballUrl,
		token: options.token,
		...(options.apiOrigin ? { apiOrigin: options.apiOrigin } : {}),
		...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
		...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
		maxBytes: options.maxTarballBytes ?? maxTarballBytes,
		tooLargeMessage: 'tarball is too large',
	})
	const sha256 = verifyTarballSha256({
		tarball,
		checksumText,
		tarballName: options.release.tarballName,
		version: options.release.version,
	})
	return {
		version: options.release.version,
		tarballName: options.release.tarballName,
		tarball,
		sha256,
		integrity: `sha256:${sha256}`,
	}
}
