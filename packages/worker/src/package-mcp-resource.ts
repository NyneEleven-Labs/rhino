import { normalizeOrgSlug } from '#universal/org-binding/url.ts'
import { mcpOauthScopes } from '#worker/mcp-oauth-scopes.ts'
import { mcpOAuthApiRoute } from '#worker/oauth-provider-options.ts'

export const packageMcpScopePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const packageMcpLeafPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const packageMcpLeafMaxLength = 128

export const packageMcpProtectedResourceMetadataPrefix =
	'/.well-known/oauth-protected-resource'

export type ParsedPackageMcpTarget = {
	scope: string
	leaf: string
	packageName: `@${string}/${string}`
	resourcePath: `/mcp/@${string}/${string}`
}

export type ParsedMcpOAuthResource =
	| {
			kind: 'mcp'
			canonicalResource: string
			resourcePath: typeof mcpOAuthApiRoute
			orgSlug: string | null
	  }
	| ({
			kind: 'package'
			canonicalResource: string
			orgSlug: string | null
	  } & ParsedPackageMcpTarget)

/**
 * Parse a strict canonical lowercase `@<scope>/<leaf>` package name (no
 * whitespace, uppercase, percent-encoding, or `..` path segments).
 */
export function parseCanonicalScopedPackageName(value: string): {
	scope: string
	leaf: string
	packageName: `@${string}/${string}`
} | null {
	if (!value.startsWith('@')) return null
	const slashIndex = value.indexOf('/', 1)
	if (slashIndex === -1 || value.indexOf('/', slashIndex + 1) !== -1) {
		return null
	}
	const scope = value.slice(1, slashIndex)
	const leaf = value.slice(slashIndex + 1)
	if (
		!packageMcpScopePattern.test(scope) ||
		scope.includes('..') ||
		leaf.length === 0 ||
		leaf.length > packageMcpLeafMaxLength ||
		!packageMcpLeafPattern.test(leaf)
	) {
		return null
	}
	return {
		scope,
		leaf,
		packageName: `@${scope}/${leaf}` as `@${string}/${string}`,
	}
}

/**
 * Parse an exact canonical package MCP endpoint pathname `/mcp/@<scope>/<leaf>`
 * (no trailing slash or extra path segments).
 */
export function parsePackageMcpResourcePath(
	pathname: string,
): ParsedPackageMcpTarget | null {
	const prefix = `${mcpOAuthApiRoute}/`
	if (!pathname.startsWith(prefix)) return null
	const rest = pathname.slice(prefix.length)
	if (!rest.startsWith('@') || rest.endsWith('/')) return null
	const parsed = parseCanonicalScopedPackageName(rest)
	if (!parsed) return null
	return {
		...parsed,
		resourcePath:
			`${mcpOAuthApiRoute}/${parsed.packageName}` as `/mcp/@${string}/${string}`,
	}
}

/**
 * Parse a single-trailing-slash package MCP endpoint `/mcp/@<scope>/<leaf>/`
 * for 308 canonicalization redirects. Rejects double slashes or extra segments.
 */
export function parsePackageMcpTrailingSlashPath(
	pathname: string,
): ParsedPackageMcpTarget | null {
	if (!pathname.endsWith('/')) return null
	return parsePackageMcpResourcePath(pathname.slice(0, -1))
}

/**
 * Parse an RFC 9728 package Protected Resource Metadata path
 * `/.well-known/oauth-protected-resource/mcp/@<scope>/<leaf>`.
 */
export function parsePackageMcpProtectedResourceMetadataPath(
	pathname: string,
): ParsedPackageMcpTarget | null {
	const packagePrmPrefix = `${packageMcpProtectedResourceMetadataPrefix}${mcpOAuthApiRoute}/`
	if (!pathname.startsWith(packagePrmPrefix)) return null
	const resourcePath = pathname.slice(
		packageMcpProtectedResourceMetadataPrefix.length,
	)
	return parsePackageMcpResourcePath(resourcePath)
}

export function packageMcpResourceUri(
	origin: string,
	target: Pick<ParsedPackageMcpTarget, 'resourcePath'>,
): string {
	return `${origin}${target.resourcePath}`
}

export function packageMcpProtectedResourceMetadataUrl(
	origin: string,
	resourcePath: string,
): string {
	return `${origin}${packageMcpProtectedResourceMetadataPrefix}${resourcePath}`
}

export function buildPackageProtectedResourceMetadata(
	origin: string,
	target: Pick<ParsedPackageMcpTarget, 'resourcePath'>,
) {
	return {
		resource: packageMcpResourceUri(origin, target),
		authorization_servers: [origin],
		scopes_supported: mcpOauthScopes,
		bearer_methods_supported: ['header'],
	}
}

