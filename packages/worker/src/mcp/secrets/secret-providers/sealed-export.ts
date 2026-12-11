import {
	assertNotSealedSecretProviderExport,
	createSealedSecretProviderExportDeniedMessage,
	isSealedSecretProviderExport,
	sealedSecretProviderExportName,
} from '#worker/secrets/sealed-secret-provider-export.ts'

export {
	assertNotSealedSecretProviderExport,
	isSealedSecretProviderExport,
	sealedSecretProviderExportName,
}

export function sealedSecretProviderExportDeniedResponse() {
	return {
		status: 403 as const,
		code: 'sealed_secret_provider' as const,
		message: createSealedSecretProviderExportDeniedMessage(),
	}
}
