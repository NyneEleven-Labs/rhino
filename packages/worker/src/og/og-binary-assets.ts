/**
 * Loads immutable OG fonts and art from the ASSETS binding at render time.
 * These bytes used to ship as base64 string constants in the worker bundle;
 * fetching them on demand keeps cold-start isolates smaller when no OG image
 * is rendered.
 */

import { PromiseLruCache } from '#worker/package-registry/published-package-cache.ts'
import {
	landingOrbitAgents,
	type LandingOrbitAgentIcon,
} from '#universal/landing-agent-orbit.ts'
import { getOgPalette, type OgTheme } from '#worker/og/palette.ts'

const OG_ASSET_URLS = {
	bricolageGrotesqueLatin700:
		'https://assets.local/og/bricolage-grotesque-latin-700.ttf',
	wixMadeforTextLatin400:
		'https://assets.local/og/wix-madefor-text-latin-400.ttf',
	kodyPatternDark: 'https://assets.local/og/kody-pattern-dark.png',
	kodyPatternLight: 'https://assets.local/og/kody-pattern-light.png',
	// Rhino pilot with the jet. Filename stays so the agents share card can
	// draw orbit chips around the figure.
	kodyBase: 'https://assets.local/og/kody-base.png',
	// PNG of the homepage lantern at the orbs' rest pose.
	kodyPrimitivesLantern: 'https://assets.local/og/kody-primitives-lantern.png',
	// Same pilot. The Discord card no longer composites the koala with Clyde.
	kodyDiscord: 'https://assets.local/og/kody-discord.png',
	// Same files as the brand guide downloads. The mark is not retinted.
	kodyMarkSolid: 'https://assets.local/images/brand/kody-mark-white.svg',
	kodyMarkOutlined: 'https://assets.local/images/brand/kody-mark-outlined.svg',
	// Full lockup (jet plus outlined RHINO) for the share-card header.
	kodyLogoSolid: 'https://assets.local/images/brand/kody-logo-white.svg',
	kodyLogoOutlined: 'https://assets.local/images/brand/kody-logo-outlined.svg',
} as const

const AGENT_ICON_IDS = landingOrbitAgents.map((agent) => agent.icon)

function agentIconSvgUrl(icon: LandingOrbitAgentIcon): string {
	return `https://assets.local/images/icons/${icon}.svg`
}

export type OgAssetsFetcher = { fetch: (request: Request) => Promise<Response> }

type AgentIconSvgById = Record<LandingOrbitAgentIcon, string>

type OgBinaryAssetCache = {
	bricolageGrotesqueLatin700: ArrayBuffer
	wixMadeforTextLatin400: ArrayBuffer
	kodyPatternDarkDataUri: string
	kodyPatternLightDataUri: string
	kodyBaseDataUri: string
	kodyPrimitivesLanternDataUri: string
	kodyDiscordDataUri: string
	kodyMarkSolidSvg: string
	kodyMarkOutlinedSvg: string
	kodyLogoSolidSvg: string
	kodyLogoOutlinedSvg: string
	agentIconSvgs: AgentIconSvgById
}

let cache: OgBinaryAssetCache | null = null
const assetLoads = new PromiseLruCache<OgBinaryAssetCache>({
	retainSettled: false,
})

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer
}

function bytesToPngDataUri(bytes: Uint8Array): string {
	let binary = ''
	for (const byte of bytes) {
		binary += String.fromCharCode(byte)
	}
	return `data:image/png;base64,${btoa(binary)}`
}

function bytesToUtf8(bytes: Uint8Array): string {
	return new TextDecoder().decode(bytes)
}

/**
 * Homepage chips paint via `currentColor`. Satori has no such inheritance,
 * so retint those icon fills to the theme text colour. The Rhino mark is not
 * passed through here; its horn stays orange.
 */
function tintSvgFills(svg: string, color: string): string {
	return svg.replace(/fill="[^"]*"/gi, `fill="${color}"`)
}

function svgToDataUri(svg: string): string {
	const bytes = new TextEncoder().encode(svg)
	let binary = ''
	for (const byte of bytes) {
		binary += String.fromCharCode(byte)
	}
	return `data:image/svg+xml;base64,${btoa(binary)}`
}

async function fetchAssetBytes(
	assets: OgAssetsFetcher,
	url: string,
): Promise<Uint8Array> {
	const response = await assets.fetch(new Request(url))
	if (!response.ok) {
		throw new Error(`OG asset fetch failed: ${url} (${response.status})`)
	}
	return new Uint8Array(await response.arrayBuffer())
}

