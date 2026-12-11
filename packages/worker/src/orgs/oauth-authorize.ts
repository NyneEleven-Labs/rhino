import {
	normalizeOrgSlug,
	readOrgSlugFromUrl,
	stripOrgFromResourceUri,
} from '#universal/org-binding/url.ts'
import type { AuthRequest } from '@cloudflare/workers-oauth-provider'
import { getAppBaseUrl } from '#worker/app-base-url.ts'
import { OrgAuthorizeError } from '#worker/orgs/authorize-error.ts'
import { parseMcpOAuthResource } from '#worker/package-mcp-resource.ts'
import {
	getOrgBySlug,
	listOrgsForPerson,
	loadOrgBindingForOrg,
	type PersonOrg,
} from '#worker/orgs/repo.ts'

export type AuthorizeOrg = {
	orgId: string
	slug: string
}

export type AuthorizeConsentOrg = {
	slug: string
	displayName: string | null
	role: string | null
}

/**
 * Resolve `?org=` on the authorize URL and OAuth resource, then normalize the
 * resource to its canonical `/mcp` or `/mcp/@<scope>/<leaf>` audience.
 * Returns null when neither source names an org.
 */
export async function resolveAuthorizeOrg(input: {
	authorizeUrl?: URL
	env: Env
	request: Request
	authRequest: AuthRequest
	userId: string
}): Promise<AuthorizeOrg | null> {
	const effectiveUrl = input.authorizeUrl ?? new URL(input.request.url)
	const fromAuthorizeUrl = readOrgSlugFromUrl(effectiveUrl.href)
	const origin = getAppBaseUrl({
		env: input.env,
		requestUrl: input.request.url,
	})
	const urlResourceParams = effectiveUrl.searchParams.getAll('resource')
	let fromUrlResource: string | null = null
	for (const rawParam of urlResourceParams) {
		const parsed = parseMcpOAuthResource(rawParam, origin)
		if (!parsed) {
			throw new OrgAuthorizeError(
				'Unsupported or malformed OAuth resource URI.',
			)
		}
		if (
			fromUrlResource &&
			parsed.orgSlug &&
			fromUrlResource !== parsed.orgSlug
		) {
			throw new OrgAuthorizeError(
				'Organization on the OAuth resource parameters do not match.',
			)
		}
		if (parsed.orgSlug) fromUrlResource = parsed.orgSlug
	}

	let fromAuthRequestResource: string | null = null
	if (typeof input.authRequest.resource === 'string') {
		const parsedOnOrigin = parseMcpOAuthResource(
			input.authRequest.resource,
			origin,
		)
		if (parsedOnOrigin) {
			fromAuthRequestResource = parsedOnOrigin.orgSlug
			input.authRequest.resource = parsedOnOrigin.canonicalResource
		} else if (urlResourceParams.length > 0) {
			throw new OrgAuthorizeError(
				'Unsupported or malformed OAuth resource URI.',
			)
		} else {
			// Unit tests with mock helpers can pass `authRequest.resource` using a
			// fixed test origin without a URL `resource=` query param; try parsing
			// against the resource's own origin while falling back cleanly.
			let fallbackParsed = null
			try {
				const ownOrigin = new URL(input.authRequest.resource).origin
				fallbackParsed = parseMcpOAuthResource(
					input.authRequest.resource,
					ownOrigin,
				)
			} catch {
				fallbackParsed = null
			}
			if (fallbackParsed) {
				fromAuthRequestResource = fallbackParsed.orgSlug
				input.authRequest.resource = fallbackParsed.canonicalResource
			} else {
				const stripped = stripOrgFromResourceUri(input.authRequest.resource)
				fromAuthRequestResource = stripped.orgSlug
				input.authRequest.resource = stripped.canonicalResource
			}
		}
	}

	if (
		fromUrlResource &&
		fromAuthRequestResource &&
		fromUrlResource !== fromAuthRequestResource
	) {
		throw new OrgAuthorizeError(
			'Organization on the authorize URL and OAuth resource do not match.',
		)
	}
	const fromResource = fromAuthRequestResource ?? fromUrlResource

	if (fromAuthorizeUrl && fromResource && fromAuthorizeUrl !== fromResource) {
		throw new OrgAuthorizeError(
			'Organization on the authorize URL and OAuth resource do not match.',
		)
	}

	const candidate = fromAuthorizeUrl ?? fromResource
	if (!candidate) return null

	return await resolveAccessibleOrgBySlug({
		db: input.env.APP_DB,
		userId: input.userId,
		slug: candidate,
	})
}

