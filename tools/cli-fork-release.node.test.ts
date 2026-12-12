import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import semver from 'semver'
import { afterEach, expect, test } from 'vitest'
import {
	assertForkCliVersion,
	formatSha256File,
	forkCliVersion,
	parseSha256File,
	rhinoTrustRootKid,
	rhinoTrustRootPublicKey,
	sha256Hex,
	stampPackageJson,
	tarballFileName,
	verifyChecksumFile,
	verifyPackedManifest,
	verifyReleaseArtifacts,
	verifyTrustRootInBundle,
	verifyVersionCommandOutput,
} from './cli-fork-release.ts'

const repoRoot = path.resolve(import.meta.dirname, '..')
const directories: Array<string> = []

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, { recursive: true, force: true })
	}
})

function tempDir() {
	const directory = mkdtempSync(path.join(tmpdir(), 'cli-fork-release-'))
	directories.push(directory)
	return directory
}

function tarEntry(name: string, content: string) {
	const data = Buffer.from(content)
	const header = Buffer.alloc(512)
	header.write(name, 0)
	header.write('0000644\0', 100)
	header.write('0000000\0', 108)
	header.write('0000000\0', 116)
	header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
	header.write('00000000000\0', 136)
	header.write('        ', 148)
	header.write('0', 156)
	header.write('ustar\0', 257)
	header.write('00', 263)
	let sum = 0
	for (const byte of header) sum += byte
	header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
	return Buffer.concat([
		header,
		data,
		Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length),
	])
}

function cliTarball(manifest: Record<string, unknown>) {
	return gzipSync(
		Buffer.concat([
			tarEntry('package/package.json', JSON.stringify(manifest)),
			tarEntry('package/dist/bin.js', 'console.log("cli")\n'),
			Buffer.alloc(1024),
		]),
	)
}

function writeBundle(files: Record<string, string>) {
	const dist = tempDir()
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(dist, name)), { recursive: true })
		writeFileSync(path.join(dist, name), text)
	}
	return dist
}

test('forkCliVersion stamps plain semver 4.0.<run number>', () => {
	expect(forkCliVersion(7)).toBe('4.0.7')
	expect(forkCliVersion('1234')).toBe('4.0.1234')
	for (const bad of ['', '0', '-1', '1.5', 'abc', '07', '1-rc.1']) {
		expect(() => forkCliVersion(bad)).toThrow(/positive integer/)
	}
})

test('assertForkCliVersion rejects the unreleased marker, prereleases, and mismatches', () => {
	expect(() => assertForkCliVersion('4.0.12', '4.0.12')).not.toThrow()
	expect(() => assertForkCliVersion('0.0.0-semantically-released')).toThrow(
		/semantically-released/,
	)
	for (const bad of [
		'4.0.12-rc.1',
		'4.0.12+build.5',
		'4.1.12',
		'3.85.1',
		'4.0',
		'v4.0.12',
	]) {
		expect(() => assertForkCliVersion(bad)).toThrow(/plain semver/)
	}
	expect(() => assertForkCliVersion('4.0.12', '4.0.13')).toThrow(
		/expected 4\.0\.13/,
	)
})

test('stampPackageJson keeps the package name and only changes the version', () => {
	const source = JSON.stringify({
		name: '@kodycodes/cli',
		version: '0.0.0-semantically-released',
		bin: { kody: 'dist/bin.js' },
	})
	const stamped = JSON.parse(stampPackageJson(source, '4.0.9')) as Record<
		string,
		unknown
	>
	expect(stamped).toEqual({
		name: '@kodycodes/cli',
		version: '4.0.9',
		bin: { kody: 'dist/bin.js' },
	})
	expect(() => stampPackageJson(source, '4.0.9-beta.1')).toThrow(/plain semver/)
	expect(() =>
		stampPackageJson(JSON.stringify({ name: '@kodycodes/other' }), '4.0.9'),
	).toThrow(/package name/)
})

test('the committed CLI manifest is restored unchanged by a stamp round trip', () => {
	const committed = readFileSync(
		path.join(repoRoot, 'packages/cli/package.json'),
		'utf8',
	)
	const stamped = stampPackageJson(committed, '4.0.1')
	expect(JSON.parse(stamped).version).toBe('4.0.1')
	expect(JSON.parse(committed).version).toBe('0.0.0-semantically-released')
})

