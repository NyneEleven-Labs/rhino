import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import os, { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { after, mock, test } from 'node:test'
import { gzipSync } from 'node:zlib'

const testHome = mkdtempSync(join(tmpdir(), 'kody-rhino-cli-update-'))
mock.method(os, 'homedir', () => testHome)
syncBuiltinESMExports()
process.env.XDG_CONFIG_HOME = testHome
process.env.APPDATA = testHome
delete process.env.RHINO_CLI_RELEASE_TOKEN
delete process.env.GH_TOKEN

after(() => {
	rmSync(testHome, { recursive: true, force: true })
})

const releases = await import('../src/execution-context/rhino-releases.js')
const autoUpdate = await import('../src/execution-context/auto-update.js')
const serviceCommands =
	await import('../src/execution-context/service-commands.js')
const commands = await import('../src/execution-context/commands.js')
const service = await import('../src/execution-context/service.js')
const { buildUsage } = await import('../src/help.js')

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

function cliTarball(version: string) {
	return gzipSync(
		Buffer.concat([
			tarEntry(
				'package/package.json',
				JSON.stringify({ name: '@kodycodes/cli', version }),
			),
			tarEntry('package/dist/bin.js', `console.log('${version}')\n`),
			Buffer.alloc(1024),
		]),
	)
}

function sha256Hex(bytes: Uint8Array) {
	return createHash('sha256').update(bytes).digest('hex')
}

test('selectLatestForkCliRelease picks highest valid cli-v<semver> with .tgz and .sha256 assets', () => {
	const api = 'https://api.github.com'
	const selected = releases.selectLatestForkCliRelease([
		{
			tag_name: 'cli-v9.9.9',
			draft: true,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-cli-9.9.9.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/1`,
				},
				{
					name: 'kodycodes-cli-9.9.9.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/2`,
				},
			],
		},
		{
			tag_name: 'cli-v8.0.0',
			draft: false,
			prerelease: true,
			assets: [
				{
					name: 'kodycodes-cli-8.0.0.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/3`,
				},
				{
					name: 'kodycodes-cli-8.0.0.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/4`,
				},
			],
		},
		{
			tag_name: 'cli-v7.0.0-rc.1',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-cli-7.0.0-rc.1.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/5`,
				},
				{
					name: 'kodycodes-cli-7.0.0-rc.1.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/6`,
				},
			],
		},
		{
			tag_name: 'desktop-v99.0.0',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-desktop-99.0.0.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/7`,
				},
				{
					name: 'kodycodes-desktop-99.0.0.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/8`,
				},
			],
		},
		{
			tag_name: 'v50.0.0',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-cli-50.0.0.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/9`,
				},
				{
					name: 'kodycodes-cli-50.0.0.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/10`,
				},
			],
		},
		{
			tag_name: 'cli-vv6.0.0',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-cli-6.0.0.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/11`,
				},
				{
					name: 'kodycodes-cli-6.0.0.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/12`,
				},
			],
		},
		{
			tag_name: 'cli-v4.0.99',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-cli-4.0.99.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/13`,
				},
			],
		},
		{
			tag_name: 'cli-v4.0.2',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-cli-4.0.2.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/14`,
				},
				{
					name: 'kodycodes-cli-4.0.2.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/15`,
				},
			],
		},
		{
			tag_name: 'cli-v4.0.10',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'other.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/16`,
				},
				{
					name: 'other.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/17`,
				},
				{
					name: 'kodycodes-cli-4.0.10.tgz',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/18`,
				},
				{
					name: 'kodycodes-cli-4.0.10.tgz.sha256',
					url: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/19`,
				},
			],
		},
		{
			tag_name: 'cli-v4.0.11',
			draft: false,
			prerelease: false,
			assets: [
				{
					name: 'kodycodes-cli-4.0.11.tgz',
					url: 'https://evil.example.com/assets/20',
				},
				{
					name: 'kodycodes-cli-4.0.11.tgz.sha256',
					url: 'https://evil.example.com/assets/21',
				},
			],
		},
	])
	assert.deepEqual(selected, {
		version: '4.0.10',
		tagName: 'cli-v4.0.10',
		tarballName: 'kodycodes-cli-4.0.10.tgz',
		tarballUrl: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/18`,
		checksumName: 'kodycodes-cli-4.0.10.tgz.sha256',
		checksumUrl: `${api}/repos/NyneEleven-Labs/rhino/releases/assets/19`,
	})
})

test('fetchLatestForkCliRelease follows same-origin Link rel=next when page 1 has only non-CLI releases', async () => {
	const pages: Array<string> = []
	const selected = await releases.fetchLatestForkCliRelease({
		token: 'tok-123',
		fetchFn: (async (url: string | URL, init?: RequestInit) => {
			const href = String(url)
			pages.push(href)
			const headers = new Headers(init?.headers)
			assert.equal(headers.get('authorization'), 'Bearer tok-123')
			assert.equal(headers.get('accept'), 'application/vnd.github+json')
			assert.equal(headers.get('user-agent'), releases.rhinoReleaseUserAgent)
			if (href.endsWith('per_page=100')) {
				return new Response(
					JSON.stringify([
						{
							tag_name: 'desktop-v1.0.0',
							draft: false,
							prerelease: false,
							assets: [],
						},
					]),
					{
						status: 200,
						headers: {
							'content-type': 'application/json',
							link: '<https://api.github.com/repos/NyneEleven-Labs/rhino/releases?per_page=100&page=2>; rel="next"',
						},
					},
				)
			}
			return Response.json([
				{
					tag_name: 'cli-v4.0.7',
					draft: false,
					prerelease: false,
					assets: [
						{
							name: 'kodycodes-cli-4.0.7.tgz',
							url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/70',
						},
						{
							name: 'kodycodes-cli-4.0.7.tgz.sha256',
							url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/71',
						},
					],
				},
			])
		}) as typeof fetch,
	})
	assert.equal(selected.version, '4.0.7')
	assert.equal(pages.length, 2)
})

test('resolveGitHubReleaseToken enforces strict precedence, clear errors, redaction, and bounded gh timeout', async () => {
	let ghCalls = 0
	const neverRunGh = async () => {
		ghCalls += 1
		return { ok: true, stdout: 'gho_from_cli\n', stderr: '' }
	}

	assert.deepEqual(
		await releases.resolveGitHubReleaseToken({
			env: {
				RHINO_CLI_RELEASE_TOKEN: '  rhino-tok  ',
				GH_TOKEN: 'gh-env-tok',
			},
			runGhAuthToken: neverRunGh,
		}),
		{ token: 'rhino-tok', source: 'RHINO_CLI_RELEASE_TOKEN' },
	)
	assert.equal(ghCalls, 0)

	assert.deepEqual(
		await releases.resolveGitHubReleaseToken({
			env: {
				RHINO_CLI_RELEASE_TOKEN: '   ',
				GH_TOKEN: 'gh-env-tok',
			},
			runGhAuthToken: neverRunGh,
		}),
		{ token: 'gh-env-tok', source: 'GH_TOKEN' },
	)
	assert.equal(ghCalls, 0)

	assert.deepEqual(
		await releases.resolveGitHubReleaseToken({
			env: { RHINO_CLI_RELEASE_TOKEN: '', GH_TOKEN: '' },
			runGhAuthToken: async () => {
				ghCalls += 1
				return { ok: true, stdout: 'gho_from_cli\n', stderr: '' }
			},
		}),
		{ token: 'gho_from_cli', source: 'gh' },
	)
	assert.equal(ghCalls, 1)

	await assert.rejects(
		releases.resolveGitHubReleaseToken({
			env: {},
			runGhAuthToken: async () => ({
				ok: false,
				stdout: 'gho_secret_never_echo',
				stderr: 'not logged in',
				code: 1,
			}),
		}),
		(error: unknown) => {
			assert.ok(error instanceof Error)
			assert.match(error.message, /NyneEleven-Labs\/rhino/)
			assert.match(error.message, /RHINO_CLI_RELEASE_TOKEN/)
			assert.match(error.message, /GH_TOKEN/)
			assert.match(error.message, /gh auth login/)
			assert.doesNotMatch(error.message, /gho_secret_never_echo/)
			return true
		},
	)

	// Real subprocess timeout check with a fake `gh` executable in a temp dir.
	const fakeBinDir = mkdtempSync(join(tmpdir(), 'kody-fake-gh-'))
	const slowScript = join(fakeBinDir, 'slow-gh.mjs')
	writeFileSync(
		slowScript,
		'setTimeout(() => { console.log("late-token") }, 15000);\n',
	)
	if (process.platform === 'win32') {
		writeFileSync(
			join(fakeBinDir, 'gh.cmd'),
			`@echo off\r\n"${process.execPath}" "${slowScript}"\r\n`,
		)
	} else {
		const ghBin = join(fakeBinDir, 'gh')
		writeFileSync(
			ghBin,
			`#!/bin/sh\nexec "${process.execPath}" "${slowScript}"\n`,
		)
		chmodSync(ghBin, 0o755)
	}
	const started = Date.now()
	await assert.rejects(
		releases.resolveGitHubReleaseToken({
			env: {
				...process.env,
				RHINO_CLI_RELEASE_TOKEN: '',
				GH_TOKEN: '',
				PATH: fakeBinDir,
				Path: fakeBinDir,
			},
			ghTimeoutMs: 120,
		}),
		/gh auth token timed out/,
	)
	assert.ok(Date.now() - started < 5_000, 'timed out promptly without hanging')
	rmSync(fakeBinDir, { recursive: true, force: true })

	const sanitized = releases.sanitizeReleaseError(
		new Error(
			'Failed Bearer my-secret-token and ghp_AbCdEfGhIjKlMnOpQrSt and github_pat_1234567890_abc',
		),
		'my-secret-token',
	)
	assert.doesNotMatch(sanitized, /my-secret-token/)
	assert.doesNotMatch(sanitized, /ghp_AbCdEfGhIjKlMnOpQrSt/)
	assert.doesNotMatch(sanitized, /github_pat_1234567890_abc/)
})

