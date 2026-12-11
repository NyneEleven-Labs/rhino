import { acceptQuality } from '@kody-internal/shared/accept-header.ts'
import {
	guestClaimCapabilityName,
	guestClaimFinishCapabilityName,
	readGuestClaimUrl,
	guestPhase,
	readGuestAccountByPerson,
} from '#worker/guest/guest-accounts.ts'
import {
	createGuestErrorResponse,
	guestErrorPayload,
} from '#worker/guest/guest-errors.ts'
import { personalOrgId } from '@kody-internal/shared/owner-person-ids.ts'
import { personalOrgIdForPerson } from '#worker/orgs/personal-org-id.ts'
import {
	insufficientScope,
	type OAuthHelpers,
	type OAuthResourceAuth,
	type TokenSummary,
} from '@cloudflare/workers-oauth-provider'
import { isRecord } from '@kody-internal/shared/is-record.ts'
import { getAppBaseUrl } from '#worker/app-base-url.ts'
import { auditDatabaseFromEnv, getRequestIp } from '#worker/audit-log.ts'
import { reportHandledError } from '#worker/outbound/typed-failure.ts'
import { buildMcpAuthContextCached } from './mcp-auth-user-context.ts'
import { evictMcpAuthCache } from '#worker/mcp-auth-cache.ts'
import {
	type McpAuthDenialReason,
	recordMcpAuthDenial,
} from './mcp/auth-audit.ts'
import {
	AccountDeletionInProgressError,
	AccountWriteLeaseLostError,
	assertAccountWritableDb,
	withAccountWriteLease,
} from '#worker/account/deletion-state.ts'
import {
	createMcpCallerContext,
	toMcpCallerContextWire,
	type McpServerProps,
} from './mcp/context.ts'
import type * as StatelessLane from './mcp/stateless-lane.ts'
import type * as PackageMcpServer from './mcp/package-mcp-server.ts'
import {
	classifyMcpProtocolRequest,
	recordMcpProtocolEvent,
} from './mcp/protocol-metrics.ts'
import {
	extractJsonRpcRequestIds,
	guardLegacyLaneSseResponse,
} from './mcp/sse-response-guard.ts'
import { mcpOauthScopes } from '#worker/mcp-oauth-scopes.ts'
import { mcpOAuthResourceUri } from '#worker/oauth-provider-options.ts'
import { resolveOAuthHelpers } from '#worker/oauth-helpers.ts'
import {
	checkPermission,
	computeEffectivePermissions,
	packageResource,
} from '#worker/authorization/authorize.ts'
import {
	isPackageScopedGrantProps,
	readPackageGrantBinding,
} from '#worker/package-mcp-binding.ts'
import {
	packageMcpResourceUri,
	type ParsedPackageMcpTarget,
} from '#worker/package-mcp-resource.ts'
import { getSavedPackageById } from '#worker/package-registry/repo.ts'
import {
	listPackageMcpTools,
	type PackageMcpToolManifestEntry,
} from '#worker/package-registry/manifest.ts'
import {
	loadServingPackageManifestBySourceId,
	type LoadedPackageManifest,
} from '#worker/package-registry/source.ts'
import { stampFirstMcpConnected } from '#worker/identity/activation-stamps.ts'
import { recordInboundMcpConnectionLastUsed } from '#worker/inbound-mcp-connection-last-used.ts'
import { scheduleKitSubscriberSync } from '#worker/kit/subscriber-sync.ts'
import { isCredentialInvalidatedByStoredPasswordChange } from '#worker/password-change-lockout.ts'
import { grantHasRetiredConnectionProfile } from '#worker/orgs/oauth-grant.ts'
import { andLiveDeletedAtSql } from '#worker/soft-delete/live-sql.ts'
import { isolateMemo } from '#worker/isolate-memo.ts'
import {
	allowReplicaReads,
	runOnD1Primary,
	settleReplicaReadResponse,
} from '#worker/d1-replica-reads.ts'

export const mcpResourcePath = '/mcp'
export const protectedResourceMetadataPath =
	'/.well-known/oauth-protected-resource'

type OAuthEnv = Env & {
	OAUTH_PROVIDER?: OAuthHelpers
}

type OAuthContextProps = McpServerProps & {
	user?: TokenSummary['grant']['props'] | null
}

type OAuthExecutionContext = ExecutionContext & {
	props?: OAuthContextProps
	auth?: OAuthResourceAuth
}

/**
 * RFC 9728 path-aware PRM URL for `<origin><resourcePath>` (defaults to
 * `/.well-known/oauth-protected-resource/mcp`, or
 * `/.well-known/oauth-protected-resource/mcp/@<scope>/<leaf>`).
 */
export function mcpProtectedResourceMetadataUrl(
	origin: string,
	resourcePath = mcpResourcePath,
) {
	return `${origin}${protectedResourceMetadataPath}${resourcePath}`
}