test('checksum file uses <64-hex>  <filename> and matches the tarball', () => {
	const tarball = cliTarball({ name: '@kodycodes/cli', version: '4.0.3' })
	const name = tarballFileName('4.0.3')
	expect(name).toBe('kodycodes-cli-4.0.3.tgz')
	const text = formatSha256File(name, tarball)
	expect(text).toBe(`${sha256Hex(tarball)}  kodycodes-cli-4.0.3.tgz\n`)
	expect(text).toMatch(/^[0-9a-f]{64} {2}kodycodes-cli-4\.0\.3\.tgz\n$/)
	expect(parseSha256File(text).filename).toBe(name)
	expect(() =>
		verifyChecksumFile({ tarballName: name, tarball, checksumText: text }),
	).not.toThrow()
})

test('checksum verification fails on a wrong digest, filename, or format', () => {
	const tarball = cliTarball({ name: '@kodycodes/cli', version: '4.0.3' })
	const name = tarballFileName('4.0.3')
	const check = (checksumText: string) =>
		verifyChecksumFile({ tarballName: name, tarball, checksumText })
	expect(() => check(`${'0'.repeat(64)}  ${name}\n`)).toThrow(/does not match/)
	expect(() => check(`${sha256Hex(tarball)}  other.tgz\n`)).toThrow(
		/expected kodycodes-cli-4\.0\.3\.tgz/,
	)
	expect(() => check(`${sha256Hex(tarball)} ${name}\n`)).toThrow(/format/)
	expect(() => check('')).toThrow(/format/)
})

test('packed manifest must be @kodycodes/cli at the expected plain version', () => {
	const pack = (manifest: Record<string, unknown>) => cliTarball(manifest)
	expect(() =>
		verifyPackedManifest(
			pack({ name: '@kodycodes/cli', version: '4.0.5' }),
			'4.0.5',
		),
	).not.toThrow()
	expect(() =>
		verifyPackedManifest(
			pack({ name: '@kodycodes/cli', version: '0.0.0-semantically-released' }),
			'4.0.5',
		),
	).toThrow(/semantically-released/)
	expect(() =>
		verifyPackedManifest(
			pack({ name: '@kodycodes/cli', version: '4.0.5-rc.1' }),
			'4.0.5',
		),
	).toThrow(/plain semver/)
	expect(() =>
		verifyPackedManifest(
			pack({ name: '@kodycodes/cli', version: '4.0.6' }),
			'4.0.5',
		),
	).toThrow(/expected 4\.0\.5/)
	expect(() =>
		verifyPackedManifest(
			pack({ name: '@kodycodes/renamed', version: '4.0.5' }),
			'4.0.5',
		),
	).toThrow(/package name/)
	expect(() =>
		verifyPackedManifest(
			gzipSync(
				Buffer.concat([
					tarEntry('package/dist/bin.js', ''),
					Buffer.alloc(1024),
				]),
			),
			'4.0.5',
		),
	).toThrow(/no package\/package\.json/)
})

test('verifyReleaseArtifacts passes a consistent tarball and checksum', () => {
	const tarball = cliTarball({ name: '@kodycodes/cli', version: '4.0.8' })
	const tarballName = tarballFileName('4.0.8')
	expect(() =>
		verifyReleaseArtifacts({
			version: '4.0.8',
			tarballName,
			tarball,
			checksumText: formatSha256File(tarballName, tarball),
		}),
	).not.toThrow()
	expect(() =>
		verifyReleaseArtifacts({
			version: '4.0.8',
			tarballName,
			tarball,
			checksumText: `${'f'.repeat(64)}  ${tarballName}\n`,
		}),
	).toThrow(/does not match/)
})

test('version command output must be exactly the stamped version', () => {
	expect(() => verifyVersionCommandOutput('4.0.5\n', '4.0.5')).not.toThrow()
	expect(() =>
		verifyVersionCommandOutput('0.0.0-semantically-released\n', '4.0.5'),
	).toThrow(/printed "0\.0\.0-semantically-released"/)
	expect(() => verifyVersionCommandOutput('kody 4.0.5\n', '4.0.5')).toThrow(
		/printed/,
	)
})

