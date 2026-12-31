export const testEnv: Readonly<{
	KODY_CLI_CREDENTIAL_STORE: 'file'
	KODY_DEV_STUB_RUNTIME: '1'
	KODY_SKIP_SKILL_REFRESH: '1'
	KODY_SKIP_GIT_HELPER_REFRESH: '1'
}>
export function resolveTestArgs(args: string[], root?: string): string[]
export function buildTestCommandArgs(files: string[]): string[]
