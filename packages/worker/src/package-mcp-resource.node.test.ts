import { expect, test } from 'vitest'
import {
	grantMatchesConsentTarget,
	isPackageScopedGrantData,
	packageGrantBindingFields,
	readPackageGrantBinding,
	readPackageResourceFromGrantMetadata,
} from './package-mcp-binding.ts'
import {
	buildPackageProtectedResourceMetadata,
	handlePackageProtectedResourceMetadataRequest,
	packageMcpProtectedResourceMetadataUrl,
	packageMcpResourceUri,
	parseCanonicalScopedPackageName,
	parseMcpOAuthResource,
	parsePackageMcpProtectedResourceMetadataPath,
	parsePackageMcpResourcePath,
	parsePackageMcpTrailingSlashPath,
	parseRequestedMcpOAuthResources,
} from './package-mcp-resource.ts'

const origin = 'https://heykody.dev'

test('parseCanonicalScopedPackageName accepts strict lowercase scoped names and rejects invalid syntax', () => {
	expect(parseCanonicalScopedPackageName('@alice/my-package')).toEqual({
		scope: 'alice',
		leaf: 'my-package',
		packageName: '@alice/my-package',
	})
	expect(parseCanonicalScopedPackageName('@org_1.team/v2')).toEqual({
		scope: 'org_1.team',
		leaf: 'v2',
		packageName: '@org_1.team/v2',
	})

	for (const invalid of [
		'',
		'my-package',
		'@alice',
		'@alice/',
		'@/my-package',
		'@Alice/my-package',
		'@alice/My-Package',
		'@alice/my_package',
		'@alice/my..package',
		'@a..b/pkg',
		'@alice/pkg/extra',
		'@alice/pkg/',
		' @alice/pkg',
		'@alice/pkg%2f',
		`@alice/${'a'.repeat(129)}`,
	]) {
		expect(parseCanonicalScopedPackageName(invalid)).toBeNull()
	}
})

test('parsePackageMcpResourcePath, trailing slash, and PRM path parsers stay canonical', () => {
	expect(parsePackageMcpResourcePath('/mcp/@alice/demo-pkg')).toEqual({
		scope: 'alice',
		leaf: 'demo-pkg',
		packageName: '@alice/demo-pkg',
		resourcePath: '/mcp/@alice/demo-pkg',
	})
	expect(parsePackageMcpResourcePath('/mcp/@alice/demo-pkg/')).toBeNull()
	expect(parsePackageMcpResourcePath('/mcp/@alice/demo-pkg/extra')).toBeNull()
	expect(parsePackageMcpResourcePath('/mcp/@Alice/demo-pkg')).toBeNull()
	expect(parsePackageMcpResourcePath('/mcp')).toBeNull()

	expect(parsePackageMcpTrailingSlashPath('/mcp/@alice/demo-pkg/')).toEqual({
		scope: 'alice',
		leaf: 'demo-pkg',
		packageName: '@alice/demo-pkg',
		resourcePath: '/mcp/@alice/demo-pkg',
	})
	expect(parsePackageMcpTrailingSlashPath('/mcp/@alice/demo-pkg//')).toBeNull()
	expect(parsePackageMcpTrailingSlashPath('/mcp/@alice/demo-pkg')).toBeNull()

	expect(
		parsePackageMcpProtectedResourceMetadataPath(
			'/.well-known/oauth-protected-resource/mcp/@alice/demo-pkg',
		),
	).toEqual({
		scope: 'alice',
		leaf: 'demo-pkg',
		packageName: '@alice/demo-pkg',
		resourcePath: '/mcp/@alice/demo-pkg',
	})
	expect(
		parsePackageMcpProtectedResourceMetadataPath(
			'/.well-known/oauth-protected-resource/mcp/@alice/demo-pkg/',
		),
	).toBeNull()
	expect(
		parsePackageMcpProtectedResourceMetadataPath(
			'/.well-known/oauth-protected-resource/mcp',
		),
	).toBeNull()
})

