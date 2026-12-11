import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider'
import { mediaType } from '@kody-internal/shared/media-type.ts'
import {
	outboundTimeoutMs,
	withDeadline,
} from '@kody-internal/shared/with-deadline.ts'
import { reportHandledError } from '#worker/outbound/typed-failure.ts'
import { discardUnreadRequestBody } from '#worker/request-body.ts'
import {
	createMcpBrowserLandingResponse,
	createMcpMissingCredentialResponse,
	hasMcpBearerCredential,
	isBrowserMcpNavigation,
	mcpResourcePath,
	protectedResourceMetadataPath,
	withMcpCors,
} from '#worker/mcp-auth.ts'
import {
	createSharedOAuthAuthorizationServerOptions,
	mcpOAuthResourceUri,
} from '#worker/oauth-provider-options.ts'
import {
	addOAuthTokenCorsHeaders,
	handleMcpOAuthTokenRequest,
	parseOAuthRefreshToken,
} from '#worker/oauth-refresh-family.ts'
import { enrichOAuthTokenResponse } from '#worker/oidc/token-enrichment.ts'
import {
	handlePackageProtectedResourceMetadataRequest,
	parseMcpOAuthResource,
	parsePackageMcpProtectedResourceMetadataPath,
	parsePackageMcpResourcePath,
	parsePackageMcpTrailingSlashPath,
	parseRequestedMcpOAuthResources,
} from '#worker/package-mcp-resource.ts'

/**
 * Aligns with `@cloudflare/workers-oauth-provider`'s CORS headers for
 * `.well-known` OAuth discovery routes.
 */
export function addOAuthDiscoveryCorsHeaders(
	response: Response,
	request: Request,
): Response {
	const origin = request.headers.get('Origin')
	if (!origin) {
		return response
	}
	const headers = new Headers(response.headers)
	headers.set('Access-Control-Allow-Origin', origin)
	const vary = headers.get('Vary')
	headers.set('Vary', vary ? `${vary}, Origin` : 'Origin')
	headers.set('Access-Control-Allow-Methods', '*')
	headers.set('Access-Control-Allow-Headers', 'Authorization, *')
	headers.set('Access-Control-Max-Age', '86400')
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	})
}

/**
 * Pre-auth HTTP handling for package-scoped RFC 9728 PRM discovery and
 * `/mcp/@<scope>/<leaf>` pre-auth challenges / canonical redirects.
 * Returns `null` when an authenticated request should continue to
 * `handlePackageMcpRequest` (or when the path is not package-scoped).
 */
export function handlePackageMcpPreAuthRequest(input: {
	request: Request
	appOrigin: string
	url?: URL
}): Response | null {
	const url = input.url ?? new URL(input.request.url)

	const packagePrmPrefix = `${protectedResourceMetadataPath}${mcpResourcePath}/`
	if (url.pathname.startsWith(packagePrmPrefix)) {
		const target = parsePackageMcpProtectedResourceMetadataPath(url.pathname)
		if (!target) {
			return addOAuthDiscoveryCorsHeaders(
				new Response('Not found', { status: 404 }),
				input.request,
			)
		}
		return addOAuthDiscoveryCorsHeaders(
			handlePackageProtectedResourceMetadataRequest(
				input.request,
				input.appOrigin,
				target,
			),
			input.request,
		)
	}

	const trailingTarget = parsePackageMcpTrailingSlashPath(url.pathname)
	if (trailingTarget) {
		const canonical = new URL(input.request.url)
		canonical.pathname = trailingTarget.resourcePath
		return withMcpCors(
			input.request,
			Response.redirect(canonical.toString(), 308),
		)
	}

	const target = parsePackageMcpResourcePath(url.pathname)
	if (target) {
		if (input.request.method === 'OPTIONS') {
			return withMcpCors(
				input.request,
				new Response(null, {
					status: 204,
					headers: { 'Content-Length': '0' },
				}),
			)
		}
		if (isBrowserMcpNavigation(input.request)) {
			return createMcpBrowserLandingResponse(input.request, target.packageName)
		}
		if (!hasMcpBearerCredential(input.request)) {
			return withMcpCors(
				input.request,
				createMcpMissingCredentialResponse(
					input.appOrigin,
					target.resourcePath,
				),
			)
		}
		return null
	}

	if (url.pathname.startsWith(`${mcpResourcePath}/@`)) {
		return withMcpCors(
			input.request,
			new Response('Not found', { status: 404 }),
		)
	}

	return null
}

function rebuildNormalizedResourceFormRequest(
	request: Request,
	form: FormData,
	canonicalResource: string,
): Request {
	const params = new URLSearchParams()
	for (const [key, value] of form.entries()) {
		if (key === 'resource' || typeof value !== 'string') continue
		params.append(key, value)
	}
	params.set('resource', canonicalResource)
	const headers = new Headers(request.headers)
	headers.delete('content-length')
	headers.set('content-type', 'application/x-www-form-urlencoded')
	return new Request(request.url, {
		method: request.method,
		headers,
		body: params.toString(),
	})
}

