import { normalizePackageInvocationExportName } from '@kody-internal/shared/public-urls.ts'

/**
 * Well-known export the platform invokes in sealed mode. Provider packages
 * must declare this export; ordinary execute / invoke / kody:@ import /
 * package MCP tools cannot expose or call it so `{ value }` never becomes
 * an RPC or import result.
 */
export const sealedSecretProviderExportName = './secretProvider'

export function createSealedSecretProviderExportDeniedMessage() {
	return 'Sealed secret-provider exports can only run at the fetch boundary. Ordinary execute and kody:@ imports cannot call them or observe resolved values.'
}

export function isSealedSecretProviderExport(exportName: string) {
	const trimmed = exportName.trim()
	if (!trimmed) return false
	return (
		normalizePackageInvocationExportName(trimmed) ===
		sealedSecretProviderExportName
	)
}

export function assertNotSealedSecretProviderExport(exportName: string) {
	if (isSealedSecretProviderExport(exportName)) {
		throw new Error(createSealedSecretProviderExportDeniedMessage())
	}
}