test('package PRM metadata builder and HTTP handler follow RFC 9728', async () => {
	const target = parsePackageMcpResourcePath('/mcp/@alice/demo-pkg')!
	expect(packageMcpResourceUri(origin, target)).toBe(
		'https://heykody.dev/mcp/@alice/demo-pkg',
	)
	expect(
		packageMcpProtectedResourceMetadataUrl(origin, target.resourcePath),
	).toBe(
		'https://heykody.dev/.well-known/oauth-protected-resource/mcp/@alice/demo-pkg',
	)
	expect(buildPackageProtectedResourceMetadata(origin, target)).toEqual({
		resource: 'https://heykody.dev/mcp/@alice/demo-pkg',
		authorization_servers: [origin],
		scopes_supported: ['openid', 'profile', 'email'],
		bearer_methods_supported: ['header'],
	})

	const getResponse = handlePackageProtectedResourceMetadataRequest(
		new Request(
			'https://heykody.dev/.well-known/oauth-protected-resource/mcp/@alice/demo-pkg',
		),
		origin,
		target,
	)
	expect(getResponse.status).toBe(200)
	expect(getResponse.headers.get('Content-Type')).toBe('application/json')
	await expect(getResponse.json()).resolves.toEqual({
		resource: 'https://heykody.dev/mcp/@alice/demo-pkg',
		authorization_servers: [origin],
		scopes_supported: ['openid', 'profile', 'email'],
		bearer_methods_supported: ['header'],
	})

	const headResponse = handlePackageProtectedResourceMetadataRequest(
		new Request(
			'https://heykody.dev/.well-known/oauth-protected-resource/mcp/@alice/demo-pkg',
			{ method: 'HEAD' },
		),
		origin,
		target,
	)
	expect(headResponse.status).toBe(200)
	expect(headResponse.body).toBeNull()

	const optionsResponse = handlePackageProtectedResourceMetadataRequest(
		new Request(
			'https://heykody.dev/.well-known/oauth-protected-resource/mcp/@alice/demo-pkg',
			{ method: 'OPTIONS' },
		),
		origin,
		target,
	)
	expect(optionsResponse.status).toBe(204)

	const postResponse = handlePackageProtectedResourceMetadataRequest(
		new Request(
			'https://heykody.dev/.well-known/oauth-protected-resource/mcp/@alice/demo-pkg',
			{ method: 'POST' },
		),
		origin,
		target,
	)
	expect(postResponse.status).toBe(405)
	expect(postResponse.headers.get('Allow')).toBe('GET, HEAD, OPTIONS')
})

test('parseMcpOAuthResource and parseRequestedMcpOAuthResources canonicalize valid URIs and reject malformed ones', () => {
	expect(parseMcpOAuthResource('https://heykody.dev/mcp', origin)).toEqual({
		kind: 'mcp',
		canonicalResource: 'https://heykody.dev/mcp',
		resourcePath: '/mcp',
		orgSlug: null,
	})
	expect(
		parseMcpOAuthResource(
			'https://heykody.dev/mcp/?org=Team_One&profile=legacy',
			origin,
		),
	).toEqual({
		kind: 'mcp',
		canonicalResource: 'https://heykody.dev/mcp',
		resourcePath: '/mcp',
		orgSlug: 'team_one',
	})
	expect(
		parseMcpOAuthResource(
			'https://heykody.dev/mcp/@alice/pkg-a?org=Acme&profile=old',
			origin,
		),
	).toEqual({
		kind: 'package',
		canonicalResource: 'https://heykody.dev/mcp/@alice/pkg-a',
		orgSlug: 'acme',
		scope: 'alice',
		leaf: 'pkg-a',
		packageName: '@alice/pkg-a',
		resourcePath: '/mcp/@alice/pkg-a',
	})

	for (const bad of [
		'',
		' https://heykody.dev/mcp',
		'/mcp',
		'https://other.example/mcp/@alice/pkg-a',
		'https://heykody.dev/api',
		'https://heykody.dev/',
		'https://heykody.dev/mcp/@alice/pkg-a/',
		'https://heykody.dev/mcp/@Bad/pkg-a',
		'https://heykody.dev/mcp/@alice/pkg-a?foo=bar',
		'https://heykody.dev/mcp/@alice/pkg-a?org=a&org=b',
		'https://heykody.dev/mcp/@alice/pkg-a#frag',
		'https://user:pass@heykody.dev/mcp/@alice/pkg-a',
	]) {
		expect(parseMcpOAuthResource(bad, origin)).toBeNull()
	}

	expect(parseRequestedMcpOAuthResources([], origin)).toEqual({
		ok: true,
		provided: false,
		resource: {
			kind: 'mcp',
			canonicalResource: 'https://heykody.dev/mcp',
			resourcePath: '/mcp',
			orgSlug: null,
		},
	})
	expect(
		parseRequestedMcpOAuthResources(
			[
				'https://heykody.dev/mcp/@alice/pkg-a',
				'https://heykody.dev/mcp/@alice/pkg-a?org=acme',
			],
			origin,
		),
	).toEqual({
		ok: true,
		provided: true,
		resource: expect.objectContaining({
			kind: 'package',
			canonicalResource: 'https://heykody.dev/mcp/@alice/pkg-a',
			orgSlug: 'acme',
		}),
	})
	expect(
		parseRequestedMcpOAuthResources(
			[
				'https://heykody.dev/mcp/@alice/pkg-a',
				'https://heykody.dev/mcp/@alice/pkg-b',
			],
			origin,
		),
	).toEqual({
		ok: false,
		error: 'Conflicting OAuth resource URIs requested.',
	})
	expect(
		parseRequestedMcpOAuthResources(
			[
				'https://heykody.dev/mcp/@alice/pkg-a?org=acme',
				'https://heykody.dev/mcp/@alice/pkg-a?org=beta',
			],
			origin,
		),
	).toEqual({
		ok: false,
		error: 'Conflicting organization hints on OAuth resource URIs.',
	})
})