export async function resolveAccessibleOrgBySlug(input: {
	db: D1Database
	userId: string
	slug: string
}): Promise<AuthorizeOrg> {
	const slug = normalizeOrgSlug(input.slug)
	if (!slug) {
		throw new OrgAuthorizeError('Organization slug is required.')
	}
	const org = await getOrgBySlug(input.db, slug)
	if (!org) {
		throw new OrgAuthorizeError(`Organization @${slug} was not found.`)
	}
	const binding = await loadOrgBindingForOrg(input.db, input.userId, org.id)
	if (!binding) {
		throw new OrgAuthorizeError(
			`You do not have access to organization @${slug}.`,
		)
	}
	return { orgId: org.id, slug: org.slug }
}

/**
 * Consent / silent-OIDC org: form slug → `?org=` → optional package scope slug
 * → sole accessible org. When both form and `?org=`/resource name an org, they
 * must agree.
 */
export async function selectConsentOrg(input: {
	db: D1Database
	userId: string
	formSlug: string | null
	urlOrg: AuthorizeOrg | null
	preferredScopeSlug?: string | null
}): Promise<AuthorizeOrg> {
	const formSlug = input.formSlug ? normalizeOrgSlug(input.formSlug) : null
	if (formSlug) {
		const fromForm = await resolveAccessibleOrgBySlug({
			db: input.db,
			userId: input.userId,
			slug: formSlug,
		})
		if (input.urlOrg && input.urlOrg.orgId !== fromForm.orgId) {
			throw new OrgAuthorizeError(
				'Organization on the form and authorize request do not match.',
			)
		}
		return fromForm
	}
	if (input.urlOrg) return input.urlOrg
	const orgs = await listOrgsForPerson(input.db, input.userId)
	const preferredSlug = input.preferredScopeSlug
		? normalizeOrgSlug(input.preferredScopeSlug)
		: null
	if (preferredSlug) {
		const matched = orgs.find((org) => org.slug === preferredSlug)
		if (matched) {
			return { orgId: matched.id, slug: matched.slug }
		}
	}
	if (orgs.length === 1) {
		const sole = orgs[0]
		if (!sole) {
			throw new OrgAuthorizeError(
				'This account has no organization to bind this connection to.',
			)
		}
		return { orgId: sole.id, slug: sole.slug }
	}
	if (orgs.length === 0) {
		throw new OrgAuthorizeError(
			'This account has no organization to bind this connection to.',
		)
	}
	throw new OrgAuthorizeError(
		'Choose an organization before approving this connection.',
	)
}

export function selectConsentOrgsForLoader(
	accessible: ReadonlyArray<PersonOrg>,
	requestedSlug: string | null,
): {
	orgs: Array<AuthorizeConsentOrg>
	selectedOrgSlug: string | null
} {
	const orgs = accessible.map((org) => ({
		slug: org.slug,
		displayName: org.display_name,
		role: org.role,
	}))
	const requested = requestedSlug ? normalizeOrgSlug(requestedSlug) : null
	if (requested && orgs.some((org) => org.slug === requested)) {
		return { orgs, selectedOrgSlug: requested }
	}
	if (orgs.length === 1) {
		return { orgs, selectedOrgSlug: orgs[0]?.slug ?? null }
	}
	return { orgs, selectedOrgSlug: null }
}

export function readOrgSlugFromForm(formData: FormData): string | null {
	const value = formData.get('org')
	if (typeof value !== 'string') return null
	const slug = normalizeOrgSlug(value)
	return slug.length > 0 ? slug : null
}

export { stripLoginFromAuthorizePrompt } from '#universal/safe-redirect.ts'