test('private asset download sends auth only to GitHub API origin, strips across redirects, and enforces size limit', async () => {
	const seen: Array<{
		url: string
		auth: string | null
		accept: string | null
		ua: string | null
	}> = []
	const secret = 'ghp_PrivateDownloadSecret123456'
	const payload = Buffer.from('tarball-bytes')
	const downloaded = await releases.downloadGitHubReleaseAsset({
		url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/10',
		token: secret,
		maxBytes: 1024,
		fetchFn: (async (url: string | URL, init?: RequestInit) => {
			const href = String(url)
			const headers = new Headers(init?.headers)
			seen.push({
				url: href,
				auth: headers.get('authorization'),
				accept: headers.get('accept'),
				ua: headers.get('user-agent'),
			})
			if (
				href ===
				'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/10'
			) {
				return new Response(null, {
					status: 302,
					headers: {
						location:
							'https://objects.githubusercontent.com/github-production-release-asset/10?token=signed',
					},
				})
			}
			if (
				href.startsWith(
					'https://objects.githubusercontent.com/github-production-release-asset/10',
				)
			) {
				// Even if blob storage redirects back to api.github.com, auth must stay stripped.
				return new Response(null, {
					status: 302,
					headers: {
						location: 'https://api.github.com/post-cross-origin',
					},
				})
			}
			return new Response(payload)
		}) as typeof fetch,
	})
	assert.deepEqual(downloaded, payload)
	assert.equal(seen.length, 3)
	assert.deepEqual(seen[0], {
		url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/10',
		auth: `Bearer ${secret}`,
		accept: 'application/octet-stream',
		ua: releases.rhinoReleaseUserAgent,
	})
	assert.deepEqual(seen[1], {
		url: 'https://objects.githubusercontent.com/github-production-release-asset/10?token=signed',
		auth: null,
		accept: null,
		ua: null,
	})
	assert.deepEqual(seen[2], {
		url: 'https://api.github.com/post-cross-origin',
		auth: null,
		accept: null,
		ua: null,
	})

	await assert.rejects(
		releases.downloadGitHubReleaseAsset({
			url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/10',
			token: secret,
			maxBytes: 1024,
			fetchFn: (async () =>
				new Response(null, {
					status: 302,
					headers: { location: 'http://insecure.example.com/file.tgz' },
				})) as typeof fetch,
		}),
		/insecure HTTP redirect/,
	)

	await assert.rejects(
		releases.downloadGitHubReleaseAsset({
			url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/10',
			token: secret,
			maxBytes: 5,
			fetchFn: (async () => new Response(Buffer.alloc(10))) as typeof fetch,
		}),
		/tarball is too large/,
	)
})