test('package-mcp-binding validates complete bindings and enforces silent OIDC target isolation', () => {
	const fields = packageGrantBindingFields({
		orgId: 'org-1',
		personId: 'person-1',
		packageId: 'pkg-id-1',
		packageName: '@alice/pkg-a',
		packageResource: 'https://heykody.dev/mcp/@alice/pkg-a',
	})
	expect(isPackageScopedGrantData(fields.props)).toBe(true)
	expect(
		isPackageScopedGrantData({ orgId: 'org-1', personId: 'person-1' }),
	).toBe(false)
	expect(readPackageGrantBinding(fields.metadata)).toEqual(fields.props)
	expect(readPackageResourceFromGrantMetadata(fields.metadata)).toBe(
		'https://heykody.dev/mcp/@alice/pkg-a',
	)

	// Inconsistent or partial bindings must fail closed.
	expect(
		readPackageGrantBinding({
			...fields.props,
			packageResource: 'https://heykody.dev/mcp/@alice/pkg-b',
		}),
	).toBeNull()
	expect(
		readPackageGrantBinding({
			...fields.props,
			packageResource: 'https://heykody.dev/mcp/@alice/pkg-a?org=acme',
		}),
	).toBeNull()
	expect(
		readPackageGrantBinding({
			...fields.props,
			packageId: '',
		}),
	).toBeNull()

	expect(
		grantMatchesConsentTarget({
			metadata: fields.metadata,
			orgId: 'org-1',
			target: {
				kind: 'package',
				packageId: 'pkg-id-1',
				packageName: '@alice/pkg-a',
				canonicalResource: 'https://heykody.dev/mcp/@alice/pkg-a',
			},
		}),
	).toBe(true)
	expect(
		grantMatchesConsentTarget({
			metadata: fields.metadata,
			orgId: 'org-2',
			target: {
				kind: 'package',
				packageId: 'pkg-id-1',
				packageName: '@alice/pkg-a',
				canonicalResource: 'https://heykody.dev/mcp/@alice/pkg-a',
			},
		}),
	).toBe(false)
	expect(
		grantMatchesConsentTarget({
			metadata: fields.metadata,
			orgId: 'org-1',
			target: {
				kind: 'package',
				packageId: 'pkg-id-recreated',
				packageName: '@alice/pkg-a',
				canonicalResource: 'https://heykody.dev/mcp/@alice/pkg-a',
			},
		}),
	).toBe(false)
	expect(
		grantMatchesConsentTarget({
			metadata: fields.metadata,
			orgId: 'org-1',
			target: { kind: 'mcp' },
		}),
	).toBe(false)
	expect(
		grantMatchesConsentTarget({
			metadata: { orgId: 'org-1', personId: 'person-1' },
			orgId: 'org-1',
			target: { kind: 'mcp' },
		}),
	).toBe(true)
})