/**
 * Expected PRM document shape for `<origin>/mcp`. Kept for tests and agent
 * discovery copy; the live document is served by
 * `@cloudflare/workers-oauth-provider` once `resourceMetadata.resource` is set.
 * Do not serve a second copy from app code.
 */
export function buildProtectedResourceMetadata(origin: string) {
	return {
		...buildOriginProtectedResourceMetadata(origin),
		resource: mcpOAuthResourceUri(origin),
	}
}

/**
 * PRM for the origin itself, served at the root well-known path. RFC 9728
 * section 3.3 requires `resource` to be the identifier the well-known URL was
 * built from, so this document names `<origin>`, never `<origin>/mcp`. It
 * tells scanners which authorization server and scopes protect this origin.
 * MCP clients do not reach it: the `/mcp` challenge and the path-aware
 * document both answer first, and tokens stay bound to `<origin>/mcp`.
 */
export function buildOriginProtectedResourceMetadata(origin: string) {
	return {
		resource: origin,
		authorization_servers: [origin],
		scopes_supported: mcpOauthScopes,
		bearer_methods_supported: ['header'],
	}
}

export function handleOriginProtectedResourceMetadataRequest(
	request: Request,
	origin: string,
) {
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
			: JSON.stringify(buildOriginProtectedResourceMetadata(origin)),
		{ headers: { 'Content-Type': 'application/json' } },
	)
}

export const mcpInvalidTokenDescription =
	'Authentication required. Obtain an access token via OAuth and retry with Authorization: Bearer.'

type McpUnauthorizedKind = 'missing_credential' | 'invalid_token'

function buildWwwAuthenticateHeader(
	origin: string,
	kind: McpUnauthorizedKind,
	resourcePath = mcpResourcePath,
) {
	const resourceMetadata = mcpProtectedResourceMetadataUrl(origin, resourcePath)
	const scope =
		mcpOauthScopes.length > 0 ? `, scope="${mcpOauthScopes.join(' ')}"` : ''
	const resourceAndScope = `resource_metadata="${resourceMetadata}"${scope}`
	switch (kind) {
		case 'missing_credential':
			// RFC 6750 §3.1: omit error attributes when no credentials were sent.
			return `Bearer ${resourceAndScope}`
		case 'invalid_token':
			// Hosts that refresh on `error="invalid_token"` need that attribute on
			// the wire, not only in the JSON body.
			return `Bearer error="invalid_token", error_description="${mcpInvalidTokenDescription}", ${resourceAndScope}`
		default: {
			const exhaustive: never = kind
			throw new Error(`unexpected MCP unauthorized kind: ${exhaustive}`)
		}
	}
}

function createUnauthorizedBody(kind: McpUnauthorizedKind) {
	switch (kind) {
		case 'missing_credential':
			return { error_description: mcpInvalidTokenDescription }
		case 'invalid_token':
			return {
				error: 'invalid_token',
				error_description: mcpInvalidTokenDescription,
			}
		default: {
			const exhaustive: never = kind
			throw new Error(`unexpected MCP unauthorized kind: ${exhaustive}`)
		}
	}
}

function readBearerToken(authorization: string | null) {
	if (!authorization) return null
	const match = authorization.match(/^Bearer(?:\s+(.*))?$/i)
	if (!match) return null
	const token = match[1]?.trim() ?? ''
	return token.length > 0 ? token : null
}

/** True when Authorization carries a non-empty Bearer token. */
export function hasMcpBearerCredential(request: Request) {
	return readBearerToken(request.headers.get('Authorization')) !== null
}

function createUnauthorizedResponse(
	origin: string,
	kind: McpUnauthorizedKind,
	resourcePath = mcpResourcePath,
) {
	// Keep a JSON body in addition to WWW-Authenticate. Some remote MCP clients
	// (notably Gemini custom connected apps) treat an empty 401 as a hard
	// connectivity failure and never start OAuth discovery / DCR. The library's
	// missing-bearer challenge is empty-bodied, so origin-handler short-circuits
	// that case through this helper before OAuthProvider runs.
	return Response.json(createUnauthorizedBody(kind), {
		status: 401,
		headers: {
			'WWW-Authenticate': buildWwwAuthenticateHeader(
				origin,
				kind,
				resourcePath,
			),
		},
	})
}

export function createMcpMissingCredentialResponse(
	origin: string,
	resourcePath = mcpResourcePath,
) {
	return createUnauthorizedResponse(origin, 'missing_credential', resourcePath)
}

function acceptsMediaType(accept: string, mediaType: string) {
	return acceptQuality(accept, mediaType) > 0
}

export function isBrowserMcpNavigation(request: Request) {
	if (request.method !== 'GET' || request.headers.has('Authorization')) {
		return false
	}
	const accept = request.headers.get('Accept')?.toLowerCase()
	if (!accept) return false
	return (
		acceptsMediaType(accept, 'text/html') &&
		!accept.includes('text/event-stream') &&
		!accept.includes('application/json')
	)
}