test('parseReleaseSha256 and downloadVerifiedForkCliRelease accept valid formats and reject bad checksums', async () => {
	const tarball = cliTarball('4.0.25')
	const digest = sha256Hex(tarball)
	const fileName = 'kodycodes-cli-4.0.25.tgz'
	assert.equal(
		releases.parseReleaseSha256(`${digest}  ${fileName}\n`, fileName),
		digest,
	)
	assert.equal(
		releases.parseReleaseSha256(`${digest.toUpperCase()}\n`, fileName),
		digest,
	)
	assert.throws(
		() => releases.parseReleaseSha256('', fileName),
		/empty or malformed/,
	)
	assert.throws(
		() => releases.parseReleaseSha256(`${digest} ${fileName}\n`, fileName),
		/malformed/,
	)
	assert.throws(
		() => releases.parseReleaseSha256(`${digest}  other.tgz\n`, fileName),
		/expected kodycodes-cli-4\.0\.25\.tgz/,
	)
	assert.throws(
		() => releases.parseReleaseSha256(`${digest}\n${digest}\n`, fileName),
		/empty or malformed/,
	)

	const verified = await releases.downloadVerifiedForkCliRelease({
		release: {
			version: '4.0.25',
			tagName: 'cli-v4.0.25',
			tarballName: fileName,
			tarballUrl:
				'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/1',
			checksumName: `${fileName}.sha256`,
			checksumUrl:
				'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/2',
		},
		token: 'tok-ok',
		fetchFn: (async (url: string | URL) => {
			if (String(url).endsWith('/2')) return new Response(`${digest}\n`)
			return new Response(tarball)
		}) as typeof fetch,
	})
	assert.equal(verified.version, '4.0.25')
	assert.equal(verified.sha256, digest)
	assert.equal(verified.integrity, `sha256:${digest}`)
	assert.deepEqual(verified.tarball, tarball)
	assert.equal(
		releases.verifyTarballSha256({
			tarball,
			checksumText: `${digest}  ${fileName}\n`,
			tarballName: fileName,
			version: '4.0.25',
		}),
		digest,
	)
	assert.throws(
		() =>
			releases.verifyTarballSha256({
				tarball,
				checksumText: `${'f'.repeat(64)}  ${fileName}\n`,
				tarballName: fileName,
				version: '4.0.25',
			}),
		/SHA-256 checksum mismatch/,
	)
})

