import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
	appendFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { isExecutedDirectly, resolveNpmCommand } from './node-runtime.ts'

/**
 * Fork CLI release build (`NyneEleven-Labs/rhino`).
 *
 * Stamps `@kodycodes/cli` with plain semver `4.0.<run number>`, builds it,
 * checks the bundle pins `root-rhino-1`, packs a tarball plus a SHA-256
 * checksum file, and verifies the packed artifact. It never publishes; the
 * release workflow attaches the two files to a GitHub Release. The committed
 * `packages/cli/package.json` is restored on every exit path.
 *
 * Usage: node tools/cli-fork-release.ts --run-number <n> [--out <dir>]
 */

export const cliPackageName = '@kodycodes/cli'
export const forkCliMajorMinor = '4.0'
export const unreleasedCliVersion = '0.0.0-semantically-released'
export const rhinoTrustRootKid = 'root-rhino-1'
export const rhinoTrustRootPublicKey =
	'zFFzSb9rgMac1PfrrP_LvBOPMEx87-wlB1iCwUXbZq8'

const forkVersionPattern = /^4\.0\.(?:0|[1-9]\d*)$/
const runNumberPattern = /^[1-9]\d*$/
const sha256Pattern = /^[0-9a-f]{64}$/

const repoRoot = path.resolve(import.meta.dirname, '..')
const cliPackageJsonPath = path.join(
	repoRoot,
	'packages',
	'cli',
	'package.json',
)
const cliDistDir = path.join(repoRoot, 'packages', 'cli', 'dist')

export function forkCliVersion(runNumber: string | number): string {
	const text = String(runNumber).trim()
	if (!runNumberPattern.test(text)) {
		throw new Error(
			`The run number must be a positive integer (received ${JSON.stringify(text)}).`,
		)
	}
	return `${forkCliMajorMinor}.${text}`
}

/** Throws unless `version` is the plain `4.0.<n>` fork version. */
export function assertForkCliVersion(version: string, expected?: string): void {
	if (version === unreleasedCliVersion) {
		throw new Error(
			`The CLI version is ${unreleasedCliVersion}; a fork release needs a stamped ${forkCliMajorMinor}.<run number>.`,
		)
	}
	if (!forkVersionPattern.test(version)) {
		throw new Error(
			`The CLI version ${JSON.stringify(version)} is not plain semver ${forkCliMajorMinor}.<run number> (no prerelease or build suffix).`,
		)
	}
	if (expected !== undefined && version !== expected) {
		throw new Error(`The CLI version is ${version}, expected ${expected}.`)
	}
}

export function stampPackageJson(source: string, version: string): string {
	assertForkCliVersion(version)
	const manifest = JSON.parse(source) as { name?: unknown; version?: unknown }
	if (manifest.name !== cliPackageName) {
		throw new Error(
			`Expected package name ${cliPackageName}, found ${JSON.stringify(manifest.name)}.`,
		)
	}
	manifest.version = version
	return `${JSON.stringify(manifest, null, 2)}\n`
}

export function tarballFileName(version: string): string {
	return `kodycodes-cli-${version}.tgz`
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex')
}

/** `<64-hex>  <filename>` plus a newline, the `sha256sum` format. */
export function formatSha256File(filename: string, bytes: Uint8Array): string {
	return `${sha256Hex(bytes)}  ${filename}\n`
}

export function parseSha256File(text: string): {
	digest: string
	filename: string
} {
	const match = /^([0-9a-f]{64}) {2}([^\r\n]+)\r?\n?$/.exec(text)
	if (!match?.[1] || !match[2]) {
		throw new Error(
			'The checksum file is not in "<64-hex>  <filename>" format.',
		)
	}
	return { digest: match[1], filename: match[2] }
}

export function verifyChecksumFile(input: {
	tarballName: string
	tarball: Uint8Array
	checksumText: string
}): void {
	const parsed = parseSha256File(input.checksumText)
	if (!sha256Pattern.test(parsed.digest)) {
		throw new Error('The checksum digest is not 64 lowercase hex digits.')
	}
	if (parsed.filename !== input.tarballName) {
		throw new Error(
			`The checksum file names ${parsed.filename}, expected ${input.tarballName}.`,
		)
	}
	const actual = sha256Hex(input.tarball)
	if (parsed.digest !== actual) {
		throw new Error(
			`The checksum file digest ${parsed.digest} does not match the tarball digest ${actual}.`,
		)
	}
}

function listFiles(directory: string): Array<string> {
	const files: Array<string> = []
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const full = path.join(directory, entry.name)
		if (entry.isDirectory()) files.push(...listFiles(full))
		else if (entry.isFile()) files.push(full)
	}
	return files
}

/**
 * Fails when the built bundle does not pin the Rhino trust root kid and its
 * Ed25519 public key. Reads every `.js` file under `distDir`.
 */
export function verifyTrustRootInBundle(distDir: string): void {
	const bundle = listFiles(distDir)
		.filter((file) => file.endsWith('.js'))
		.map((file) => readFileSync(file, 'utf8'))
		.join('\n')
	const missing = [rhinoTrustRootKid, rhinoTrustRootPublicKey].filter(
		(needle) => !bundle.includes(needle),
	)
	if (missing.length > 0) {
		throw new Error(
			`The built CLI is missing the pinned Rhino trust root: ${missing.join(', ')}. Expected ${rhinoTrustRootKid} with public key ${rhinoTrustRootPublicKey} in ${distDir}.`,
		)
	}
}