test('root-rhino-1 build gate passes when the kid and public key are in the bundle', () => {
	const dist = writeBundle({
		'bin.js': 'import "./chunk.js"\n',
		'chunk-roots.js': `const roots=[{kid:'${rhinoTrustRootKid}',x:'${rhinoTrustRootPublicKey}'}]\n`,
	})
	expect(rhinoTrustRootPublicKey).toBe(
		'zFFzSb9rgMac1PfrrP_LvBOPMEx87-wlB1iCwUXbZq8',
	)
	expect(() => verifyTrustRootInBundle(dist)).not.toThrow()
})

test('root-rhino-1 build gate fails loudly when the kid or public key is missing', () => {
	const noKid = writeBundle({
		'bin.js': `const x='${rhinoTrustRootPublicKey}'\n`,
	})
	expect(() => verifyTrustRootInBundle(noKid)).toThrow(/root-rhino-1/)
	const noKey = writeBundle({ 'bin.js': `const kid='${rhinoTrustRootKid}'\n` })
	expect(() => verifyTrustRootInBundle(noKey)).toThrow(
		/zFFzSb9rgMac1PfrrP_LvBOPMEx87-wlB1iCwUXbZq8/,
	)
	const neither = writeBundle({
		'bin.js': "const roots=[{kid:'root-1'},{kid:'root-2'}]\n",
	})
	expect(() => verifyTrustRootInBundle(neither)).toThrow(
		/missing the pinned Rhino trust root: root-rhino-1, zFFz/,
	)
})

test('the shared trust root source pins the same kid and public key as the gate', () => {
	const source = readFileSync(
		path.join(
			repoRoot,
			'packages/shared/src/execution-context-protocol/server-keys.ts',
		),
		'utf8',
	)
	expect(source).toContain(
		`{ kid: '${rhinoTrustRootKid}', x: '${rhinoTrustRootPublicKey}' }`,
	)
})

test('@kodycodes/cli esbuild range is satisfied by the hoisted workspace esbuild', () => {
	const cliManifest = JSON.parse(
		readFileSync(path.join(repoRoot, 'packages/cli/package.json'), 'utf8'),
	) as { dependencies: Record<string, string> }
	const rootManifest = JSON.parse(
		readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
	) as { devDependencies: Record<string, string> }
	const lock = JSON.parse(
		readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
	) as {
		packages: Record<
			string,
			{ version?: string; dependencies?: Record<string, string> }
		>
	}
	const range = cliManifest.dependencies.esbuild
	expect(range).toBe('^0.28.2')
	expect(range).toBe(rootManifest.devDependencies.esbuild)
	const hoisted = lock.packages['node_modules/esbuild']?.version
	expect(hoisted).toBeDefined()
	expect(semver.satisfies(hoisted!, range!)).toBe(true)
	expect(lock.packages['packages/cli']?.dependencies?.esbuild).toBe(range)
})

const workflow = readFileSync(
	path.join(repoRoot, '.github/workflows/release-cli-fork.yml'),
	'utf8',
)
const upstreamPublish = readFileSync(
	path.join(repoRoot, '.github/workflows/publish-cli.yml'),
	'utf8',
)

test('fork release workflow runs on main pushes and dispatch, only on the fork', () => {
	expect(workflow).toMatch(/^on:\n {2}push:\n {4}branches:\n {6}- main\n/m)
	expect(workflow).toContain('workflow_dispatch:')
	expect(workflow).toContain("if: github.repository == 'NyneEleven-Labs/rhino'")
	expect(workflow).toContain('group: release-cli-fork')
	expect(workflow).toContain('cancel-in-progress: false')
	expect(workflow).toMatch(/^permissions:\n {2}contents: write\n/m)
	expect(workflow).not.toContain('id-token')
	expect(workflow).not.toContain('npm publish')
})

test('fork release workflow builds with the run number and publishes a plain release', () => {
	expect(workflow).toContain('./.github/actions/setup-validate')
	expect(workflow).toContain(
		'node tools/cli-fork-release.ts --run-number "$RUN_NUMBER"',
	)
	expect(workflow).toContain('RUN_NUMBER: ${{ github.run_number }}')
	expect(workflow).toContain('cli-v${VERSION}')
	expect(workflow).toContain('kodycodes-cli-${VERSION}.tgz')
	expect(workflow).toContain('checksum="${tarball}.sha256"')
	expect(workflow).toContain('gh release create')
	expect(workflow).not.toContain('--draft')
	expect(workflow).not.toContain('--prerelease')
})

test('upstream CLI publishing stays disabled on the fork', () => {
	expect(upstreamPublish).toContain("if: github.repository == 'kody-hq/kody'")
})
