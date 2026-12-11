import type {
	OwnerId,
	PersonId,
} from '@kody-internal/shared/owner-person-ids.ts'
import type { OAuthAuthorizePackageTool } from '#universal/loader-data.ts'
import {
	checkPermission,
	computeEffectivePermissions,
	packageResource,
} from '#worker/authorization/authorize.ts'
import { loadOrgBindingForOrg } from '#worker/orgs/repo.ts'
import {
	listPackageMcpTools,
	type PackageMcpToolManifestEntry,
} from '#worker/package-registry/manifest.ts'
import { getSavedPackageByName } from '#worker/package-registry/repo.ts'
import { loadServingPackageManifestBySourceId } from '#worker/package-registry/source.ts'
import type { SavedPackageRecord } from '#worker/package-registry/types.ts'
import { deriveRequestContext } from '#worker/request-context/request-context.ts'

export type PackageMcpAuthorizeFailureReason =
	| 'org_access'
	| 'package_not_found'
	| 'missing_permission'
	| 'manifest_unavailable'
	| 'no_mcp_tools'

export class PackageMcpAuthorizeError extends Error {
	readonly reason: PackageMcpAuthorizeFailureReason

	constructor(reason: PackageMcpAuthorizeFailureReason, message: string) {
		super(message)
		this.name = 'PackageMcpAuthorizeError'
		this.reason = reason
	}
}

export function isPackageMcpAuthorizeError(
	error: unknown,
): error is PackageMcpAuthorizeError {
	return error instanceof PackageMcpAuthorizeError
}

export type ResolvedPackageMcpAuthorizeTarget = {
	savedPackage: SavedPackageRecord
	tools: Array<PackageMcpToolManifestEntry>
}

/**
 * Resolve and authorize a package-scoped MCP authorization target fail-closed:
 * requires live org access, a live package row at `@<scope>/<leaf>` in that
 * org, live `package:execute` permission on that package, and at least one
 * declared MCP tool in the serving manifest's `kody.mcpTools`.
 */
export async function resolvePackageMcpAuthorizeTarget(input: {
	env: Env
	baseUrl: string
	personId: PersonId
	username?: string | null
	personalOrgId?: OwnerId
	org: { orgId: string; slug: string }
	packageName: string
}): Promise<ResolvedPackageMcpAuthorizeTarget> {
	const orgBinding = await loadOrgBindingForOrg(
		input.env.APP_DB,
		input.personId,
		input.org.orgId,
	)
	if (!orgBinding) {
		throw new PackageMcpAuthorizeError(
			'org_access',
			`You do not have access to organization @${input.org.slug}.`,
		)
	}

	const savedPackage = await getSavedPackageByName(input.env.APP_DB, {
		userId: orgBinding.org.id,
		name: input.packageName,
	})
	if (!savedPackage) {
		throw new PackageMcpAuthorizeError(
			'package_not_found',
			`Package ${input.packageName} was not found in @${input.org.slug}.`,
		)
	}

	const requestContext = deriveRequestContext({
		user: {
			userId: input.personId,
			...(input.username ? { username: input.username } : {}),
			...(input.personalOrgId ? { personalOrgId: input.personalOrgId } : {}),
		},
		source: { kind: 'session' },
		orgBinding,
	})
	const access = await computeEffectivePermissions({
		env: input.env,
		request: requestContext,
	})
	const decision = checkPermission(
		access,
		'package:execute',
		packageResource({
			id: savedPackage.id,
			userId: savedPackage.userId,
			label: savedPackage.name,
		}),
	)
	if (!decision.allowed) {
		throw new PackageMcpAuthorizeError(
			'missing_permission',
			`You do not have package:execute permission on ${input.packageName} in @${input.org.slug}.`,
		)
	}

	let manifestTools: Array<PackageMcpToolManifestEntry>
	try {
		const loaded = await loadServingPackageManifestBySourceId({
			env: input.env,
			baseUrl: input.baseUrl,
			userId: orgBinding.org.id,
			sourceId: savedPackage.sourceId,
		})
		manifestTools = listPackageMcpTools(loaded.manifest)
	} catch {
		throw new PackageMcpAuthorizeError(
			'manifest_unavailable',
			`Package ${input.packageName} does not have a published manifest with declared MCP tools.`,
		)
	}

	if (manifestTools.length === 0) {
		throw new PackageMcpAuthorizeError(
			'no_mcp_tools',
			`Package ${input.packageName} does not declare any MCP tools in kody.mcpTools.`,
		)
	}

	return {
		savedPackage,
		tools: manifestTools,
	}
}

export function toOAuthAuthorizePackageTools(
	tools: ReadonlyArray<PackageMcpToolManifestEntry>,
): Array<OAuthAuthorizePackageTool> {
	return tools.map((tool) => ({
		name: tool.name,
		title: tool.title ?? null,
		description: tool.description,
		annotations: tool.annotations ? { ...tool.annotations } : null,
	}))
}