/**
 * Serve RFC 9728 Protected Resource Metadata for `/mcp/@<scope>/<leaf>` without
 * querying any package tables so private package existence cannot be enumerated.
 */
export function handlePackageProtectedResourceMetadataRequest(
	request: Request,
	origin: string,
	target: Pick<ParsedPackageMcpTarget, 'resourcePath'>,
): Response {
	if (request.method === 'OPTIONS') {
		return new Response(null, {
			status: 204,
			headers: { 'Content-Length': '0' },
		})
	}
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		return new Response('Method not allowed', {
			status: 405,
			headers: { Allow: 'GET, HEAD, OPTIONS' },
		})
	}
	return new Response(
		request.method === 'HEAD'
			? null
			: JSON.stringify(buildPackageProtectedResourceMetadata(origin, target)),
		{
			headers: {
				'Content-Type': 'application/json',
			},
		},
	)
}

/**
 * Parse and validate an RFC 8707 `resource` URI on `appOrigin`, stripping
 * optional `?org=<slug>` and retired `?profile=`. Accepts only canonical
 * `<origin>/mcp` (including `/mcp/`) and valid `<origin>/mcp/@<scope>/<leaf>`.
 */
export function parseMcpOAuthResource(
	rawResource: string,
	appOrigin: string,
): ParsedMcpOAuthResource | null {
	if (!rawResource || rawResource !== rawResource.trim()) return null
	let url: URL
	let expectedOrigin: string
	try {
		url = new URL(rawResource)
		expectedOrigin = new URL(appOrigin).origin
	} catch {
		return null
	}
	if (url.origin !== expectedOrigin) return null
	if (url.hash !== '' || url.username !== '' || url.password !== '') {
		return null
	}

	const rawOrgs = url.searchParams
		.getAll('org')
		.map((entry) => normalizeOrgSlug(entry))
		.filter((entry) => entry.length > 0)
	const distinctOrgs = [...new Set(rawOrgs)]
	if (distinctOrgs.length > 1) return null
	const orgSlug = distinctOrgs[0] ?? null

	url.searchParams.delete('org')
	url.searchParams.delete('profile')
	if (url.searchParams.size > 0) return null

	if (
		url.pathname === mcpOAuthApiRoute ||
		url.pathname === `${mcpOAuthApiRoute}/`
	) {
		return {
			kind: 'mcp',
			canonicalResource: `${url.origin}${mcpOAuthApiRoute}`,
			resourcePath: mcpOAuthApiRoute,
			orgSlug,
		}
	}

	const packageTarget = parsePackageMcpResourcePath(url.pathname)
	if (!packageTarget) return null
	return {
		kind: 'package',
		canonicalResource: packageMcpResourceUri(url.origin, packageTarget),
		orgSlug,
		...packageTarget,
	}
}

export type ParsedRequestedMcpOAuthResources =
	| {
			ok: true
			provided: false
			resource: Extract<ParsedMcpOAuthResource, { kind: 'mcp' }>
	  }
	| {
			ok: true
			provided: true
			resource: ParsedMcpOAuthResource
	  }
	| {
			ok: false
			error: string
	  }

/**
 * Validate zero, one, or multiple RFC 8707 `resource` parameters from an OAuth
 * authorize or token request. Omitting `resource` defaults to `<origin>/mcp`.
 */
export function parseRequestedMcpOAuthResources(
	rawValues: ReadonlyArray<string>,
	appOrigin: string,
): ParsedRequestedMcpOAuthResources {
	if (rawValues.length === 0) {
		const origin = new URL(appOrigin).origin
		return {
			ok: true,
			provided: false,
			resource: {
				kind: 'mcp',
				canonicalResource: `${origin}${mcpOAuthApiRoute}`,
				resourcePath: mcpOAuthApiRoute,
				orgSlug: null,
			},
		}
	}

	let merged: ParsedMcpOAuthResource | null = null
	for (const rawValue of rawValues) {
		const parsed = parseMcpOAuthResource(rawValue, appOrigin)
		if (!parsed) {
			return {
				ok: false,
				error: 'Unsupported or malformed OAuth resource URI.',
			}
		}
		if (!merged) {
			merged = parsed
			continue
		}
		if (merged.canonicalResource !== parsed.canonicalResource) {
			return {
				ok: false,
				error: 'Conflicting OAuth resource URIs requested.',
			}
		}
		if (merged.orgSlug && parsed.orgSlug && merged.orgSlug !== parsed.orgSlug) {
			return {
				ok: false,
				error: 'Conflicting organization hints on OAuth resource URIs.',
			}
		}
		if (!merged.orgSlug && parsed.orgSlug) {
			merged = parsed
		}
	}

	if (!merged) {
		return {
			ok: false,
			error: 'Unsupported or malformed OAuth resource URI.',
		}
	}
	return {
		ok: true,
		provided: true,
		resource: merged,
	}
}
