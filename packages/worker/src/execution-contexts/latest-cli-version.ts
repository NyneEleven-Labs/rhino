import { isOlderCliVersion } from '#universal/execution-contexts.ts'
import { reportHandledError } from '#worker/outbound/typed-failure.ts'
import { PromiseLruCache } from '#worker/package-registry/published-package-cache.ts'

const rhinoReleaseRepo = 'NyneEleven-Labs/rhino'
export const rhinoReleasesUrl = `https://api.github.com/repos/${rhinoReleaseRepo}/releases?per_page=100`
const cliReleaseTagPrefix = 'cli-v'
export const rhinoReleaseUserAgent = 'rhino-worker'
const githubApiVersion = '2022-11-28'
const requestTimeoutMs = 2000
const freshMs = 60 * 60 * 1000
const failedMs = 5 * 60 * 1000
const plainSemverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

let cached: { version: string | null; until: number } | null = null
const lookups = new PromiseLruCache<string | null>({ retainSettled: false })

function sanitizeReleaseLookupError(error: unknown, token: string): unknown {
	if (error instanceof SyntaxError) return error
	let text = error instanceof Error ? error.message : String(error)
	const candidates = new Set([token, encodeURIComponent(token)].filter(Boolean))
	for (const candidate of candidates) {
		text = text.replaceAll(candidate, '[redacted]')
	}
	text = text.replace(
		/(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})/g,
		'[redacted]',
	)
	text = text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
	return new Error(text)
}

/**
 * Selects the highest plain-semver non-draft, non-prerelease `cli-v<semver>`
 * release version from a GitHub Releases API payload.
 */
export function selectLatestCliReleaseVersion(
	releases: ReadonlyArray<unknown>,
): string | null {
	let best: string | null = null
	for (const entry of releases) {
		if (!entry || typeof entry !== 'object') continue
		const release = entry as {
			draft?: unknown
			prerelease?: unknown
			tag_name?: unknown
		}
		if (Boolean(release.draft) || Boolean(release.prerelease)) continue
		if (
			typeof release.tag_name !== 'string' ||
			!release.tag_name.startsWith(cliReleaseTagPrefix)
		) {
			continue
		}
		const version = release.tag_name.slice(cliReleaseTagPrefix.length)
		if (!plainSemverPattern.test(version)) continue
		if (!best || isOlderCliVersion(best, version)) {
			best = version
		}
	}
	return best
}

/**
 * Newest published @kodycodes/cli release on Rhino GitHub Releases, used to
 * flag outdated daemons. Best effort: returns null when unconfigured, slow, or
 * unreachable so execution context views degrade gracefully.
 */
export async function latestCliVersion(
	env?: Partial<Pick<Env, 'RHINO_CLI_RELEASE_TOKEN'>>,
	fetchImpl: typeof fetch = fetch,
	now = Date.now(),
): Promise<string | null> {
	const token = env?.RHINO_CLI_RELEASE_TOKEN?.trim()
	if (!token) return null
	if (cached && cached.until > now) return cached.version
	return await lookups.getOrCreate({
		cacheKey: rhinoReleasesUrl,
		create: async () => {
			try {
				const response = await fetchImpl(rhinoReleasesUrl, {
					headers: {
						Accept: 'application/vnd.github+json',
						Authorization: `Bearer ${token}`,
						'User-Agent': rhinoReleaseUserAgent,
						'X-GitHub-Api-Version': githubApiVersion,
					},
					signal: AbortSignal.timeout(requestTimeoutMs),
				})
				if (!response.ok) {
					await response.body?.cancel().catch(() => {
						// Best-effort drain on non-OK response before throwing.
					})
					throw new Error(`github releases ${response.status}`)
				}
				const body: unknown = await response.json()
				if (!Array.isArray(body)) {
					throw new Error('github releases unexpected payload')
				}
				const version = selectLatestCliReleaseVersion(body)
				cached = { version, until: now + (version ? freshMs : failedMs) }
				return version
			} catch (error) {
				reportHandledError(
					'fetch-latest-cli-version',
					sanitizeReleaseLookupError(error, token),
				)
				cached = { version: null, until: now + failedMs }
				return null
			}
		},
	})
}

export function resetLatestCliVersionCache() {
	cached = null
	lookups.clear()
}