export function createMcpBrowserLandingResponse(
	request: Request,
	packageName?: string,
) {
	const onboardingUrl = new URL('/onboarding', request.url).toString()
	const heading = packageName
		? `This endpoint is for AI agents connecting to ${packageName}`
		: 'This endpoint is for AI agents'
	const description = packageName
		? `You’ve reached Rhino’s package-scoped MCP endpoint for ${packageName}. AI agents use this address to connect to that package’s declared tools, so there isn’t anything to browse here.`
		: 'You’ve reached Rhino’s MCP endpoint. AI agents use this address to connect to Rhino, so there isn’t anything to browse here.'
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Rhino MCP endpoint</title></head><body><main style="font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem"><p style="font-size:.8rem;letter-spacing:.08em;text-transform:uppercase;color:#57606a">Rhino secure connection</p><h1>${heading}</h1><p>${description}</p><p><a href="${onboardingUrl}">Follow the guide to connect your agent</a></p></main></body></html>`,
		{
			headers: {
				'Cache-Control': 'no-store',
				'Content-Type': 'text/html; charset=utf-8',
			},
		},
	)
}

/** CORS for browser-hosted MCP clients (Gemini custom apps, etc.). */
export function mcpCorsHeadersForRequest(
	request: Request,
): Record<string, string> | null {
	const origin = request.headers.get('Origin')
	if (!origin) return null
	return {
		'Access-Control-Allow-Origin': origin,
		'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
		'Access-Control-Allow-Headers':
			'Authorization, Content-Type, Accept, MCP-Protocol-Version, Last-Event-ID, Mcp-Session-Id',
		'Access-Control-Expose-Headers':
			'WWW-Authenticate, MCP-Session-Id, Content-Type',
		Vary: 'Origin',
	}
}

export function withMcpCors(request: Request, response: Response) {
	const cors = mcpCorsHeadersForRequest(request)
	if (!cors) return response
	const headers = new Headers(response.headers)
	for (const [name, value] of Object.entries(cors)) {
		headers.set(name, value)
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	})
}

export function createEmailVerificationRequiredResponse(origin: string) {
	return Response.json(
		{
			error: 'email_verification_required',
			error_description:
				'Your account email address is not verified, so MCP access is disabled. ' +
				`Open the verification link sent to your email, or resend it from ${origin}/account.`,
		},
		{ status: 403 },
	)
}

export function createAccountSuspendedResponse() {
	return Response.json(
		{
			error: 'account_suspended',
			error_description:
				'This account is suspended, so MCP access is disabled. ' +
				'Contact the operator of this Kody deployment to appeal.',
		},
		{ status: 403 },
	)
}

function createAccountDeletingResponse(status: 409 | 503) {
	return Response.json(
		{
			error: 'account_deleting',
			error_description:
				status === 503
					? 'Account deletion is in progress; retry after the current write finishes.'
					: 'Account deletion is in progress; user-owned writes are disabled.',
		},
		{ status },
	)
}

function audienceMatchesResource(
	audience: string | Array<string> | undefined,
	expectedResource: string,
) {
	if (!audience) return false
	if (typeof audience === 'string') return audience === expectedResource
	return (
		Array.isArray(audience) &&
		audience.length > 0 &&
		audience.every((value) => value === expectedResource)
	)
}

function audienceMatches(
	audience: string | Array<string> | undefined,
	origin: string,
) {
	return audienceMatchesResource(audience, mcpOAuthResourceUri(origin))
}

function tokenHasRequiredMcpScopes(scope: ReadonlyArray<string>) {
	return mcpOauthScopes.every((required) => scope.includes(required))
}

function resourceAuthFromTokenSummary(
	token: string,
	summary: TokenSummary,
	expectedResource: string,
): OAuthResourceAuth {
	return {
		token,
		audience:
			typeof summary.audience === 'string'
				? summary.audience
				: expectedResource,
		expiresAt: summary.expiresAt,
		scope: [...(summary.scope ?? summary.grant.scope ?? [])],
		userId: summary.userId,
		clientId: summary.grant.clientId,
	}
}

/**
 * The account write lease fences mutating MCP traffic during deletion. Read-only
 * JSON-RPC (`initialize`, `tools/list`, `ping`, `search`) skips the UserMeter
 * RPCs and checks D1 `users.deleting_at` only. Unclassified bodies, JSON-RPC
 * batches that include a write, and any `tools/call` other than `search` keep
 * the full lease.
 */
export function mcpParsedBodyNeedsAccountWriteLease(parsedBody: unknown) {
	if (parsedBody === undefined) return true
	const messages = Array.isArray(parsedBody)
		? parsedBody.filter(isRecord)
		: isRecord(parsedBody)
			? [parsedBody]
			: []
	if (messages.length === 0) return true
	return messages.some((message) =>
		jsonRpcMessageNeedsAccountWriteLease(message),
	)
}

/**
 * JSON-RPC methods that only read `APP_DB` and may read a D1 replica on the
 * stateless lane. `execute`, `api`, and every other tool may write, so they
 * read the primary.
 */
const replicaReadMethods = new Set(['ping', 'server/discover', 'tools/list'])
const replicaReadTools = new Set(['search'])

export function mcpParsedBodyReadsOnly(parsedBody: unknown) {
	const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody]
	return (
		messages.length > 0 &&
		messages.every((message) => {
			if (!isRecord(message) || message['id'] === undefined) return false
			const method = message['method']
			if (method !== 'tools/call')
				return typeof method === 'string' && replicaReadMethods.has(method)
			const params = isRecord(message['params']) ? message['params'] : null
			return (
				typeof params?.['name'] === 'string' &&
				replicaReadTools.has(params['name'])
			)
		})
	)
}

function jsonRpcMessageNeedsAccountWriteLease(
	message: Record<string, unknown>,
) {
	if (message['method'] !== 'tools/call') return false
	const params = isRecord(message['params']) ? message['params'] : null
	const name = typeof params?.['name'] === 'string' ? params['name'] : null
	return name !== 'search'
}

const packageMcpReadOnlyProtocolMethods = new Set([
	'initialize',
	'notifications/initialized',
	'ping',
	'server/discover',
	'tools/list',
])

/**
 * Write-lease gate classifier for `/mcp/@<scope>/<leaf>`. Only known
 * read-only protocol methods (`initialize`, `notifications/initialized`,
 * `ping`, `server/discover`, `tools/list`) and `tools/call` targeting a
 * currently declared tool with `annotations.readOnlyHint === true` skip the
 * account write lease (still checking D1 writability). Unclassified requests,
 * unknown methods, mutating or undeclared `tools/call` requests, and any
 * batch containing them acquire the account write lease.
 */
export function packageMcpParsedBodyNeedsAccountWriteLease(
	parsedBody: unknown,
	tools: ReadonlyArray<PackageMcpToolManifestEntry>,
): boolean {
	if (parsedBody === undefined) return true
	let messages: Array<Record<string, unknown>>
	if (Array.isArray(parsedBody)) {
		if (
			parsedBody.length === 0 ||
			parsedBody.some((entry) => !isRecord(entry))
		) {
			return true
		}
		messages = parsedBody
	} else if (isRecord(parsedBody)) {
		messages = [parsedBody]
	} else {
		return true
	}

	const readOnlyToolNames = new Set(
		tools
			.filter((tool) => tool.annotations?.readOnlyHint === true)
			.map((tool) => tool.name),
	)

	return messages.some((message) => {
		const method = message['method']
		if (typeof method !== 'string') return true
		if (packageMcpReadOnlyProtocolMethods.has(method)) return false
		if (method !== 'tools/call') return true
		const params = isRecord(message['params']) ? message['params'] : null
		const toolName =
			typeof params?.['name'] === 'string' ? params['name'] : null
		return !(toolName !== null && readOnlyToolNames.has(toolName))
	})
}

/**
 * Pure metadata/heartbeat JSON-RPC methods on `/mcp/@<scope>/<leaf>` that may
 * read from a D1 replica. `tools/call` always stays on D1 primary for
 * read-your-writes consistency.
 */
export function packageMcpParsedBodyReadsOnly(parsedBody: unknown): boolean {
	const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody]
	return (
		messages.length > 0 &&
		messages.every((message) => {
			if (!isRecord(message) || message['id'] === undefined) return false
			const method = message['method']
			return typeof method === 'string' && replicaReadMethods.has(method)
		})
	)
}

// The stateless lane pulls in the MCP server SDK; load it on the first MCP
// request instead of during Worker startup (see startup-budget.md).
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

// Capture an eagerly started promise so an early return above never leaves an
// unhandled rejection, and rethrow at the point the result is consumed.
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
	return promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	)
}

function unsettle<T>(settled: Settled<T>): T {
	if (settled.ok) return settled.value
	throw settled.error
}

const loadStatelessLane: () => Promise<typeof StatelessLane> = isolateMemo(
	() => import('./mcp/stateless-lane.ts'),
)

const loadPackageMcpServer: () => Promise<typeof PackageMcpServer> =
	isolateMemo(() => import('./mcp/package-mcp-server.ts'))

export async function handleMcpRequest({
	request,
	env,
	ctx,
	fetchMcp,
}: {
	request: Request
	env: Env
	ctx: ExecutionContext
	fetchMcp: CustomExportedHandler<OAuthContextProps>['fetch']
}) {
	const url = new URL(request.url)
	const origin = getAppBaseUrl({
		env,
		requestUrl: url,
	})
	const recordRejection = async (
		reason: McpAuthDenialReason,
		email?: string,
	) => {
		await recordMcpAuthDenial({
			db: auditDatabaseFromEnv(env),
			action: 'mcp_token_rejected',
			reason,
			email,
			ip: getRequestIp(request),
			path: url.pathname,
		})
	}

	if (isBrowserMcpNavigation(request)) {
		return createMcpBrowserLandingResponse(request)
	}

	const context = ctx as OAuthExecutionContext
	const providerAuth = context.auth
	let tokenSummary: TokenSummary | null = null
	let accessToken: string | null = null

	if (providerAuth) {
		// OAuthProvider apiHandler already validated the bearer token and audience.
		accessToken = providerAuth.token
		tokenSummary = {
			id: 'provider',
			grantId: 'provider',
			userId: providerAuth.userId ?? '',
			createdAt: 0,
			expiresAt: providerAuth.expiresAt ?? 0,
			audience: providerAuth.audience,
			scope: providerAuth.scope,
			grant: {
				clientId: providerAuth.clientId ?? '',
				scope: providerAuth.scope,
				props: (context.props ?? null) as TokenSummary['grant']['props'],
			},
		}
		if (!tokenHasRequiredMcpScopes(providerAuth.scope)) {
			return insufficientScope(providerAuth, mcpOauthScopes)
		}
	} else {
		// Rejections before a grant resolves are deliberately not audited. They are
		// reachable by any anonymous request, so writing a row per attempt would let
		// a stranger drive unbounded D1 writes, and an unattributable "someone sent
		// a bad token" carries little signal on its own. Flood control for anonymous
		// traffic belongs at the edge; see docs/contributing/security.md.
		const token = readBearerToken(request.headers.get('Authorization'))
		if (token === null) {
			return createUnauthorizedResponse(origin, 'missing_credential')
		}
		accessToken = token

		const helpers = (env as OAuthEnv).OAUTH_PROVIDER
		if (!helpers) {
			return createUnauthorizedResponse(origin, 'invalid_token')
		}

		tokenSummary = await helpers.unwrapToken(token)
		if (!tokenSummary || !audienceMatches(tokenSummary.audience, origin)) {
			evictMcpAuthCache(token)
			return createUnauthorizedResponse(origin, 'invalid_token')
		}
		const scopes = tokenSummary.scope ?? tokenSummary.grant.scope ?? []
		if (!tokenHasRequiredMcpScopes(scopes)) {
			return insufficientScope(
				resourceAuthFromTokenSummary(
					token,
					tokenSummary,
					mcpOAuthResourceUri(origin),
				),
				mcpOauthScopes,
			)
		}
	}

	const grantProps = tokenSummary.grant.props ?? null
	if (
		!audienceMatches(tokenSummary.audience, origin) ||
		isPackageScopedGrantProps(grantProps)
	) {
		evictMcpAuthCache(accessToken)
		return createUnauthorizedResponse(origin, 'invalid_token')
	}
	// The user row, the org access epochs and (on a cache miss) the grant's
	// org binding and roles are read in one D1 batch (one transaction, one
	// round trip; see mcp-auth-cache.ts) and the provider-lane token re-unwrap
	// overlaps that read; every gate below still runs in the same order.
	const providerHelpers = providerAuth ? (env as OAuthEnv).OAUTH_PROVIDER : null
	const providerTokenPromise =
		providerHelpers && accessToken
			? settle(providerHelpers.unwrapToken(accessToken))
			: null
	const authContext = await buildMcpAuthContextCached(env, {
		grantProps,
		accessToken,
	})

	// Fail-closed email verification gate: every MCP request must map to an
	// account whose email is verified. Tokens without an identifiable user
	// are rejected too, since verification cannot be established for them. The
	// context loader reads identity, verification, and suspension in one query.
	if (!authContext) {
		evictMcpAuthCache(accessToken)
		await recordRejection('unidentified_grant')
		return createEmailVerificationRequiredResponse(origin)
	}
	const { user: mcpUser } = authContext.context
	if (!authContext.context.emailVerified) {
		evictMcpAuthCache(accessToken)
		await recordRejection('email_unverified', mcpUser.email)
		return createEmailVerificationRequiredResponse(origin)
	}

	// Fail-closed suspension gate, mirroring email verification: a
	// suspended account keeps its OAuth grants (stateless tokens cannot be
	// revoked individually) but every MCP request is rejected until an
	// admin clears the suspension.
	if (authContext.context.suspended) {
		evictMcpAuthCache(accessToken)
		await recordRejection('account_suspended', mcpUser.email)
		return createAccountSuspendedResponse()
	}

	// Password reset stamps password_changed_at and revokes grants. Already-
	// issued access tokens can still unwrap for up to an hour, so reject them
	// the same way browser cookies die — hosts then refresh, the revoked grant
	// fails, and they start a new OAuth flow.
	let tokenCreatedAtMs = tokenSummary.createdAt * 1000
	if (providerTokenPromise) {
		const unwrapped = unsettle(await providerTokenPromise)
		if (unwrapped) tokenCreatedAtMs = unwrapped.createdAt * 1000
	}
	if (
		isCredentialInvalidatedByStoredPasswordChange({
			issuedAtMs: tokenCreatedAtMs,
			storedPasswordChangedAt: authContext.context.passwordChangedAt,
		})
	) {
		evictMcpAuthCache(accessToken)
		await recordRejection('password_changed', mcpUser.email)
		return createUnauthorizedResponse(origin, 'invalid_token')
	}

	const { orgBinding } = authContext
	if (!orgBinding || grantHasRetiredConnectionProfile(grantProps)) {
		evictMcpAuthCache(accessToken)
		await recordRejection('denied', mcpUser.email)
		return createUnauthorizedResponse(origin, 'invalid_token')
	}
	const callerContext = createMcpCallerContext({
		baseUrl: origin,
		source: { kind: 'mcp-oauth' },
		executionOrigin: 'interactive',
		user: mcpUser,
		oauthClientId: tokenSummary.grant.clientId,
		orgBinding,
	})
	context.props = toMcpCallerContextWire(callerContext)

	// Lane classification: 2025-era ("legacy") requests keep the sessionful
	// Durable Object McpAgent lane; 2026-07-28 envelope requests are served
	// by the stateless SDK v2 lane. Every authenticated request records a
	// lane data point so legacy-lane retirement is a metrics decision — see
	// ./mcp/protocol-metrics.ts for the readout query.
	// Remove when: MCP protocol metrics show no 2025-era lane traffic.
	const classification = await classifyMcpProtocolRequest(request)
	recordMcpProtocolEvent(env, {
		lane: classification.lane,
		method: classification.method,
		protocolVersion: classification.protocolVersion,
		clientName: classification.clientName,
		clientVersion: classification.clientVersion,
		packageIdentityParam: classification.packageIdentityParam,
		eventsSupport: classification.eventsSupport,
		// person-keyed (not personal org)
		userId: personalOrgId(mcpUser.userId),
		requestHost: (() => {
			try {
				return new URL(request.url).hostname
			} catch {
				return ''
			}
		})(),
	})
	// Connection bookkeeping reads and writes the primary, so it never sends
	// a read-only call on a replica back to the primary.
	ctx.waitUntil(
		runOnD1Primary(async () => {
			const before = await env.APP_DB.prepare(
				`SELECT first_mcp_connected_at FROM users WHERE stable_user_id = ?${andLiveDeletedAtSql()}`,
			)
				.bind(personalOrgId(mcpUser.userId))
				.first<{ first_mcp_connected_at: string | null }>()
			await stampFirstMcpConnected(env.APP_DB, {
				stableUserId: personalOrgId(mcpUser.userId),
				clientName: classification.clientName || null,
			})
			if (!before?.first_mcp_connected_at) {
				scheduleKitSubscriberSync({
					env,
					stableUserId: personalOrgId(mcpUser.userId),
					email: mcpUser.email,
				})
			}
		}).catch((error) => {
			console.warn('mcp-first-connected-kit-sync-failed', error)
		}),
	)
	const inboundClientId = tokenSummary.grant.clientId?.trim()
	if (inboundClientId) {
		ctx.waitUntil(
			runOnD1Primary(() =>
				recordInboundMcpConnectionLastUsed({
					env,
					userId: personalOrgId(mcpUser.userId),
					clientId: inboundClientId,
				}),
			).catch((error) => {
				console.warn('mcp-inbound-connection-last-used-failed', error)
			}),
		)
	}

	try {
		const legacyRequestIds =
			classification.lane === 'legacy'
				? extractJsonRpcRequestIds(classification.parsedBody)
				: []

		const serveMcp = async () => {
			// The Durable Object lane reads its own binding, so only the
			// stateless lane reads a replica.
			if (
				classification.lane === 'modern' &&
				mcpParsedBodyReadsOnly(classification.parsedBody)
			)
				allowReplicaReads(request)
			const response =
				classification.lane === 'legacy'
					? await fetchMcp(
							request,
							env,
							context as ExecutionContext<OAuthContextProps>,
						)
					: await (
							await loadStatelessLane()
						).handleStatelessMcpRequest({
							request,
							env,
							ctx,
							callerContext,
							oauthClientId: inboundClientId || null,
							...(classification.parsedBody === undefined
								? {}
								: { parsedBody: classification.parsedBody }),
						})
			return guardLegacyLaneSseResponse(
				legacyRequestIds,
				await settleReplicaReadResponse(response),
			)
		}
		const guestExpiresAt = authContext.context.guestExpiresAt
		if (
			guestExpiresAt &&
			guestPhase(guestExpiresAt) === 'hold' &&
			mcpParsedBodyNeedsAccountWriteLease(classification.parsedBody) &&
			!mentionsGuestClaimCapability(classification.parsedBody)
		) {
			const guest = await readGuestAccountByPerson(env.APP_DB, mcpUser.userId)
			return createGuestErrorResponse(
				guestErrorPayload({
					code: 'guest_claim_required',
					blocked: 'running code and saving changes',
					claimUrl: guest ? await readGuestClaimUrl(env, origin, guest) : null,
				}),
			)
		}
		if (mcpParsedBodyNeedsAccountWriteLease(classification.parsedBody)) {
			return await withAccountWriteLease({
				db: env.APP_DB,
				stableUserId: personalOrgIdForPerson(mcpUser),
				holder: `mcp:${request.method} ${url.pathname}`,
				env,
				write: serveMcp,
			})
		}
		await assertAccountWritableDb(env.APP_DB, personalOrgIdForPerson(mcpUser))
		return await serveMcp()
	} catch (error) {
		if (error instanceof AccountDeletionInProgressError) {
			return createAccountDeletingResponse(409)
		}
		if (error instanceof AccountWriteLeaseLostError) {
			return createAccountDeletingResponse(503)
		}
		throw error
	}
}

/** Held guests may still run code that claims the account. */
function mentionsGuestClaimCapability(parsedBody: unknown) {
	const text = JSON.stringify(parsedBody ?? null)
	return (
		text.includes(guestClaimCapabilityName) ||
		text.includes(guestClaimFinishCapabilityName)
	)
}

/**
 * Auth, fail-closed authorization, and isolated MCP Streamable HTTP serving
 * for package-scoped MCP endpoints (`/mcp/@<scope>/<leaf>`). Enforces exact
 * package audience, immutable `packageId`/`packageName`/`orgId`/`personId`
 * grant binding, account gates (email verified, not suspended,
 * password_changed_at lockout, not deleting), live org binding, live package
 * resolution by immutable `packageId`, live `package:execute` permission,
 * serving manifest loading, and account-deletion write-lease gating before
 * dispatching to the isolated package MCP server.
 */
export async function handlePackageMcpRequest({
	request,
	env,
	ctx,
	target,
}: {
	request: Request
	env: Env
	ctx?: ExecutionContext
	target: ParsedPackageMcpTarget
}): Promise<Response> {
	const url = new URL(request.url)
	const origin = getAppBaseUrl({
		env,
		requestUrl: url,
	})
	const expectedResource = packageMcpResourceUri(origin, target)
	const recordRejection = async (
		reason: McpAuthDenialReason,
		email?: string,
	) => {
		await recordMcpAuthDenial({
			db: auditDatabaseFromEnv(env),
			action: 'mcp_token_rejected',
			reason,
			email,
			ip: getRequestIp(request),
			path: url.pathname,
		})
	}

	if (isBrowserMcpNavigation(request)) {
		return createMcpBrowserLandingResponse(request, target.packageName)
	}

	const token = readBearerToken(request.headers.get('Authorization'))
	if (token === null) {
		return createUnauthorizedResponse(
			origin,
			'missing_credential',
			target.resourcePath,
		)
	}

	const helpers = await resolveOAuthHelpers<OAuthHelpers>(env as OAuthEnv, {
		requestUrl: request.url,
		resource: expectedResource,
	})
	if (!helpers) {
		return createUnauthorizedResponse(
			origin,
			'invalid_token',
			target.resourcePath,
		)
	}

	const tokenSummary = await helpers.unwrapToken(token)
	if (!tokenSummary) {
		evictMcpAuthCache(token)
		return createUnauthorizedResponse(
			origin,
			'invalid_token',
			target.resourcePath,
		)
	}

	const grantProps = tokenSummary.grant.props ?? null
	const packageBinding = readPackageGrantBinding(grantProps)
	if (
		!audienceMatchesResource(tokenSummary.audience, expectedResource) ||
		!packageBinding ||
		packageBinding.packageResource !== expectedResource ||
		packageBinding.packageName !== target.packageName
	) {
		evictMcpAuthCache(token)
		return createUnauthorizedResponse(
			origin,
			'invalid_token',
			target.resourcePath,
		)
	}

	const scopes = tokenSummary.scope ?? tokenSummary.grant.scope ?? []
	if (!tokenHasRequiredMcpScopes(scopes)) {
		return insufficientScope(
			resourceAuthFromTokenSummary(token, tokenSummary, expectedResource),
			mcpOauthScopes,
		)
	}

	const authContext = await buildMcpAuthContextCached(env, {
		grantProps,
		accessToken: token,
	})
	if (!authContext) {
		evictMcpAuthCache(token)
		await recordRejection('unidentified_grant')
		return createEmailVerificationRequiredResponse(origin)
	}
	const { user: mcpUser } = authContext.context
	if (!authContext.context.emailVerified) {
		evictMcpAuthCache(token)
		await recordRejection('email_unverified', mcpUser.email)
		return createEmailVerificationRequiredResponse(origin)
	}
	if (authContext.context.suspended) {
		evictMcpAuthCache(token)
		await recordRejection('account_suspended', mcpUser.email)
		return createAccountSuspendedResponse()
	}

	if (
		isCredentialInvalidatedByStoredPasswordChange({
			issuedAtMs: tokenSummary.createdAt * 1000,
			storedPasswordChangedAt: authContext.context.passwordChangedAt,
		})
	) {
		evictMcpAuthCache(token)
		await recordRejection('password_changed', mcpUser.email)
		return createUnauthorizedResponse(
			origin,
			'invalid_token',
			target.resourcePath,
		)
	}

	const { orgBinding } = authContext
	if (
		!orgBinding ||
		grantHasRetiredConnectionProfile(grantProps) ||
		orgBinding.org.id !== packageBinding.orgId ||
		mcpUser.userId !== packageBinding.personId
	) {
		evictMcpAuthCache(token)
		await recordRejection('denied', mcpUser.email)
		return createUnauthorizedResponse(
			origin,
			'invalid_token',
			target.resourcePath,
		)
	}

	const livePackage = await getSavedPackageById(env.APP_DB, {
		userId: orgBinding.org.id,
		packageId: packageBinding.packageId,
	})
	if (
		!livePackage ||
		livePackage.name !== target.packageName ||
		livePackage.name !== packageBinding.packageName
	) {
		evictMcpAuthCache(token)
		await recordRejection('denied', mcpUser.email)
		return createUnauthorizedResponse(
			origin,
			'invalid_token',
			target.resourcePath,
		)
	}

	const callerContext = createMcpCallerContext({
		baseUrl: origin,
		source: { kind: 'mcp-oauth' },
		executionOrigin: 'interactive',
		user: mcpUser,
		oauthClientId: tokenSummary.grant.clientId,
		orgBinding,
	})
	if (!callerContext.request) {
		evictMcpAuthCache(token)
		await recordRejection('unidentified_grant', mcpUser.email)
		return createUnauthorizedResponse(
			origin,
			'invalid_token',
			target.resourcePath,
		)
	}

	const access = await computeEffectivePermissions({
		env,
		request: callerContext.request,
	})
	const decision = checkPermission(
		access,
		'package:execute',
		packageResource({
			id: livePackage.id,
			userId: livePackage.userId,
			label: livePackage.name,
		}),
	)
	if (!decision.allowed) {
		await recordRejection('permission', mcpUser.email)
		return Response.json(
			{
				error: 'forbidden',
				error_description: decision.error.message,
			},
			{
				status: 403,
				headers: { 'Cache-Control': 'no-store' },
			},
		)
	}

	let loadedManifest: LoadedPackageManifest
	try {
		loadedManifest = await loadServingPackageManifestBySourceId({
			env,
			baseUrl: origin,
			userId: orgBinding.org.id,
			sourceId: livePackage.sourceId,
		})
	} catch (error) {
		reportHandledError('package-mcp-manifest-load', error)
		return Response.json(
			{
				error: 'manifest_unavailable',
				error_description: `Package ${livePackage.name} does not have a published serving manifest.`,
			},
			{
				status: 503,
				headers: { 'Cache-Control': 'no-store' },
			},
		)
	}

	const tools = listPackageMcpTools(loadedManifest.manifest)
	const classification = await classifyMcpProtocolRequest(request)
	const inboundClientId = tokenSummary.grant.clientId?.trim()
	if (ctx && inboundClientId) {
		ctx.waitUntil(
			runOnD1Primary(() =>
				recordInboundMcpConnectionLastUsed({
					env,
					userId: personalOrgId(mcpUser.userId),
					clientId: inboundClientId,
				}),
			).catch((error) => {
				console.warn('mcp-inbound-connection-last-used-failed', error)
			}),
		)
	}

	const needsWriteLease = packageMcpParsedBodyNeedsAccountWriteLease(
		classification.parsedBody,
		tools,
	)

	try {
		const servePackageMcp = async () => {
			if (packageMcpParsedBodyReadsOnly(classification.parsedBody)) {
				allowReplicaReads(request)
			}
			const { handlePackageMcpJsonRpcRequest } = await loadPackageMcpServer()
			const response = await handlePackageMcpJsonRpcRequest({
				request,
				env,
				ctx,
				callerContext,
				savedPackage: livePackage,
				loadedManifest,
				tools,
				...(classification.parsedBody === undefined
					? {}
					: { parsedBody: classification.parsedBody }),
			})
			return await settleReplicaReadResponse(response)
		}

		const guestExpiresAt = authContext.context.guestExpiresAt
		if (
			guestExpiresAt &&
			guestPhase(guestExpiresAt) === 'hold' &&
			needsWriteLease
		) {
			const guest = await readGuestAccountByPerson(env.APP_DB, mcpUser.userId)
			return createGuestErrorResponse(
				guestErrorPayload({
					code: 'guest_claim_required',
					blocked: 'running code and saving changes',
					claimUrl: guest ? await readGuestClaimUrl(env, origin, guest) : null,
				}),
			)
		}

		if (needsWriteLease) {
			return await withAccountWriteLease({
				db: env.APP_DB,
				stableUserId: personalOrgIdForPerson(mcpUser),
				holder: `mcp:${request.method} ${url.pathname}`,
				env,
				write: servePackageMcp,
			})
		}

		await assertAccountWritableDb(env.APP_DB, personalOrgIdForPerson(mcpUser))
		return await servePackageMcp()
	} catch (error) {
		if (error instanceof AccountDeletionInProgressError) {
			return createAccountDeletingResponse(409)
		}
		if (error instanceof AccountWriteLeaseLostError) {
			return createAccountDeletingResponse(503)
		}
		throw error
	}
}