/** Reads one file from an npm tarball (gzipped tar with a `package/` root). */
export function readTarballFile(
	tarball: Uint8Array,
	entryName: string,
): Buffer | null {
	const tar = gunzipSync(tarball)
	const text = (start: number, length: number) => {
		const raw = tar.subarray(start, start + length)
		const end = raw.indexOf(0)
		return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8')
	}
	let offset = 0
	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512)
		if (header.every((byte) => byte === 0)) break
		const name = text(offset, 100)
		const prefix = text(offset + 345, 155)
		const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8)
		const dataStart = offset + 512
		offset = dataStart + Math.ceil(size / 512) * 512
		const fullName = prefix ? `${prefix}/${name}` : name
		if (fullName === entryName) {
			return Buffer.from(tar.subarray(dataStart, dataStart + size))
		}
	}
	return null
}

/** Checks the packed tarball's manifest name and version. */
export function verifyPackedManifest(
	tarball: Uint8Array,
	expectedVersion: string,
): void {
	const manifestBytes = readTarballFile(tarball, 'package/package.json')
	if (!manifestBytes) {
		throw new Error('The tarball has no package/package.json.')
	}
	const manifest = JSON.parse(manifestBytes.toString('utf8')) as {
		name?: unknown
		version?: unknown
	}
	if (manifest.name !== cliPackageName) {
		throw new Error(
			`The packed package name is ${JSON.stringify(manifest.name)}, expected ${cliPackageName}.`,
		)
	}
	if (typeof manifest.version !== 'string') {
		throw new Error('The packed package has no version.')
	}
	assertForkCliVersion(manifest.version, expectedVersion)
}

/** `kody version` must print exactly the stamped version. */
export function verifyVersionCommandOutput(
	output: string,
	expectedVersion: string,
): void {
	const printed = output.trim()
	if (printed !== expectedVersion) {
		throw new Error(
			`The built CLI \`version\` command printed ${JSON.stringify(printed)}, expected ${expectedVersion}.`,
		)
	}
}

/** Verifies the packed artifact files written by the release build. */
export function verifyReleaseArtifacts(input: {
	version: string
	tarballName: string
	tarball: Uint8Array
	checksumText: string
}): void {
	verifyPackedManifest(input.tarball, input.version)
	verifyChecksumFile({
		tarballName: input.tarballName,
		tarball: input.tarball,
		checksumText: input.checksumText,
	})
}

function runCommand(
	command: string,
	args: Array<string>,
	options: { env?: NodeJS.ProcessEnv } = {},
): string {
	// Node refuses to spawn `npm.cmd` without a shell on Windows. The
	// arguments are fixed flags, a validated version, and the output folder,
	// so quote any that contain a space.
	const shell = process.platform === 'win32' && command.endsWith('.cmd')
	const result = spawnSync(
		command,
		shell ? args.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg)) : args,
		{
			cwd: repoRoot,
			encoding: 'utf8',
			shell,
			env: options.env ?? process.env,
			maxBuffer: 64 * 1024 * 1024,
		},
	)
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(' ')} failed (exit ${String(result.status)}):\n${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? result.error.message : ''}`,
		)
	}
	return result.stdout ?? ''
}

export function buildForkCliRelease(input: {
	runNumber: string | number
	outDir: string
}): { version: string; tarballPath: string; checksumPath: string } {
	const version = forkCliVersion(input.runNumber)
	const tarballName = tarballFileName(version)
	const original = readFileSync(cliPackageJsonPath, 'utf8')
	const outDir = path.resolve(repoRoot, input.outDir)
	mkdirSync(outDir, { recursive: true })
	try {
		writeFileSync(cliPackageJsonPath, stampPackageJson(original, version))
		const npm = resolveNpmCommand()
		runCommand(npm, ['run', 'build', '-w', cliPackageName])
		verifyTrustRootInBundle(cliDistDir)
		verifyVersionCommandOutput(
			runCommand(
				process.execPath,
				[path.join(cliDistDir, 'bin.js'), 'version'],
				{
					env: {
						...process.env,
						KODY_SKIP_SKILL_REFRESH: '1',
						KODY_SKIP_GIT_HELPER_REFRESH: '1',
					},
				},
			),
			version,
		)
		runCommand(npm, [
			'pack',
			'-w',
			cliPackageName,
			'--ignore-scripts',
			'--pack-destination',
			outDir,
		])
		const tarballPath = path.join(outDir, tarballName)
		const tarball = readFileSync(tarballPath)
		const checksumText = formatSha256File(tarballName, tarball)
		const checksumPath = `${tarballPath}.sha256`
		writeFileSync(checksumPath, checksumText)
		verifyReleaseArtifacts({
			version,
			tarballName,
			tarball,
			checksumText: readFileSync(checksumPath, 'utf8'),
		})
		return { version, tarballPath, checksumPath }
	} finally {
		writeFileSync(cliPackageJsonPath, original)
	}
}

function readFlag(argv: Array<string>, name: string): string | undefined {
	const index = argv.indexOf(`--${name}`)
	return index === -1 ? undefined : argv[index + 1]
}

function main(argv: Array<string> = process.argv.slice(2)) {
	const runNumber =
		readFlag(argv, 'run-number') ?? process.env.GITHUB_RUN_NUMBER
	if (!runNumber) {
		throw new Error('Pass --run-number <n> or set GITHUB_RUN_NUMBER.')
	}
	const result = buildForkCliRelease({
		runNumber,
		outDir: readFlag(argv, 'out') ?? 'artifacts/cli-release',
	})
	console.log(`Built ${cliPackageName}@${result.version}`)
	console.log(result.tarballPath)
	console.log(result.checksumPath)
	if (process.env.GITHUB_OUTPUT) {
		appendFileSync(process.env.GITHUB_OUTPUT, `version=${result.version}\n`)
	}
}

if (isExecutedDirectly(import.meta.url)) {
	main()
}