async function loadOgBinaryAssets(
	assets: OgAssetsFetcher,
): Promise<OgBinaryAssetCache> {
	const iconFetches = AGENT_ICON_IDS.map((icon) =>
		fetchAssetBytes(assets, agentIconSvgUrl(icon)).then((bytes) => ({
			icon,
			svg: bytesToUtf8(bytes),
		})),
	)

	const [
		bricolageGrotesqueLatin700,
		wixMadeforTextLatin400,
		kodyPatternDark,
		kodyPatternLight,
		kodyBase,
		kodyPrimitivesLantern,
		kodyDiscord,
		kodyMarkSolid,
		kodyMarkOutlined,
		kodyLogoSolid,
		kodyLogoOutlined,
		...iconResults
	] = await Promise.all([
		fetchAssetBytes(assets, OG_ASSET_URLS.bricolageGrotesqueLatin700),
		fetchAssetBytes(assets, OG_ASSET_URLS.wixMadeforTextLatin400),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyPatternDark),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyPatternLight),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyBase),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyPrimitivesLantern),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyDiscord),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyMarkSolid),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyMarkOutlined),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyLogoSolid),
		fetchAssetBytes(assets, OG_ASSET_URLS.kodyLogoOutlined),
		...iconFetches,
	])

	const agentIconSvgs = {} as AgentIconSvgById
	for (const result of iconResults) {
		agentIconSvgs[result.icon] = result.svg
	}

	return {
		bricolageGrotesqueLatin700: toArrayBuffer(bricolageGrotesqueLatin700),
		wixMadeforTextLatin400: toArrayBuffer(wixMadeforTextLatin400),
		kodyPatternDarkDataUri: bytesToPngDataUri(kodyPatternDark),
		kodyPatternLightDataUri: bytesToPngDataUri(kodyPatternLight),
		kodyBaseDataUri: bytesToPngDataUri(kodyBase),
		kodyPrimitivesLanternDataUri: bytesToPngDataUri(kodyPrimitivesLantern),
		kodyDiscordDataUri: bytesToPngDataUri(kodyDiscord),
		kodyMarkSolidSvg: bytesToUtf8(kodyMarkSolid),
		kodyMarkOutlinedSvg: bytesToUtf8(kodyMarkOutlined),
		kodyLogoSolidSvg: bytesToUtf8(kodyLogoSolid),
		kodyLogoOutlinedSvg: bytesToUtf8(kodyLogoOutlined),
		agentIconSvgs,
	}
}

function requireCache(): OgBinaryAssetCache {
	if (!cache) {
		throw new Error('OG binary assets are not loaded')
	}
	return cache
}

/** Test hook: clears the per-isolate OG binary asset cache. */
export function resetOgBinaryAssetsCache() {
	cache = null
	assetLoads.clear()
}

/** Fetch and cache OG fonts and art. Requires the ASSETS binding. */
export async function ensureOgBinaryAssetsReady(input: {
	assets: OgAssetsFetcher | undefined
}): Promise<void> {
	if (cache) return
	if (!input.assets) {
		throw new Error('OG binary assets require an ASSETS binding')
	}
	const assets = input.assets
	cache ??= await assetLoads.getOrCreate({
		cacheKey: 'og',
		create: () => loadOgBinaryAssets(assets),
	})
}

export function getBricolageGrotesqueLatin700FontData(): ArrayBuffer {
	return requireCache().bricolageGrotesqueLatin700
}

export function getWixMadeforTextLatin400FontData(): ArrayBuffer {
	return requireCache().wixMadeforTextLatin400
}

export function getKodyPatternDataUri(theme: 'light' | 'dark'): string {
	const loaded = requireCache()
	return theme === 'light'
		? loaded.kodyPatternLightDataUri
		: loaded.kodyPatternDarkDataUri
}

export function getKodyBaseDataUri(): string {
	return requireCache().kodyBaseDataUri
}

export function getKodyPrimitivesLanternDataUri(): string {
	return requireCache().kodyPrimitivesLanternDataUri
}

export function getLandingAgentIconDataUri(
	icon: LandingOrbitAgentIcon,
	theme: OgTheme,
): string {
	const svg = requireCache().agentIconSvgs[icon]
	return svgToDataUri(tintSvgFills(svg, getOgPalette(theme).text))
}

export function getKodyDiscordDataUri(): string {
	return requireCache().kodyDiscordDataUri
}

export function getKodyMarkDataUri(theme: OgTheme): string {
	return kodyMarkDataUri(requireCache(), theme)
}

/** Share-card header: jet plus the outlined RHINO wordmark. Not retinted. */
export function getKodyLogoDataUri(theme: OgTheme): string {
	const loaded = requireCache()
	const svg =
		theme === 'light' ? loaded.kodyLogoOutlinedSvg : loaded.kodyLogoSolidSvg
	return svgToDataUri(svg)
}

/**
 * Published mark SVGs already use the Rhino body and horn colors. Leave them
 * alone: retinting would paint the orange horn in the theme text color.
 */
function kodyMarkDataUri(loaded: OgBinaryAssetCache, theme: OgTheme): string {
	const svg =
		theme === 'light' ? loaded.kodyMarkOutlinedSvg : loaded.kodyMarkSolidSvg
	return svgToDataUri(svg)
}
