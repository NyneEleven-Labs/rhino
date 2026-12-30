import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, expect, test, vi } from 'vitest'
import { ownerIdFromStored } from '@kody-internal/shared/owner-person-ids.ts'
import { mcpClientHubDurableObjectName } from '#worker/user-scoped-durable-object-name.ts'
import { mcpClientHubIdleDisconnectMs } from './idle-disconnect.ts'
import { mcpOAuthRefreshTokenStorageKey } from './oauth-token-recovery.ts'
import {
	openMcpOAuthStorageValue,
	sealMcpOAuthStorageValue,
} from './sealed-oauth-storage.ts'

afterEach(() => {
	vi.useRealTimers()
})

function hubFor(userId: ReturnType<typeof ownerIdFromStored>) {
	return env.MCP_CLIENT_HUB.get(
		env.MCP_CLIENT_HUB.idFromName(mcpClientHubDurableObjectName(userId)),
	)
}

function readAlarm(stub: ReturnType<typeof hubFor>) {
	return runInDurableObject(stub, async (_instance, state) =>
		state.storage.getAlarm(),
	)
}

function fireAlarmNow(stub: ReturnType<typeof hubFor>) {
	return runInDurableObject(stub, async (instance: DurableObject, state) => {
		await state.storage.deleteAlarm()
		if (!instance.alarm) throw new Error('McpClientHub has no alarm()')
		await instance.alarm()
	})
}

