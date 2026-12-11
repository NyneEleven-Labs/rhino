import { readOrgIdFromGrantMetadata } from '#worker/orgs/oauth-grant.ts'
import {
	parseCanonicalScopedPackageName,
	parsePackageMcpResourcePath,
} from '#worker/package-mcp-resource.ts'

export type PackageScopedGrantBinding = {
	orgId: string
	personId: string
	packageId: string
	packageName: string
	packageResource: string
}

/**
 * Immutable package-scoped binding fields stamped onto both `props` and
 * `metadata` for package-scoped MCP OAuth grants.
 */
export function packageGrantBindingFields(input: PackageScopedGrantBinding): {
	props: PackageScopedGrantBinding
	metadata: PackageScopedGrantBinding
} {
	const binding: PackageScopedGrantBinding = {
		orgId: input.orgId,
		personId: input.personId,
		packageId: input.packageId,
		packageName: input.packageName,
		packageResource: input.packageResource,
	}
	return {
		props: { ...binding },
		metadata: { ...binding },
	}
}

function readNonEmptyStringField(
	record: Record<string, unknown>,
	key: keyof PackageScopedGrantBinding,
): string | null {
	const raw = record[key]
	if (typeof raw !== 'string') return null
	const trimmed = raw.trim()
	return trimmed.length > 0 ? trimmed : null
}

function hasNonEmptyPackageField(
	record: Record<string, unknown>,
	key: 'packageId' | 'packageName' | 'packageResource',
): boolean {
	if (!(key in record)) return false
	const raw = record[key]
	if (raw === undefined || raw === null) return false
	if (typeof raw === 'string') return raw.trim().length > 0
	return true
}

/**
 * Fail-closed detector: true if grant `props` or `metadata` carries any
 * package-binding marker so `/mcp`, `/api/me`, and Open API always reject
 * package-scoped or malformed package-marked grants.
 */
export function isPackageScopedGrantData(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false
	const record = value as Record<string, unknown>
	return (
		hasNonEmptyPackageField(record, 'packageId') ||
		hasNonEmptyPackageField(record, 'packageName') ||
		hasNonEmptyPackageField(record, 'packageResource')
	)
}

export const isPackageScopedGrantProps = isPackageScopedGrantData
export const isPackageScopedGrantMetadata = isPackageScopedGrantData

/**
 * Parse and cross-validate complete immutable package-binding fields from grant
 * `props` or `metadata`. Returns null if any field is missing or inconsistent.
 */
export function readPackageGrantBinding(
	value: unknown,
): PackageScopedGrantBinding | null {
	if (!value || typeof value !== 'object') return null
	const record = value as Record<string, unknown>
	const orgId = readNonEmptyStringField(record, 'orgId')
	const personId = readNonEmptyStringField(record, 'personId')
	const packageId = readNonEmptyStringField(record, 'packageId')
	const packageName = readNonEmptyStringField(record, 'packageName')
	const packageResource = readNonEmptyStringField(record, 'packageResource')
	if (!orgId || !personId || !packageId || !packageName || !packageResource) {
		return null
	}

	const parsedName = parseCanonicalScopedPackageName(packageName)
	if (!parsedName || parsedName.packageName !== packageName) return null

	let resourceUrl: URL
	try {
		resourceUrl = new URL(packageResource)
	} catch {
		return null
	}
	if (resourceUrl.search !== '' || resourceUrl.hash !== '') return null
	const parsedPath = parsePackageMcpResourcePath(resourceUrl.pathname)
	if (
		!parsedPath ||
		parsedPath.packageName !== packageName ||
		packageResource !== `${resourceUrl.origin}${parsedPath.resourcePath}`
	) {
		return null
	}

	return {
		orgId,
		personId,
		packageId,
		packageName,
		packageResource,
	}
}

export function readPackageResourceFromGrantMetadata(
	metadata: unknown,
): string | null {
	return readPackageGrantBinding(metadata)?.packageResource ?? null
}

/**
 * Silent OIDC (`prompt=none`) consent matching: requires org match plus exact
 * target resource/package identity match so `/mcp` and Package A/B grants never
 * silently authorize one another.
 */
export function grantMatchesConsentTarget(input: {
	metadata: unknown
	orgId: string
	target:
		| { kind: 'mcp' }
		| {
				kind: 'package'
				packageId: string
				packageName: string
				canonicalResource: string
		  }
}): boolean {
	if (readOrgIdFromGrantMetadata(input.metadata) !== input.orgId) {
		return false
	}
	if (input.target.kind === 'mcp') {
		return !isPackageScopedGrantMetadata(input.metadata)
	}
	const binding = readPackageGrantBinding(input.metadata)
	if (!binding) return false
	return (
		binding.orgId === input.orgId &&
		binding.packageId === input.target.packageId &&
		binding.packageName === input.target.packageName &&
		binding.packageResource === input.target.canonicalResource
	)
}