async function resolveStoredGrantCanonicalResource(input: {
	env: Env
	appOrigin: string
	grantType: string | null
	form: FormData | null
}): Promise<string | null> {
	if (!input.form || !input.env.OAUTH_KV) return null
	const rawToken =
		input.grantType === 'authorization_code'
			? input.form.get('code')
			: input.grantType === 'refresh_token'
				? input.form.get('refresh_token')
				: null
	if (typeof rawToken !== 'string' || !rawToken) return null
	const parsedToken = parseOAuthRefreshToken(rawToken)
	if (!parsedToken) return null
	const grant = await input.env.OAUTH_KV.get<{ resource?: unknown }>(
		`grant:${parsedToken.userId}:${parsedToken.grantId}`,
		{ type: 'json' },
	)
	if (!grant || typeof grant.resource !== 'string') return null
	return (
		parseMcpOAuthResource(grant.resource, input.appOrigin)?.canonicalResource ??
		null
	)
}

/**
 * Multi-resource RFC 8707 token endpoint dispatcher supporting `<origin>/mcp`
 * (including omitted-`resource` clients) alongside `<origin>/mcp/@<scope>/<leaf>`.
 * Rejects malformed/cross-origin/conflicting `resource` URIs fail-closed and
 * prevents widening a package grant to `/mcp` or another package.
 */
export async function dispatchMcpOAuthTokenEndpoint(input: {
	request: Request
	env: Env
	ctx: ExecutionContext
	appOrigin: string
	defaultFetchProvider: (providerRequest: Request) => Promise<Response>
}): Promise<Response> {
	const defaultMcpResource = mcpOAuthResourceUri(input.appOrigin)
	const contentType = mediaType(input.request.headers.get('Content-Type'))
	const form =
		contentType === 'application/x-www-form-urlencoded'
			? await input.request
					.clone()
					.formData()
					.catch((error: unknown) => {
						reportHandledError('dispatch-mcp-oauth-token-form', error)
						return null
					})
			: null

	const rawResources = form
		? form
				.getAll('resource')
				.filter((value): value is string => typeof value === 'string')
		: []
	const parsedResources = parseRequestedMcpOAuthResources(
		rawResources,
		input.appOrigin,
	)
	if (!parsedResources.ok) {
		await discardUnreadRequestBody(input.request)
		return addOAuthTokenCorsHeaders(
			Response.json(
				{
					error: 'invalid_target',
					error_description: parsedResources.error,
				},
				{
					status: 400,
					headers: {
						'Cache-Control': 'no-store',
						Pragma: 'no-cache',
					},
				},
			),
			input.request,
		)
	}

	const requestedResource = parsedResources.provided
		? parsedResources.resource.canonicalResource
		: null

	let tokenRequest = input.request
	if (
		form &&
		parsedResources.provided &&
		(rawResources.length !== 1 || rawResources[0] !== requestedResource) &&
		requestedResource
	) {
		tokenRequest = rebuildNormalizedResourceFormRequest(
			input.request,
			form,
			requestedResource,
		)
		await discardUnreadRequestBody(input.request)
	}

	const grantTypeEntry = form?.get('grant_type')
	const formGrantType =
		typeof grantTypeEntry === 'string' && grantTypeEntry.length > 0
			? grantTypeEntry
			: null
	const storedGrantResource = await resolveStoredGrantCanonicalResource({
		env: input.env,
		appOrigin: input.appOrigin,
		grantType: formGrantType,
		form,
	})

	const asResources = new Set<string>([defaultMcpResource])
	if (storedGrantResource) asResources.add(storedGrantResource)
	if (requestedResource) asResources.add(requestedResource)

	const fetchProvider =
		asResources.size > 1
			? (providerRequest: Request) =>
					withDeadline(
						{
							label: 'oauth.authorization_server_token',
							timeoutMs: outboundTimeoutMs.http,
						},
						() =>
							new OAuthAuthorizationServer(
								createSharedOAuthAuthorizationServerOptions({
									issuer: input.appOrigin,
									resources: [...asResources],
									defaultResource: defaultMcpResource,
									legacyGrantResource: defaultMcpResource,
								}),
							).fetch(providerRequest, input.env, input.ctx),
					)
			: input.defaultFetchProvider

	const { response, grantType } = await handleMcpOAuthTokenRequest({
		request: tokenRequest,
		env: input.env,
		fetchProvider,
		requestedResource,
	})
	return enrichOAuthTokenResponse(tokenRequest, response, input.env, {
		grantType,
	})
}