async function seedPendingAuthenticatingServer(input: {
	stub: ReturnType<typeof hubFor>
	serverId: string
	tokenKey: string
}) {
	await runInDurableObject(input.stub, async (_instance, state) => {
		state.storage.sql.exec(
			`INSERT INTO cf_agents_mcp_servers
				(id, name, server_url, callback_url, client_id, auth_url, server_options)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			input.serverId,
			'Idle Test Server',
			'https://mcp.example.com/mcp',
			'https://kody.example.com/mcp-oauth/callback',
			'client-1',
			'https://auth.example.com/authorize',
			JSON.stringify({ transport: { type: 'streamable-http' } }),
		)
		const seeded: Record<string, unknown> = {
			[input.tokenKey]: { access_token: 'tok-idle', token_type: 'Bearer' },
			[mcpOAuthRefreshTokenStorageKey(input.serverId)]: {
				refresh_token: 'refresh-idle',
			},
		}
		for (const [key, value] of Object.entries(seeded)) {
			seeded[key] = await sealMcpOAuthStorageValue({
				env,
				ownerId: state.id.name!,
				key,
				value,
			})
		}
		await state.storage.put(seeded)
	})
}

test('empty hub does not arm an idle alarm, while a hub with servers arms and coalesces one', async () => {
	const t0 = Date.now() + 60_000
	vi.useFakeTimers({ toFake: ['Date'] })
	vi.setSystemTime(t0)

	const emptyStub = hubFor(
		ownerIdFromStored(`hub-idle-empty-${crypto.randomUUID()}`),
	)
	const emptySnapshot = await emptyStub.getSnapshot()
	expect(emptySnapshot.servers).toEqual([])
	expect(await readAlarm(emptyStub)).toBeNull()

	const activeStub = hubFor(
		ownerIdFromStored(`hub-idle-active-${crypto.randomUUID()}`),
	)
	const serverId = 'idle-server-1'
	const tokenKey = `/Kody/${serverId}/client-1/token`
	await seedPendingAuthenticatingServer({
		stub: activeStub,
		serverId,
		tokenKey,
	})

	const snapshot = await activeStub.getSnapshot()
	expect(snapshot.servers).toHaveLength(1)
	expect(snapshot.servers[0]).toMatchObject({
		serverId,
		state: 'authenticating',
	})

	const firstAlarmAt = await readAlarm(activeStub)
	expect(firstAlarmAt).toBe(t0 + mcpClientHubIdleDisconnectMs)

	// A follow-up operational RPC within the window coalesces without rewriting
	// the alarm.
	vi.setSystemTime(t0 + 10_000)
	const peeked = await activeStub.peekServers()
	expect(peeked.servers[0]).toMatchObject({
		serverId,
		state: 'authenticating',
	})
	expect(await readAlarm(activeStub)).toBe(firstAlarmAt)
})

test('alarm before idle window reschedules, alarm after idle window disconnects and re-restores cleanly in same isolate', async () => {
	const t0 = Date.now() + 60_000
	vi.useFakeTimers({ toFake: ['Date'] })
	vi.setSystemTime(t0)

	const stub = hubFor(
		ownerIdFromStored(`hub-idle-lifecycle-${crypto.randomUUID()}`),
	)
	const serverId = 'idle-server-2'
	const tokenKey = `/Kody/${serverId}/client-1/token`
	await seedPendingAuthenticatingServer({ stub, serverId, tokenKey })

	await stub.getSnapshot()
	expect(await readAlarm(stub)).toBe(t0 + mcpClientHubIdleDisconnectMs)

	// Record newer operational activity, then fire the original alarm early.
	const tActivity = t0 + 15_000
	vi.setSystemTime(tActivity)
	await stub.peekServers()

	const tEarlyAlarm = t0 + mcpClientHubIdleDisconnectMs
	vi.setSystemTime(tEarlyAlarm)
	await fireAlarmNow(stub)

	// Must reschedule to lastActivityAt + idleTimeoutMs and keep the hub warm.
	const rescheduledAlarmAt = tActivity + mcpClientHubIdleDisconnectMs
	expect(await readAlarm(stub)).toBe(rescheduledAlarmAt)
	// Warm readSnapshot() must not extend or rewrite the pending idle alarm.
	vi.setSystemTime(tEarlyAlarm + 5_000)
	const warmRead = await stub.readSnapshot()
	expect(warmRead.servers[0]).toMatchObject({
		serverId,
		state: 'authenticating',
		authorizationPending: true,
	})
	expect(await readAlarm(stub)).toBe(rescheduledAlarmAt)

	// Advance past the idle window and fire the alarm.
	const tIdle = tActivity + mcpClientHubIdleDisconnectMs
	vi.setSystemTime(tIdle)
	await fireAlarmNow(stub)

	// Idle disconnect clears the alarm without re-arming and turns readSnapshot cold.
	expect(await readAlarm(stub)).toBeNull()
	const coldRead = await stub.readSnapshot()
	expect(coldRead.servers).toHaveLength(1)
	expect(coldRead.servers[0]).toMatchObject({
		serverId,
		state: 'unknown',
		authorizationPending: false,
	})
	// Cold readSnapshot() must never re-arm the alarm.
	expect(await readAlarm(stub)).toBeNull()

	// Persisted SQLite server row and sealed OAuth tokens stay intact.
	await runInDurableObject(stub, async (_instance, state) => {
		expect(
			state.storage.sql
				.exec('SELECT id, client_id, auth_url FROM cf_agents_mcp_servers')
				.toArray(),
		).toEqual([
			{
				id: serverId,
				client_id: 'client-1',
				auth_url: 'https://auth.example.com/authorize',
			},
		])
		expect(
			await openMcpOAuthStorageValue({
				env,
				ownerId: state.id.name!,
				key: tokenKey,
				value: await state.storage.get(tokenKey),
			}),
		).toEqual({ access_token: 'tok-idle', token_type: 'Bearer' })
	})

	// A subsequent operational RPC in the same isolate cleanly re-restores the
	// server and re-arms the idle alarm.
	const tWake = tIdle + 60_000
	vi.setSystemTime(tWake)
	const reRestored = await stub.getSnapshot()
	expect(reRestored.servers).toHaveLength(1)
	expect(reRestored.servers[0]).toMatchObject({
		serverId,
		state: 'authenticating',
	})
	expect(await readAlarm(stub)).toBe(tWake + mcpClientHubIdleDisconnectMs)

	const warmAgain = await stub.readSnapshot()
	expect(warmAgain.servers[0]).toMatchObject({
		serverId,
		state: 'authenticating',
		authorizationPending: true,
	})
})

test('alarm on a cold DO is a no-op that never restores connections or arms an alarm', async () => {
	const stub = hubFor(ownerIdFromStored(`hub-idle-cold-${crypto.randomUUID()}`))
	const serverId = 'cold-server-1'
	const tokenKey = `/Kody/${serverId}/client-1/token`
	await seedPendingAuthenticatingServer({ stub, serverId, tokenKey })

	expect(await readAlarm(stub)).toBeNull()
	await fireAlarmNow(stub)

	// No alarm scheduled and no read snapshot written (hub stayed cold).
	expect(await readAlarm(stub)).toBeNull()
	expect(await stub.readSnapshot()).toEqual({ servers: [] })
	expect(await readAlarm(stub)).toBeNull()
	await stub.saveReadSnapshot()
	expect(await readAlarm(stub)).toBeNull()
})

test('removing the last server and account deletion clear any pending idle alarm', async () => {
	const t0 = Date.now() + 60_000
	vi.useFakeTimers({ toFake: ['Date'] })
	vi.setSystemTime(t0)

	const removeStub = hubFor(
		ownerIdFromStored(`hub-idle-remove-${crypto.randomUUID()}`),
	)
	const removeServerId = 'remove-last-server'
	await seedPendingAuthenticatingServer({
		stub: removeStub,
		serverId: removeServerId,
		tokenKey: `/Kody/${removeServerId}/client-1/token`,
	})
	await removeStub.getSnapshot()
	expect(await readAlarm(removeStub)).toBe(t0 + mcpClientHubIdleDisconnectMs)

	await removeStub.removeServer({ serverId: removeServerId })
	expect(await readAlarm(removeStub)).toBeNull()

	const purgeStub = hubFor(
		ownerIdFromStored(`hub-idle-purge-${crypto.randomUUID()}`),
	)
	const purgeServerId = 'purge-server'
	await seedPendingAuthenticatingServer({
		stub: purgeStub,
		serverId: purgeServerId,
		tokenKey: `/Kody/${purgeServerId}/client-1/token`,
	})
	await purgeStub.getSnapshot()
	expect(await readAlarm(purgeStub)).toBe(t0 + mcpClientHubIdleDisconnectMs)

	await purgeStub.purgeForAccountDeletion()
	expect(await readAlarm(purgeStub)).toBeNull()
})