test('kody update and local kody daemon update install verified fork tarball, clean temp files, and restart services', async () => {
	const apiUrl = 'https://api.rhino.test'
	const ecid = 'ec_update_test'
	const paths = service.servicePaths({ apiUrl, ecid, manager: 'systemd' })
	mkdirSync(dirname(paths.unitPath), { recursive: true })
	mkdirSync(paths.workingDir, { recursive: true })
	writeFileSync(paths.unitPath, 'unit-placeholder')
	writeFileSync(
		join(paths.workingDir, 'context.json'),
		JSON.stringify({ ecid, name: 'test', apiUrl, orgSlug: null }),
	)

	const tarball = cliTarball('4.0.33')
	const digest = sha256Hex(tarball)
	const tarballName = 'kodycodes-cli-4.0.33.tgz'
	const tempRoot = mkdtempSync(join(tmpdir(), 'kody-update-temp-root-'))
	const entryDir = mkdtempSync(join(tmpdir(), 'kody-cli-entry-'))
	const entryPath = join(entryDir, 'bin.js')
	writeFileSync(entryPath, '')

	const releaseFetch = (async (url: string | URL) => {
		const href = String(url)
		if (href.includes('/releases?')) {
			return Response.json([
				{
					tag_name: 'cli-v4.0.33',
					draft: false,
					prerelease: false,
					assets: [
						{
							name: tarballName,
							url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/331',
						},
						{
							name: `${tarballName}.sha256`,
							url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/332',
						},
					],
				},
			])
		}
		if (href.endsWith('/332')) {
			return new Response(`${digest}  ${tarballName}\n`)
		}
		if (href.endsWith('/331')) {
			return new Response(null, {
				status: 302,
				headers: {
					location: `https://objects.githubusercontent.com/${tarballName}`,
				},
			})
		}
		return new Response(tarball)
	}) as typeof fetch

	const spawnCalls: Array<{
		file: string
		args: Array<string>
		tarballExists: boolean
	}> = []
	const out: Array<string> = []
	const code = await serviceCommands.runUpdate({
		apiUrl,
		clientVersion: '0.0.0-semantically-released',
		write: (text) => out.push(text),
		platform: 'linux',
		entryPath,
		nodePath: '/usr/local/bin/node',
		tmpDir: null,
		fetchFn: releaseFetch,
		update: {
			env: { RHINO_CLI_RELEASE_TOKEN: 'tok-update', PATH: '/usr/bin' },
			tempRoot,
			npmPath: '/usr/bin/npm',
			spawnSyncFn: ((file: string, args: Array<string>) => {
				const installTarget = args[0] === 'install' ? args[2] : undefined
				spawnCalls.push({
					file,
					args,
					tarballExists: installTarget ? existsSync(installTarget) : false,
				})
				if (args[1] === 'version') {
					return { status: 0, stdout: '4.0.33\n', stderr: '' } as never
				}
				return { status: 0, stdout: '', stderr: '' } as never
			}) as unknown as typeof spawnSync,
		},
	})
	assert.equal(code, 0)
	assert.equal(spawnCalls[0]!.file, '/usr/bin/npm')
	assert.equal(spawnCalls[0]!.args[0], 'install')
	assert.equal(spawnCalls[0]!.args[1], '-g')
	assert.match(spawnCalls[0]!.args[2]!, /kodycodes-cli-4\.0\.33\.tgz$/)
	assert.equal(spawnCalls[0]!.tarballExists, true)
	assert.equal(
		spawnCalls.some((c) => c.args.includes('@kodycodes/cli@latest')),
		false,
	)
	assert.deepEqual(
		readdirSync(tempRoot),
		[],
		'temp tarball dir cleaned up on success',
	)
	assert.equal(spawnCalls[1]!.args[1], 'daemon')
	assert.equal(spawnCalls[1]!.args[2], 'install')
	assert.match(
		out.join(''),
		/kody is now 4\.0\.33\. Restarted 1 service\(s\) onto it\./,
	)

	// Checksum mismatch aborts before running npm or creating temp files.
	let npmCalledOnBadSha = false
	await assert.rejects(
		serviceCommands.runUpdate({
			apiUrl,
			clientVersion: '4.0.1',
			write: () => {},
			platform: 'linux',
			entryPath,
			tmpDir: null,
			fetchFn: (async (url: string | URL) => {
				const href = String(url)
				if (href.includes('/releases?')) return releaseFetch(url)
				if (href.endsWith('/332'))
					return new Response(`${'0'.repeat(64)}  ${tarballName}\n`)
				return releaseFetch(url)
			}) as typeof fetch,
			update: {
				env: { RHINO_CLI_RELEASE_TOKEN: 'tok-update' },
				tempRoot,
				npmPath: '/usr/bin/npm',
				spawnSyncFn: (() => {
					npmCalledOnBadSha = true
					return { status: 0, stdout: '', stderr: '' } as never
				}) as typeof spawnSync,
			},
		}),
		/SHA-256 checksum mismatch/,
	)
	assert.equal(npmCalledOnBadSha, false)
	assert.deepEqual(readdirSync(tempRoot), [])

	// Failure during npm install -g cleans up temp files and does not leak token.
	const secret = 'ghp_FailSecret999999999999'
	await assert.rejects(
		serviceCommands.runUpdate({
			apiUrl,
			clientVersion: '4.0.1',
			write: () => {},
			platform: 'linux',
			entryPath,
			tmpDir: null,
			fetchFn: releaseFetch,
			update: {
				env: { RHINO_CLI_RELEASE_TOKEN: secret },
				tempRoot,
				npmPath: '/usr/bin/npm',
				spawnSyncFn: (() => ({
					status: 1,
					error: new Error(`npm failed with ${secret}`),
					stdout: '',
					stderr: '',
				})) as unknown as typeof spawnSync,
			},
		}),
		(error: unknown) => {
			assert.ok(error instanceof Error)
			assert.doesNotMatch(error.message, new RegExp(secret))
			return true
		},
	)
	assert.deepEqual(
		readdirSync(tempRoot),
		[],
		'temp tarball dir cleaned up on failure',
	)

	// Local `kody daemon update` uses the same verified fork tarball flow.
	const daemonCalls: Array<Array<string>> = []
	const daemonCode = await commands.runExecutionContextCommand({
		command: 'daemon',
		positionals: ['update'],
		values: {},
		apiUrl,
		token: async () => 'unused',
		clientVersion: '4.0.1',
		write: () => {},
		fetchFn: releaseFetch,
		service: {
			platform: 'linux',
			entryPath,
			nodePath: '/usr/local/bin/node',
			tmpDir: null,
			update: {
				env: { RHINO_CLI_RELEASE_TOKEN: 'tok-update' },
				tempRoot,
				npmPath: '/usr/bin/npm',
				spawnSyncFn: ((_file: string, args: Array<string>) => {
					daemonCalls.push(args)
					return { status: 0, stdout: '4.0.33\n', stderr: '' } as never
				}) as unknown as typeof spawnSync,
			},
		},
	})
	assert.equal(daemonCode, 0)
	assert.match(daemonCalls[0]![2]!, /kodycodes-cli-4\.0\.33\.tgz$/)

	// Ephemeral `npx` guidance points at Rhino GitHub Releases, not stock npm.
	const npxOut: Array<string> = []
	assert.equal(
		await serviceCommands.runUpdate({
			apiUrl,
			clientVersion: '4.0.1',
			write: (text) => npxOut.push(text),
			entryPath:
				'/home/u/.npm/_npx/9f2/node_modules/@kodycodes/cli/dist/bin.js',
		}),
		0,
	)
	assert.match(npxOut.join(''), /NyneEleven-Labs\/rhino GitHub Releases/)
	assert.doesNotMatch(npxOut.join(''), /@kodycodes\/cli@latest/)

	// Status & help copy reference Rhino GitHub Releases instead of npm.
	const statusOut: Array<string> = []
	await serviceCommands.runAutoUpdateCommand(
		{ write: (t) => statusOut.push(t), clientVersion: '4.0.33' },
		'status',
	)
	assert.match(statusOut.join(''), /Rhino GitHub Releases/)
	assert.doesNotMatch(statusOut.join(''), /checks npm/)
	assert.match(buildUsage(), /checks Rhino GitHub Releases/)

	rmSync(tempRoot, { recursive: true, force: true })
	rmSync(entryDir, { recursive: true, force: true })
})

test('Windows npm invocation quotes executable and argument paths with spaces without shell: true', async () => {
	const spacedNpm = 'C:\\Program Files\\nodejs\\npm.cmd'
	const exists = (candidate: string) =>
		candidate.toLowerCase() === spacedNpm.toLowerCase()
	assert.equal(
		releases.findNpmExecutable({
			platform: 'win32',
			env: { Path: 'C:\\Program Files\\nodejs' },
			execPath: 'C:\\Other\\node.exe',
			exists,
		}),
		spacedNpm,
	)
	const directLaunch = releases.prepareCommandLaunch({
		command: 'C:\\Program Files\\GitHub CLI\\gh.exe',
		args: ['auth', 'token'],
		platform: 'win32',
		env: { PATHEXT: '.EXE;.CMD' },
		exists: (p) => p.toLowerCase() === 'c:\\program files\\github cli\\gh.exe',
	})
	assert.equal(directLaunch.verbatim, false)
	assert.equal(directLaunch.file, 'C:\\Program Files\\GitHub CLI\\gh.exe')
	const spacedPrefix =
		'C:\\Users\\Jane Doe\\AppData\\Local\\kody cli\\.staging 1'
	const spacedTarball = join(spacedPrefix, 'kodycodes-cli-4.0.42.tgz')

	// 1. Auto-update fallback installer (`defaultNpmInstall`)
	const spawned: Array<{
		command: string
		args: Array<string>
		options: Record<string, unknown>
	}> = []
	const installResult = await autoUpdate.defaultNpmInstall({
		prefix: spacedPrefix,
		tarballPath: spacedTarball,
		platform: 'win32',
		env: {
			ComSpec: 'C:\\Windows\\system32\\cmd.exe',
			PATH: 'C:\\Program Files\\nodejs',
		},
		npmPath: spacedNpm,
		exists,
		spawnFn: ((
			command: string,
			args: Array<string>,
			options: Record<string, unknown>,
		) => {
			spawned.push({ command, args, options })
			const child = new EventEmitter() as EventEmitter & {
				stdout: EventEmitter
				stderr: EventEmitter
				kill: () => boolean
			}
			child.stdout = new EventEmitter()
			child.stderr = new EventEmitter()
			child.kill = () => true
			setTimeout(() => child.emit('close', 0), 5)
			return child
		}) as never,
	})
	assert.equal(installResult.ok, true)
	assert.equal(spawned[0]!.command, 'C:\\Windows\\system32\\cmd.exe')
	assert.equal(spawned[0]!.options.windowsVerbatimArguments, true)
	assert.equal('shell' in spawned[0]!.options, false)
	assert.equal(spawned[0]!.args[0], '/d')
	assert.equal(spawned[0]!.args[1], '/s')
	assert.equal(spawned[0]!.args[2], '/c')
	assert.match(spawned[0]!.args[3]!, /C:\\Program\^ Files\\nodejs\\npm\.cmd/)
	assert.match(
		spawned[0]!.args[3]!,
		/\^"C:\\Users\\Jane\^ Doe\\AppData\\Local\\kody\^ cli\\\.staging\^ 1\^"/,
	)

	// 2. `kody update` (`runUpdate`)
	const tarball = cliTarball('4.0.42')
	const digest = sha256Hex(tarball)
	const spacedTempRoot = mkdtempSync(join(tmpdir(), 'kody update spaced '))
	const entryDir = mkdtempSync(join(tmpdir(), 'kody entry spaced '))
	const entryPath = join(entryDir, 'bin.js')
	writeFileSync(entryPath, '')
	const winSpawnSyncCalls: Array<{
		file: string
		args: Array<string>
		options: Record<string, unknown>
	}> = []
	await serviceCommands.runUpdate({
		apiUrl: 'https://api.rhino.test',
		clientVersion: '4.0.1',
		write: () => {},
		platform: 'win32',
		entryPath,
		nodePath: 'C:\\Program Files\\nodejs\\node.exe',
		tmpDir: null,
		fetchFn: (async (url: string | URL) => {
			const href = String(url)
			if (href.includes('/releases?')) {
				return Response.json([
					{
						tag_name: 'cli-v4.0.42',
						draft: false,
						prerelease: false,
						assets: [
							{
								name: 'kodycodes-cli-4.0.42.tgz',
								url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/421',
							},
							{
								name: 'kodycodes-cli-4.0.42.tgz.sha256',
								url: 'https://api.github.com/repos/NyneEleven-Labs/rhino/releases/assets/422',
							},
						],
					},
				])
			}
			if (href.endsWith('/422')) return new Response(`${digest}\n`)
			return new Response(tarball)
		}) as typeof fetch,
		update: {
			env: {
				RHINO_CLI_RELEASE_TOKEN: 'tok-win',
				ComSpec: 'C:\\Windows\\system32\\cmd.exe',
				PATH: 'C:\\Program Files\\nodejs',
			},
			tempRoot: spacedTempRoot,
			npmPath: spacedNpm,
			exists,
			spawnSyncFn: ((
				file: string,
				args: Array<string>,
				options: Record<string, unknown>,
			) => {
				winSpawnSyncCalls.push({ file, args, options })
				return { status: 0, stdout: '4.0.42\n', stderr: '' } as never
			}) as unknown as typeof spawnSync,
		},
	})
	assert.equal(winSpawnSyncCalls[0]!.file, 'C:\\Windows\\system32\\cmd.exe')
	assert.equal(winSpawnSyncCalls[0]!.options.windowsVerbatimArguments, true)
	assert.equal('shell' in winSpawnSyncCalls[0]!.options, false)
	assert.match(
		winSpawnSyncCalls[0]!.args[3]!,
		/C:\\Program\^ Files\\nodejs\\npm\.cmd \^"install\^" \^"-g\^" \^".*kody\^ update\^ spaced\^ .*kodycodes-cli-4\.0\.42\.tgz\^"/,
	)

	// 3. On real Windows, verify executing a `.cmd` in a directory with spaces preserves spaced args.
	if (process.platform === 'win32') {
		const cmdDir = join(spacedTempRoot, 'Program Files Mock')
		mkdirSync(cmdDir, { recursive: true })
		const mockCmd = join(cmdDir, 'npm.cmd')
		writeFileSync(
			mockCmd,
			`@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
		)
		const spacedArg = join(
			spacedTempRoot,
			'my pkg (1)',
			'kodycodes-cli-4.0.42.tgz',
		)
		const launch = releases.prepareNpmLaunch({
			args: ['install', '-g', spacedArg],
			npmPath: mockCmd,
			platform: 'win32',
			env: process.env,
		})!
		const execResult = spawnSync(launch.file, launch.argv, {
			encoding: 'utf8',
			windowsVerbatimArguments: launch.verbatim,
		})
		assert.equal(execResult.status, 0, execResult.stderr)
		assert.deepEqual(JSON.parse(execResult.stdout.trim()), [
			'install',
			'-g',
			spacedArg,
		])
	}

	rmSync(spacedTempRoot, { recursive: true, force: true })
	rmSync(entryDir, { recursive: true, force: true })
})
