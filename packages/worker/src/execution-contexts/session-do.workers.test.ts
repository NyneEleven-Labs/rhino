import {
	applyD1Migrations,
	env,
	runInDurableObject,
	type D1Migration,
} from 'cloudflare:test'
import { beforeAll, expect, test } from 'vitest'
import {
	ecpCommitGraceMs,
	ecpDeadlineCancelGraceMs,
	ecpDefaultGrant,
	ecpHttpSignaturePrefix,
	ecpPingFrame,
	ecpLostAfterDeadlineMs,
	ecpRunReadyWindowMs,
	ecpRunStartAckFeature,
	importEd25519PrivateKey,
	parseEnvelope,
	decodeEnvelopePayload,
	sha256Base64Url,
	signDetached,
	signFrame,
	type EcpFramePayload,
} from '@kody-internal/shared/execution-context-protocol/index.ts'
import testKeys from '@kody-internal/shared/execution-context-protocol/vectors/test-keys.json'
import { consoleError } from '#worker/test-support/console-spies.ts'
import { ownerIdFromStored } from '@kody-internal/shared/owner-person-ids.ts'
import { beginRunRecord, getRunRecord } from '#worker/run-records/service.ts'
import {
	type RunRecordHandle,
	runRecordStaleRunningTtlMsShortLived,
} from '#worker/run-records/types.ts'
import { runLogDurableObjectName } from '#worker/user-scoped-durable-object-name.ts'
import { executionContextsFlagKey } from './flag.ts'
import { insertExecutionContext, setOptIn } from './store.ts'
import {
	ExecutionContextSessionV1,
	type ExecutionContextLease,
	type ExecutionContextSnapshot,
} from './session-do.ts'

// 100 × 50ms (~5s) timed out under full validate / CI workerd load while
// isolation stayed green (#4469, #4477, #4484). Stay under the workers-unit
// 40s test budget so a slow first `run.request` is not a false flake.
const frameWaitMs = 30_000

// Queue drains look up the context row in APP_DB (#4905).
beforeAll(async () => {
	const { TEST_MIGRATIONS } = env as Env & {
		TEST_MIGRATIONS: Array<D1Migration>
	}
	await applyD1Migrations(env.APP_DB, TEST_MIGRATIONS)
})

const contextJwk = testKeys.context as {
	kty: 'OKP'
	crv: 'Ed25519'
	x: string
	d: string
}

function snapshot(ecid: string): ExecutionContextSnapshot {
	return {
		ecid,
		name: 'build-box',
		orgId: 'org_test',
		operatorUserId: 'user_operator',
		publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: contextJwk.x },
		grant: ecpDefaultGrant,
		grantVersion: 1,
	}
}

async function connect(ecid: string, hello: Record<string, unknown> = {}) {
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	const issued = await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})
	if (!issued.ok) throw new Error(issued.code)
	const response = await stub.fetch(
		`https://session.test/connect?ticket=${issued.ticket}`,
		{ headers: { Upgrade: 'websocket' } },
	)
	expect(response.status).toBe(101)
	const ws = response.webSocket!
	ws.accept()
	const inbox: Array<EcpFramePayload> = []
	const waiters: Array<() => void> = []
	ws.addEventListener('message', (event) => {
		const envelope = parseEnvelope(JSON.parse(String(event.data)))
		if (envelope)
			inbox.push(decodeEnvelopePayload(envelope.p) as EcpFramePayload)
		for (const wake of waiters.splice(0)) wake()
	})
	const next = async (type: string) => {
		const deadline = Date.now() + frameWaitMs
		for (;;) {
			const found = inbox.findIndex((frame) => frame.t === type)
			if (found >= 0) return inbox.splice(found, 1)[0]!
			if (Date.now() >= deadline) {
				throw new Error(`no ${type} frame`)
			}
			await new Promise<void>((resolve) => {
				waiters.push(resolve)
				setTimeout(resolve, 50)
			})
		}
	}
	const welcome = await next('welcome')
	const key = await importEd25519PrivateKey(contextJwk)
	let seq = 0
	const send = async (
		t: string,
		body: Record<string, unknown>,
		override?: Partial<EcpFramePayload>,
	) => {
		seq += 1
		ws.send(
			await signFrame({
				privateKey: key,
				kid: 'ctx',
				payload: {
					v: 1,
					t,
					ec: ecid,
					sid: welcome.sid,
					seq,
					ts: Date.now(),
					body,
					...override,
				},
			}),
		)
	}
	await send('hello', {
		protocol: { min: 1, max: 1 },
		status: { acceptingRuns: true, running: 0, maxConcurrent: 2 },
		...hello,
	})
	// Sending a WebSocket frame does not wait for its async signature check.
	// Dispatch only after the session has processed hello and accepts runs.
	await expect
		.poll(() => stub.getStatus(), { timeout: frameWaitMs })
		.toMatchObject({
			online: true,
			acceptingRuns: true,
		})
	return { stub, ws, next, send, key, welcome }
}

function lease(ecid: string, runId: string): ExecutionContextLease {
	return {
		runId,
		ecid,
		requester: { userId: 'user_requester', handle: 'requester' },
		orgId: 'org_test',
		callerScopes: null,
		runtime: { mode: 'all' },
		deadline: Date.now() + 60_000,
		sharedRun: true,
	}
}

/**
 * Seed the APP_DB rows a queue drain checks before it redispatches: the
 * context row, live org memberships for the requester and operator, the
 * requester's opt-in under all-members access, and the feature flag.
 */
async function seedRunnableContext(ecid: string) {
	const { orgId, operatorUserId, name, publicKeyJwk, grant, grantVersion } =
		snapshot(ecid)
	const requester = lease(ecid, 'seed').requester.userId
	const now = new Date().toISOString()
	await insertExecutionContext(
		env.APP_DB,
		{
			id: ecid,
			org_id: orgId,
			operator_user_id: operatorUserId,
			name,
			public_key_jwk: JSON.stringify(publicKeyJwk),
			thumbprint: `thumb-${ecid}`,
			created_at: now,
			client_name: null,
			client_version: null,
			capabilities_json: null,
			grant_json: JSON.stringify(grant),
			grant_version: grantVersion,
		},
		{ perOperator: 10, perOrg: 10 },
	)
	await env.APP_DB.batch([
		env.APP_DB.prepare(
			`UPDATE execution_contexts SET all_members = 1 WHERE id = ?`,
		).bind(ecid),
		env.APP_DB.prepare(
			`INSERT OR IGNORE INTO org_memberships (org_id, user_id, role, created_at)
			 VALUES (?, ?, 'member', ?), (?, ?, 'member', ?)`,
		).bind(orgId, requester, now, orgId, operatorUserId, now),
		env.APP_DB.prepare(
			`INSERT OR IGNORE INTO users (username, email, password_hash, stable_user_id)
			 VALUES (?, ?, 'test-password-hash', ?)`,
		).bind(requester, `${requester}@example.com`, requester),
		env.APP_DB.prepare(
			`INSERT OR IGNORE INTO feature_flag_user_overrides (flag_key, user_id, enabled)
			 SELECT ?, id, 1 FROM users WHERE stable_user_id = ?`,
		).bind(executionContextsFlagKey, requester),
	])
	await setOptIn(env.APP_DB, {
		contextId: ecid,
		userId: requester,
		orgId,
		now,
	})
}

function runRequest(runId: string) {
	return {
		runId,
		deadline: Date.now() + 60_000,
		// Match the frame wait so a slow runner accept under load is not
		// dispatched as expired before the test reads its frames (#4610).
		acceptBy: Date.now() + frameWaitMs,
		requestedBy: {
			userId: 'user_requester',
			handle: 'requester',
			orgId: 'org_test',
			orgSlug: 'test',
		},
		source: {
			kind: 'code' as const,
			code: 'export default () => 1',
			sha256: 'x',
		},
		params: {},
		credentialPicks: {},
		limits: { timeoutMs: 60_000, maxResultBytes: 102_400, memoryMb: 512 },
		grantVersion: 1,
		apiUrl: 'https://api.test',
	}
}

test('tickets are single use, a dispatch with no socket is offline, and nothing starts before commit', async () => {
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName('ec_offline'),
	)
	const nonce = crypto.randomUUID()
	const issued = await stub.issueConnectTicket({
		snapshot: snapshot('ec_offline'),
		nonce,
	})
	expect(issued.ok).toBe(true)
	expect(
		await stub.issueConnectTicket({ snapshot: snapshot('ec_offline'), nonce }),
	).toEqual({
		ok: false,
		code: 'replay',
	})
	const dispatched = await stub.dispatch({
		request: runRequest('run_offline'),
		lease: lease('ec_offline', 'run_offline'),
		runRecord: null,
		position: 1,
	})
	expect(dispatched.outcome).toBe('offline')
	if (!issued.ok) throw new Error('ticket')
	const first = await stub.fetch(
		`https://session.test/connect?ticket=${issued.ticket}`,
		{
			headers: { Upgrade: 'websocket' },
		},
	)
	expect(first.status).toBe(101)
	first.webSocket!.accept()
	const second = await stub.fetch(
		`https://session.test/connect?ticket=${issued.ticket}`,
		{
			headers: { Upgrade: 'websocket' },
		},
	)
	expect(second.status).toBe(401)
	first.webSocket!.close()
})

test('packages served to a committed run are kept on its lease, and refused for a run that is not committed', async () => {
	const ecid = 'ec_run_packages'
	const { stub, next, send, key } = await connect(ecid)
	expect(
		await stub.recordRunPackages({
			runId: 'run_pkgs',
			entryPackageIds: ['pkg_a'],
			packageIds: ['pkg_a'],
		}),
	).toEqual({ ok: false })
	const dispatching = stub.dispatch({
		request: runRequest('run_pkgs'),
		lease: lease(ecid, 'run_pkgs'),
		runRecord: null,
		position: 1,
	})
	const request = await next('run.request')
	await send('run.accept', { runId: 'run_pkgs' }, { re: request.seq })
	expect(await dispatching).toEqual({ outcome: 'committed' })
	await next('run.commit')

	expect(
		await stub.recordRunPackages({
			runId: 'run_pkgs',
			entryPackageIds: ['pkg_a'],
			packageIds: ['pkg_a', 'pkg_dep'],
		}),
	).toEqual({ ok: true })
	expect(
		await stub.recordRunPackages({
			runId: 'run_other',
			entryPackageIds: ['pkg_x'],
			packageIds: ['pkg_x'],
		}),
	).toEqual({ ok: false })
	expect(
		await stub.recordRunPackages({
			runId: 'run_pkgs',
			entryPackageIds: ['pkg_b'],
			packageIds: ['pkg_b'],
		}),
	).toEqual({ ok: true })

	const ts = Date.now()
	const n = crypto.randomUUID().replaceAll('-', '')
	const bodySha256 = await sha256Base64Url('{}')
	const s = await signDetached({
		prefix: ecpHttpSignaturePrefix,
		message: ['POST', '/v1/capability-proxy', String(ts), n, bodySha256].join(
			'\n',
		),
		privateKey: key,
	})
	const authorized = await stub.authorizeRunCall({
		runId: 'run_pkgs',
		signature: { ec: ecid, ts, n, s },
		method: 'POST',
		pathAndQuery: '/v1/capability-proxy',
		bodySha256,
	})
	expect(authorized.ok && authorized.lease.packages).toEqual({
		entries: ['pkg_a', 'pkg_b'],
		all: ['pkg_a', 'pkg_b', 'pkg_dep'],
	})
})

test('two-phase dispatch: accept, commit, result, then per-hop authorization ends with the lease', async () => {
	const ecid = 'ec_two_phase'
	const { stub, next, send, key } = await connect(ecid)
	const dispatching = stub.dispatch({
		request: runRequest('run_a'),
		lease: lease(ecid, 'run_a'),
		runRecord: null,
		position: 1,
	})
	const request = await next('run.request')
	expect(request.body.runId).toBe('run_a')
	await send('run.accept', { runId: 'run_a' }, { re: request.seq })
	expect(await dispatching).toEqual({ outcome: 'committed' })
	expect((await next('run.commit')).body.runId).toBe('run_a')

	const body = '{"path":"kody.search"}'
	const ts = Date.now()
	const n = crypto.randomUUID().replaceAll('-', '')
	const bodySha256 = await sha256Base64Url(body)
	const message = [
		'POST',
		'/v1/capability-proxy',
		String(ts),
		n,
		bodySha256,
	].join('\n')
	const s = await signDetached({
		prefix: ecpHttpSignaturePrefix,
		message,
		privateKey: key,
	})
	const call = {
		runId: 'run_a',
		signature: { ec: ecid, ts, n, s },
		method: 'POST',
		pathAndQuery: '/v1/capability-proxy',
		bodySha256,
	}
	const authorized = await stub.authorizeRunCall(call)
	expect(authorized.ok && authorized.lease.requester.userId).toBe(
		'user_requester',
	)
	expect(await stub.authorizeRunCall(call)).toEqual({
		ok: false,
		code: 'replay',
	})

	await send('run.result', {
		runId: 'run_a',
		isError: false,
		content: [{ type: 'text', text: '1' }],
		structuredContent: { result: 1 },
	})
	await next('run.result.ack')
	expect(
		await stub.awaitResult({ runId: 'run_a', waitMs: 1000 }),
	).toMatchObject({
		state: 'succeeded',
		result: { structuredContent: { result: 1 } },
	})
	const n2 = crypto.randomUUID().replaceAll('-', '')
	const s2 = await signDetached({
		prefix: ecpHttpSignaturePrefix,
		message: ['POST', '/v1/capability-proxy', String(ts), n2, bodySha256].join(
			'\n',
		),
		privateKey: key,
	})
	expect(
		await stub.authorizeRunCall({
			...call,
			signature: { ec: ecid, ts, n: n2, s: s2 },
		}),
	).toEqual({ ok: false, code: 'lease_ended' })
	const history = await stub.listHistory({})
	expect(history.rows[0]).toMatchObject({
		runId: 'run_a',
		outcome: 'succeeded',
	})
	expect(JSON.stringify(history)).not.toContain('export default')
}, 60_000)

test('API-token and MCP runs carry the API origin the daemon connected through, not the app origin', async () => {
	const ecid = 'ec_api_origin'
	const { stub, next, send } = await connect(ecid)
	// Both API-token and MCP callers route with callerContext.baseUrl, which
	// is the app origin; the daemon only trusts its own API origin.
	for (const runId of ['run_api_token', 'run_mcp']) {
		const dispatching = stub.dispatch({
			request: { ...runRequest(runId), apiUrl: 'https://kody.codes' },
			lease: lease(ecid, runId),
			runRecord: null,
			position: 1,
		})
		const request = await next('run.request')
		expect(request.body).toMatchObject({
			runId,
			apiUrl: 'https://session.test',
		})
		await send('run.accept', { runId }, { re: request.seq })
		expect(await dispatching).toEqual({ outcome: 'committed' })
		expect((await next('run.commit')).body.runId).toBe(runId)
		await send('run.result', {
			runId,
			isError: false,
			content: [{ type: 'text', text: '1' }],
			structuredContent: { result: 1 },
		})
		await next('run.result.ack')
		expect(await stub.awaitResult({ runId, waitMs: 1000 })).toMatchObject({
			state: 'succeeded',
		})
	}
})

test('a reject falls through, and cancel and revocation end leases', async () => {
	const ecid = 'ec_cancel'
	const { stub, next, send, ws } = await connect(ecid)
	const rejected = stub.dispatch({
		request: runRequest('run_r'),
		lease: lease(ecid, 'run_r'),
		runRecord: null,
		position: 1,
	})
	const request = await next('run.request')
	await send(
		'run.reject',
		{ runId: 'run_r', code: 'busy' },
		{ re: request.seq },
	)
	expect(await rejected).toEqual({ outcome: 'busy' })

	const committed = stub.dispatch({
		request: runRequest('run_c'),
		lease: lease(ecid, 'run_c'),
		runRecord: null,
		position: 1,
	})
	const second = await next('run.request')
	await send('run.accept', { runId: 'run_c' }, { re: second.seq })
	expect((await committed).outcome).toBe('committed')
	expect(
		await stub.cancel({ runId: 'run_c', reason: 'caller_cancelled' }),
	).toEqual({ cancelled: true })
	expect((await next('run.cancel')).body).toMatchObject({
		runId: 'run_c',
		reason: 'caller_cancelled',
	})
	await send('run.result', {
		runId: 'run_c',
		isError: false,
		structuredContent: { result: 2 },
	})
	expect(await stub.awaitResult({ runId: 'run_c', waitMs: 200 })).toEqual({
		state: 'cancelled',
		reason: 'caller_cancelled',
	})

	const third = stub.dispatch({
		request: runRequest('run_v'),
		lease: lease(ecid, 'run_v'),
		runRecord: null,
		position: 1,
	})
	const r3 = await next('run.request')
	await send('run.accept', { runId: 'run_v' }, { re: r3.seq })
	expect((await third).outcome).toBe('committed')
	expect(
		await stub.endLeases({
			userIds: ['user_requester'],
			reason: 'access_lost',
		}),
	).toEqual({ ended: 1 })
	await stub.revoke({ reason: 'operator' })
	expect((await stub.getStatus()).revoked).toBe(true)
	expect(
		(
			await stub.issueConnectTicket({
				snapshot: snapshot(ecid),
				nonce: 'n-after',
			})
		).ok,
	).toBe(false)
	ws.close()
}, 60_000)

test('an unanswered run offer reads the context offline until its next heartbeat', async () => {
	const ecid = 'ec_unanswered'
	const { stub, next, send, ws } = await connect(ecid)
	const dispatch = (runId: string, acceptWithinMs: number) =>
		stub.dispatch({
			request: { ...runRequest(runId), acceptBy: Date.now() + acceptWithinMs },
			lease: lease(ecid, runId),
			runRecord: null,
			position: 1,
		})
	expect(await dispatch('run_asleep', 100)).toEqual({
		outcome: 'timeout',
		code: 'timeout',
	})
	await next('run.request')
	expect(await dispatch('run_next', frameWaitMs)).toEqual({
		outcome: 'offline',
	})
	expect((await stub.getStatus()).online).toBe(false)
	await new Promise((resolve) => setTimeout(resolve, 5))
	ws.send(ecpPingFrame)
	await expect
		.poll(async () => (await stub.getStatus()).online, {
			timeout: frameWaitMs,
		})
		.toBe(true)
	const awake = dispatch('run_awake', frameWaitMs)
	const offered = await next('run.request')
	expect(offered.body).toMatchObject({ runId: 'run_awake' })
	await send(
		'run.reject',
		{ runId: 'run_awake', code: 'busy' },
		{ re: offered.seq },
	)
	expect(await awake).toEqual({ outcome: 'busy' })
	ws.close()
}, 60_000)

test('a run queued behind an unanswered offer is rechecked soon and redispatched once heartbeats resume', async () => {
	const ecid = 'ec_unanswered_queue'
	await seedRunnableContext(ecid)
	const { stub, next, send, ws } = await connect(ecid, {
		capabilities: { features: [ecpRunStartAckFeature] },
	})
	expect(
		await stub.dispatch({
			request: { ...runRequest('run_asleep'), acceptBy: Date.now() + 100 },
			lease: lease(ecid, 'run_asleep'),
			runRecord: null,
			position: 1,
		}),
	).toEqual({ outcome: 'timeout', code: 'timeout' })
	await next('run.request')
	const before = Date.now()
	await stub.enqueue({
		request: runRequest('run_waiting'),
		lease: lease(ecid, 'run_waiting'),
		runRecord: null,
		requires: [],
		position: 1,
		expiresAt: before + 10 * 60_000,
	})
	await runInDurableObject(stub, async (_instance, state) => {
		const alarm = await state.storage.getAlarm()
		expect(alarm ?? Infinity).toBeGreaterThanOrEqual(before)
		expect(alarm ?? Infinity).toBeLessThan(before + 60_000)
	})
	await new Promise((resolve) => setTimeout(resolve, 5))
	ws.send(ecpPingFrame)
	await expect
		.poll(async () => (await stub.getStatus()).online, {
			timeout: frameWaitMs,
		})
		.toBe(true)
	// The alarm drains only for a live socket.
	const drained = runInDurableObject(stub, async (instance) => {
		await instance.alarm()
	})
	const offered = await next('run.request')
	expect(offered.body).toMatchObject({ runId: 'run_waiting' })
	await send('run.accept', { runId: 'run_waiting' }, { re: offered.seq })
	await drained
	// A queued run has no waiting caller to send it elsewhere, so there is
	// no startAck: the daemon starts on run.commit and a drop records the loss.
	expect((await next('run.commit')).body).toEqual({ runId: 'run_waiting' })
	expect(await stub.listQueued()).toEqual([])
	ws.close()
	await runInDurableObject(stub, async (instance, state) => {
		state.storage.sql.exec(
			`UPDATE runs SET deadline = ? WHERE run_id = 'run_waiting'`,
			Date.now() - ecpLostAfterDeadlineMs - 1,
		)
		await instance.alarm()
	})
	expect(await stub.awaitResult({ runId: 'run_waiting', waitMs: 0 })).toEqual({
		state: 'lost',
		mayHaveStarted: true,
	})
}, 60_000)

test('runs awaiting the daemon hold a slot, so a third concurrent dispatch at maxConcurrent 2 is busy', async () => {
	const ecid = 'ec_slots'
	const { stub, next, send } = await connect(ecid)
	const dispatch = (runId: string) =>
		stub.dispatch({
			request: runRequest(runId),
			lease: lease(ecid, runId),
			runRecord: null,
			position: 1,
		})
	const first = dispatch('run_1')
	const second = dispatch('run_2')
	const firstRequest = await next('run.request')
	const secondRequest = await next('run.request')
	expect(await dispatch('run_3')).toEqual({ outcome: 'busy' })
	await send(
		'run.reject',
		{ runId: 'run_1', code: 'busy' },
		{ re: firstRequest.seq },
	)
	await send(
		'run.reject',
		{ runId: 'run_2', code: 'busy' },
		{ re: secondRequest.seq },
	)
	expect(await first).toEqual({ outcome: 'busy' })
	expect(await second).toEqual({ outcome: 'busy' })
})

test('a replayed or out-of-order frame closes the socket, and an unsigned ping with a payload is refused', async () => {
	const { ws, next, send } = await connect('ec_replay')
	const closed = new Promise<number>((resolve) =>
		ws.addEventListener('close', (event) => resolve(event.code)),
	)
	ws.send('{"t":"ping","body":{"x":1}}')
	expect((await next('error')).body.code).toBe('bad_signature')
	await expect(closed).resolves.toBe(1008)
	void send
})

test('history purges a requester and keeps nothing but metadata', async () => {
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName('ec_purge'),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot('ec_purge'),
		nonce: 'p1',
	})
	await stub.dispatch({
		request: runRequest('run_p'),
		lease: lease('ec_purge', 'run_p'),
		runRecord: null,
		position: 2,
	})
	expect((await stub.listHistory({})).rows).toHaveLength(1)
	await stub.noteRanOn({ runId: 'run_p', ranOn: 'cloud' })
	expect((await stub.listHistory({})).rows[0]?.fallback).toEqual({
		position: 2,
		ranOn: 'cloud',
	})
	await stub.purgeRequester({ userId: 'user_requester' })
	expect((await stub.listHistory({})).rows).toHaveLength(0)
	await runInDurableObject(stub, async (instance) => {
		expect(instance).toBeInstanceOf(ExecutionContextSessionV1)
	})
})

test('a queued run waits for reconnect and expires on the alarm', async () => {
	const ecid = 'ec_queue'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})
	const expiresAt = Date.now() + 60_000
	expect(
		await stub.enqueue({
			request: runRequest('run_queued'),
			lease: lease(ecid, 'run_queued'),
			runRecord: null,
			requires: [],
			position: 1,
			expiresAt,
		}),
	).toEqual({ queued: true })
	expect(await stub.listQueued()).toEqual([
		expect.objectContaining({ runId: 'run_queued', expiresAt }),
	])
	await runInDurableObject(stub, async (instance, state) => {
		state.storage.sql.exec(`UPDATE queued SET expires_at = ?`, Date.now() - 1)
		await instance.alarm()
	})
	expect(await stub.listQueued()).toEqual([])
})

test('a malformed ECP_FRAME_SIGNING_KEYS closes the socket loudly, then heals once the keys parse', async () => {
	consoleError.mockImplementation(() => {})
	const ecid = 'ec_bad_keys'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	const goodKeys = env.ECP_FRAME_SIGNING_KEYS
	if (!goodKeys) throw new Error('test signing keys missing')
	// What the dotenv-staged deploy secret looked like: escaped quotes.
	const setKeys = (raw: string) =>
		runInDurableObject(stub, (instance) => {
			;(instance as unknown as { env: Env }).env = {
				...env,
				ECP_FRAME_SIGNING_KEYS: raw,
			}
		})
	await setKeys(JSON.stringify(goodKeys).slice(1, -1))
	const issued = await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})
	if (!issued.ok) throw new Error(issued.code)
	const response = await stub.fetch(
		`https://session.test/connect?ticket=${issued.ticket}`,
		{ headers: { Upgrade: 'websocket' } },
	)
	expect(response.status).toBe(101)
	const ws = response.webSocket!
	const frames: Array<string> = []
	ws.addEventListener('message', (event) => frames.push(String(event.data)))
	const closed = new Promise<{ code: number; reason: string }>((resolve) =>
		ws.addEventListener('close', (event) =>
			resolve({ code: event.code, reason: event.reason }),
		),
	)
	ws.accept()
	await expect(closed).resolves.toEqual({
		code: 1011,
		reason: 'server keys invalid',
	})
	expect(frames).toEqual([])
	expect(consoleError).toHaveBeenCalledWith(
		'execution_context_frame_send_failed',
		expect.objectContaining({
			ecid,
			frameType: 'welcome',
			reason: 'server keys invalid',
			error: 'ECP_FRAME_SIGNING_KEYS is not valid JSON.',
		}),
	)
	expect(JSON.stringify(consoleError.mock.calls)).not.toContain('"d"')

	await setKeys(goodKeys)
	const { welcome } = await connect(ecid)
	expect(welcome.t).toBe('welcome')
})

test('revoking a context fails its queued runs at once', async () => {
	const ecid = 'ec_queue_revoked'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})
	await stub.enqueue({
		request: runRequest('run_queued_revoked'),
		lease: lease(ecid, 'run_queued_revoked'),
		runRecord: null,
		requires: [],
		position: 1,
		expiresAt: Date.now() + 60_000,
	})
	expect(await stub.listQueued()).toHaveLength(1)
	await stub.revoke({ reason: 'test' })
	expect(await stub.listQueued()).toEqual([])
})

test('history keeps a failure reason and error summary for failed, cancelled and lost runs', async () => {
	const ecid = 'ec_failures'
	const { stub, next, send, ws } = await connect(ecid)
	const commit = async (runId: string) => {
		const dispatching = stub.dispatch({
			request: runRequest(runId),
			lease: lease(ecid, runId),
			runRecord: null,
			position: 1,
		})
		const request = await next('run.request')
		await send('run.accept', { runId }, { re: request.seq })
		expect((await dispatching).outcome).toBe('committed')
		await next('run.commit')
	}

	await commit('run_failed')
	await send('run.result', {
		runId: 'run_failed',
		isError: true,
		content: [{ type: 'text', text: 'Error: missing credential' }],
		structuredContent: {
			error: `Credential "example" is not available here. ${'x'.repeat(600)}`,
			errorCode: 'credential_unavailable',
		},
	})
	await next('run.result.ack')
	await commit('run_cancelled')
	await stub.cancel({ runId: 'run_cancelled', reason: 'caller_cancelled' })
	await commit('run_lost')
	// With the daemon still connected a late alarm cancels; gone, it is lost.
	ws.close()
	await expect.poll(() => stub.getStatus()).toMatchObject({ online: false })
	await runInDurableObject(stub, async (instance, state) => {
		state.storage.sql.exec(
			`UPDATE runs SET deadline = ? WHERE run_id = 'run_lost'`,
			Date.now() - 60_000,
		)
		await instance.alarm()
	})

	const rows = new Map(
		(await stub.listHistory({})).rows.map((row) => [row.runId, row]),
	)
	const failed = rows.get('run_failed')
	expect(failed).toMatchObject({
		outcome: 'failed',
		failureReason: 'credential_unavailable',
	})
	expect(failed?.errorSummary).toMatch(/^Credential "example" is not available/)
	expect(failed?.errorSummary?.length).toBeLessThanOrEqual(500)
	expect(rows.get('run_cancelled')).toMatchObject({
		outcome: 'cancelled',
		cancelReason: 'caller_cancelled',
		failureReason: 'caller_cancelled',
		errorSummary: 'The run was cancelled (caller_cancelled).',
	})
	expect(rows.get('run_lost')).toMatchObject({
		outcome: 'lost',
		failureReason: 'execution_context_lost',
		errorSummary: expect.stringContaining('execution_context_lost'),
	})

	expect(
		await stub.getStartedRun({
			runId: 'run_failed',
			requesterUserId: 'user_requester',
			orgId: 'org_test',
		}),
	).toMatchObject({
		ecid,
		name: 'build-box',
		row: { runId: 'run_failed', failureReason: 'credential_unavailable' },
	})
	expect(
		await stub.getStartedRun({
			runId: 'run_failed',
			requesterUserId: 'user_someone_else',
			orgId: 'org_test',
		}),
	).toBeNull()
}, 60_000)

test('a run that never started here is not returned as a started run', async () => {
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName('ec_never_started'),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot('ec_never_started'),
		nonce: crypto.randomUUID(),
	})
	await stub.dispatch({
		request: runRequest('run_skipped'),
		lease: lease('ec_never_started', 'run_skipped'),
		runRecord: null,
		position: 1,
	})
	expect(
		await stub.getStartedRun({
			runId: 'run_skipped',
			requesterUserId: 'user_requester',
			orgId: 'org_test',
		}),
	).toBeNull()
})

test('a deadline stop is a cancel with cancelReason deadline and completes the main run record', async () => {
	const ecid = 'ec_deadline'
	const { stub, next, send } = await connect(ecid)
	const userId = 'user_requester'
	const pending: Array<Promise<unknown>> = []
	const handleFor = () =>
		beginRunRecord({
			env,
			userId: ownerIdFromStored(userId),
			context: {
				surface: 'execute',
				name: null,
				idempotencyKey: `key-${crypto.randomUUID()}`,
				startedBy: {
					userId,
					username: 'requester',
					client: 'cli',
					label: 'example-token',
				},
			},
			waitUntil: (promise) => {
				pending.push(promise)
			},
		})
	const commit = async (runId: string, handle: RunRecordHandle | null) => {
		const dispatching = stub.dispatch({
			request: runRequest(runId),
			lease: lease(ecid, runId),
			runRecord: handle,
			position: 1,
		})
		const request = await next('run.request')
		await send('run.accept', { runId }, { re: request.seq })
		expect((await dispatching).outcome).toBe('committed')
		await next('run.commit')
	}

	const local = handleFor()
	await commit('run_local_deadline', local)
	await send('run.result', {
		runId: 'run_local_deadline',
		isError: true,
		content: [
			{ type: 'text', text: 'Local execute was cancelled before it finished.' },
		],
		structuredContent: {
			error: 'Local execute was cancelled before it finished.',
		},
		cancelReason: 'deadline',
	})
	await next('run.result.ack')

	const server = handleFor()
	await commit('run_server_deadline', server)
	await runInDurableObject(stub, async (instance, state) => {
		state.storage.sql.exec(
			`UPDATE runs SET deadline = ? WHERE run_id = 'run_server_deadline'`,
			Date.now() - 10_000,
		)
		await instance.alarm()
	})
	expect((await next('run.cancel')).body).toMatchObject({
		runId: 'run_server_deadline',
		reason: 'deadline',
	})
	await drainWaitUntil(pending)

	const rows = new Map(
		(await stub.listHistory({})).rows.map((row) => [row.runId, row]),
	)
	for (const runId of ['run_local_deadline', 'run_server_deadline']) {
		expect(rows.get(runId)).toMatchObject({
			outcome: 'cancelled',
			cancelReason: 'deadline',
			failureReason: 'deadline',
			errorSummary: 'The run was cancelled (deadline).',
		})
	}
	expect(
		await stub.awaitResult({ runId: 'run_local_deadline', waitMs: 0 }),
	).toEqual({ state: 'cancelled', reason: 'deadline' })

	for (const handle of [local, server]) {
		if (!handle) throw new Error('run record handle')
		const record = await getRunRecord({
			env,
			userId: ownerIdFromStored(userId),
			runId: handle.id,
		})
		expect(record?.run).toMatchObject({
			id: handle.id,
			status: 'error',
			idempotencyKey: handle.context.idempotencyKey,
			startedBy: { userId, username: 'requester', client: 'cli' },
			errorMessage: 'The run was cancelled (deadline).',
		})
		expect(record?.run.finishedAt).toEqual(expect.any(String))
	}
})

async function drainWaitUntil(pending: Array<Promise<unknown>>) {
	while (pending.length > 0) await pending.shift()
}

test('a committed run holds its run record running until the context deadline', async () => {
	const ecid = 'ec_hold'
	const { stub, next, send } = await connect(ecid)
	const userId = 'user_requester'
	const owner = ownerIdFromStored(userId)
	const handle: RunRecordHandle = {
		id: crypto.randomUUID(),
		userId: owner,
		// Already past the 3-minute execute TTL, like a long run on a context.
		startedAt: new Date(
			Date.now() - runRecordStaleRunningTtlMsShortLived - 1_000,
		).toISOString(),
		persistence: 'eager',
		context: { surface: 'execute', name: null },
	}
	const runId = 'run_hold'
	const request = { ...runRequest(runId), deadline: Date.now() + 15 * 60_000 }
	const dispatching = stub.dispatch({
		request,
		lease: { ...lease(ecid, runId), deadline: request.deadline },
		runRecord: handle,
		position: 1,
	})
	const offered = await next('run.request')
	await send('run.accept', { runId }, { re: offered.seq })
	expect((await dispatching).outcome).toBe('committed')
	await next('run.commit')

	expect(
		(await getRunRecord({ env, userId: owner, runId: handle.id }))?.run,
	).toMatchObject({ id: handle.id, status: 'running', finishedAt: null })
	const runLog = env.RUN_LOG.get(
		env.RUN_LOG.idFromName(runLogDurableObjectName(owner)),
	)
	const staleAfter = await runInDurableObject(
		runLog,
		async (_instance, state) =>
			state.storage.sql
				.exec<{
					stale_after: string | null
				}>(`SELECT stale_after FROM runs WHERE id = ?`, handle.id)
				.one().stale_after,
	)
	expect(staleAfter).toBe(
		new Date(
			request.deadline +
				ecpDeadlineCancelGraceMs +
				runRecordStaleRunningTtlMsShortLived,
		).toISOString(),
	)
})

test('a live session reports when it last heard from the daemon', async () => {
	const before = Date.now()
	const { stub, ws } = await connect('ec_last_seen')
	const status = await stub.getStatus()
	expect(status.online).toBe(true)
	expect(Date.parse(status.lastSeenAt ?? '')).toBeGreaterThanOrEqual(
		before - 1_000,
	)
	ws.close()
	await expect
		.poll(() => stub.getStatus())
		.toMatchObject({ online: false, lastSeenAt: null })
})

test('a reconnecting daemon ends the committed runs it no longer holds at once', async () => {
	const ecid = 'ec_reconnect'
	const first = await connect(ecid, {
		status: { acceptingRuns: true, running: 0, maxConcurrent: 4 },
	})
	const commit = async (runId: string) => {
		const dispatching = first.stub.dispatch({
			request: runRequest(runId),
			lease: lease(ecid, runId),
			runRecord: null,
			position: 1,
		})
		const request = await first.next('run.request')
		await first.send('run.accept', { runId }, { re: request.seq })
		expect((await dispatching).outcome).toBe('committed')
		await first.next('run.commit')
	}
	await commit('run_dropped')
	await commit('run_finished_offline')
	await commit('run_still_held')
	await commit('run_cancelled_offline')
	// The daemon never saw this cancel: its socket had already dropped.
	await first.stub.cancel({
		runId: 'run_cancelled_offline',
		reason: 'user_cancelled',
	})

	const second = await connect(ecid, {
		heldRuns: ['run_still_held', 'run_cancelled_offline'],
		pendingResults: [
			{
				runId: 'run_finished_offline',
				isError: false,
				content: [{ type: 'text', text: 'done' }],
				structuredContent: { result: { slept: 3 } },
			},
		],
	})
	expect(
		await second.stub.awaitResult({ runId: 'run_dropped', waitMs: 0 }),
		// This daemon starts on run.commit, so the run may have started.
	).toEqual({ state: 'lost', mayHaveStarted: true })
	expect(
		await second.stub.awaitResult({ runId: 'run_finished_offline', waitMs: 0 }),
	).toMatchObject({
		state: 'succeeded',
		result: { structuredContent: { result: { slept: 3 } } },
	})
	expect(
		await second.stub.awaitResult({ runId: 'run_still_held', waitMs: 0 }),
	).toEqual({ state: 'pending' })
	expect((await second.next('run.cancel')).body).toEqual({
		runId: 'run_cancelled_offline',
		reason: 'user_cancelled',
	})
	const rows = new Map(
		(await second.stub.listHistory({})).rows.map((row) => [row.runId, row]),
	)
	expect(rows.get('run_dropped')).toMatchObject({
		outcome: 'lost',
		failureReason: 'execution_context_lost',
	})
	expect(rows.get('run_finished_offline')).toMatchObject({
		outcome: 'succeeded',
	})
	await second.send('run.result', {
		runId: 'run_still_held',
		isError: false,
		content: [],
		structuredContent: { result: 1 },
	})
	await second.next('run.result.ack')
	expect(
		await second.stub.awaitResult({ runId: 'run_still_held', waitMs: 1_000 }),
	).toMatchObject({ state: 'succeeded' })
	second.ws.close()
}, 60_000)

test('a daemon that confirms it is ready starts on run.start, and a run it never confirmed is lost unstarted', async () => {
	const ecid = 'ec_start_ack'
	const { stub, ws, next, send } = await connect(ecid, {
		capabilities: { features: [ecpRunStartAckFeature] },
		status: { acceptingRuns: true, running: 0, maxConcurrent: 4 },
	})
	const commit = async (runId: string) => {
		const dispatching = stub.dispatch({
			request: runRequest(runId),
			lease: lease(ecid, runId),
			runRecord: null,
			position: 1,
		})
		const request = await next('run.request')
		await send('run.accept', { runId }, { re: request.seq })
		expect((await dispatching).outcome).toBe('committed')
		expect((await next('run.commit')).body).toEqual({ runId, startAck: true })
	}
	await commit('run_started')
	await send('run.ready', { runId: 'run_started' })
	expect((await next('run.start')).body).toEqual({ runId: 'run_started' })

	// No run.ready within the window: lost, and the late run.ready is refused.
	await commit('run_slow')
	await runInDurableObject(stub, async (instance, state) => {
		state.storage.sql.exec(
			`UPDATE runs SET started_at = started_at - ? WHERE run_id = 'run_slow'`,
			ecpRunReadyWindowMs,
		)
		await instance.alarm()
	})
	expect(await stub.awaitResult({ runId: 'run_slow', waitMs: 0 })).toEqual({
		state: 'lost',
		mayHaveStarted: false,
	})
	await send('run.ready', { runId: 'run_slow' })
	expect((await next('run.abort')).body).toEqual({ runId: 'run_slow' })

	// A run.ready after the window is refused even before the alarm runs.
	await commit('run_late')
	await runInDurableObject(stub, async (_instance, state) => {
		state.storage.sql.exec(
			`UPDATE runs SET started_at = started_at - ? WHERE run_id = 'run_late'`,
			ecpRunReadyWindowMs,
		)
	})
	await send('run.ready', { runId: 'run_late' })
	expect((await next('run.abort')).body).toEqual({ runId: 'run_late' })
	expect(await stub.awaitResult({ runId: 'run_late', waitMs: 0 })).toEqual({
		state: 'lost',
		mayHaveStarted: false,
	})

	// The socket drops before run.ready: the waiting caller hears at once.
	await commit('run_unstarted')
	const waiting = stub.awaitResult({ runId: 'run_unstarted', waitMs: 20_000 })
	ws.close()
	expect(await waiting).toEqual({ state: 'lost', mayHaveStarted: false })
	expect(await stub.recordLostRun({ runId: 'run_unstarted' })).toEqual({
		recorded: true,
	})
	// The confirmed run keeps running for the daemon's next connection.
	expect(await stub.awaitResult({ runId: 'run_started', waitMs: 0 })).toEqual({
		state: 'pending',
	})
}, 60_000)

test('an older daemon that omits heldRuns leaves committed runs to the alarm', async () => {
	const ecid = 'ec_reconnect_legacy'
	const first = await connect(ecid)
	const dispatching = first.stub.dispatch({
		request: runRequest('run_legacy'),
		lease: lease(ecid, 'run_legacy'),
		runRecord: null,
		position: 1,
	})
	const request = await first.next('run.request')
	await first.send('run.accept', { runId: 'run_legacy' }, { re: request.seq })
	expect((await dispatching).outcome).toBe('committed')
	await first.next('run.commit')

	const second = await connect(ecid)
	expect(
		await second.stub.awaitResult({ runId: 'run_legacy', waitMs: 0 }),
	).toEqual({ state: 'pending' })
	second.ws.close()
}, 60_000)

test('an overdue run with no daemon connected is rechecked before it would be lost', async () => {
	const ecid = 'ec_overdue_recheck'
	const { stub, next, send, ws } = await connect(ecid)
	const dispatching = stub.dispatch({
		request: runRequest('run_overdue'),
		lease: lease(ecid, 'run_overdue'),
		runRecord: null,
		position: 1,
	})
	const request = await next('run.request')
	await send('run.accept', { runId: 'run_overdue' }, { re: request.seq })
	expect((await dispatching).outcome).toBe('committed')
	await next('run.commit')
	ws.close()
	await expect.poll(() => stub.getStatus()).toMatchObject({ online: false })

	await runInDurableObject(stub, async (instance, state) => {
		state.storage.sql.exec(
			`UPDATE runs SET deadline = ? WHERE run_id = 'run_overdue'`,
			Date.now() - 10_000,
		)
		const before = Date.now()
		await instance.alarm()
		const row = state.storage.sql
			.exec<{
				state: string
			}>(`SELECT state FROM runs WHERE run_id = 'run_overdue'`)
			.one()
		expect(row.state).toBe('committed')
		const alarm = await state.storage.getAlarm()
		expect(alarm).not.toBeNull()
		expect(alarm ?? 0).toBeLessThanOrEqual(before + 6_000)
	})
})

test('dispatching a run that is already committed leaves the live run alone', async () => {
	const ecid = 'ec_redispatch_committed'
	// One slot, so the live run fills the context.
	const { stub, next, send } = await connect(ecid, {
		status: { acceptingRuns: true, running: 0, maxConcurrent: 1 },
	})
	const first = stub.dispatch({
		request: runRequest('run_dup'),
		lease: lease(ecid, 'run_dup'),
		runRecord: null,
		position: 1,
	})
	const request = await next('run.request')
	await send('run.accept', { runId: 'run_dup' }, { re: request.seq })
	expect(await first).toEqual({ outcome: 'committed' })
	await next('run.commit')

	// A queue drain that restarts before deleting its row dispatches the same
	// run again. It must not re-offer, abort, or overwrite the committed run.
	expect(
		await stub.dispatch({
			request: runRequest('run_dup'),
			lease: lease(ecid, 'run_dup'),
			runRecord: null,
			position: 1,
		}),
	).toEqual({ outcome: 'committed' })

	await send('run.result', {
		runId: 'run_dup',
		isError: false,
		content: [{ type: 'text', text: '1' }],
		structuredContent: { result: 1 },
	})
	await next('run.result.ack')
	expect(
		await stub.awaitResult({ runId: 'run_dup', waitMs: 1000 }),
	).toMatchObject({ state: 'succeeded' })
}, 60_000)

test.each(['aborted', 'rejected'])(
	'a %s offer can redispatch and commit',
	async (state) => {
		const ecid = `ec_retry_${state}`
		const runId = `run_retry_${state}`
		const { stub, next, send } = await connect(ecid)
		await runInDurableObject(stub, async (_instance, ctx) => {
			ctx.storage.sql.exec(
				`INSERT INTO runs (run_id, state, lease_json, deadline, accept_by, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
				runId,
				state,
				JSON.stringify(lease(ecid, runId)),
				Date.now() + 60_000,
				Date.now() + 30_000,
				Date.now(),
			)
		})
		const dispatching = stub.dispatch({
			request: runRequest(runId),
			lease: lease(ecid, runId),
			runRecord: null,
			position: 1,
		})
		const request = await next('run.request')
		await send('run.accept', { runId }, { re: request.seq })
		expect(await dispatching).toEqual({ outcome: 'committed' })
		await next('run.commit')
		await runInDurableObject(stub, async (_instance, ctx) => {
			expect(
				ctx.storage.sql
					.exec<{ state: string }>(
						'SELECT state FROM runs WHERE run_id = ?',
						runId,
					)
					.one().state,
			).toBe('committed')
		})
	},
)

test('a person cancels their own running run with user_cancelled, and only theirs', async () => {
	const ecid = 'ec_user_cancel'
	const { stub, next, send } = await connect(ecid)
	const userId = 'user_requester'
	const pending: Array<Promise<unknown>> = []
	const handle = beginRunRecord({
		env,
		userId: ownerIdFromStored(userId),
		context: {
			surface: 'execute',
			name: null,
			idempotencyKey: `key-${crypto.randomUUID()}`,
			startedBy: {
				userId,
				username: 'requester',
				client: 'cli',
				label: 'example-token',
			},
		},
		waitUntil: (promise) => {
			pending.push(promise)
		},
	})
	const dispatching = stub.dispatch({
		request: runRequest('run_user_cancel'),
		lease: lease(ecid, 'run_user_cancel'),
		runRecord: handle,
		position: 1,
	})
	const request = await next('run.request')
	await send('run.accept', { runId: 'run_user_cancel' }, { re: request.seq })
	expect((await dispatching).outcome).toBe('committed')
	await next('run.commit')

	expect(
		await stub.cancelRunFor({
			runId: 'run_user_cancel',
			orgId: 'org_test',
			requesterUserId: 'user_someone_else',
		}),
	).toEqual({ status: 'not_found' })
	expect(
		await stub.cancelRunFor({
			runId: 'run_user_cancel',
			orgId: 'org_other',
		}),
	).toEqual({ status: 'not_found' })

	expect(
		await stub.cancelRunFor({
			runId: 'run_user_cancel',
			orgId: 'org_test',
			requesterUserId: userId,
		}),
	).toEqual({ status: 'cancelled', queued: false, requesterUserId: userId })
	expect((await next('run.cancel')).body).toMatchObject({
		runId: 'run_user_cancel',
		reason: 'user_cancelled',
	})
	expect(
		await stub.cancelRunFor({ runId: 'run_user_cancel', orgId: 'org_test' }),
	).toEqual({ status: 'finished', state: 'cancelled' })
	await drainWaitUntil(pending)

	const row = (await stub.listHistory({})).rows.find(
		(entry) => entry.runId === 'run_user_cancel',
	)
	expect(row).toMatchObject({
		outcome: 'cancelled',
		cancelReason: 'user_cancelled',
		failureReason: 'user_cancelled',
		errorSummary: 'The run was cancelled (user_cancelled).',
	})
	if (!handle) throw new Error('run record handle')
	const record = await getRunRecord({
		env,
		userId: ownerIdFromStored(userId),
		runId: handle.id,
	})
	expect(record?.run).toMatchObject({
		status: 'error',
		errorMessage: 'The run was cancelled (user_cancelled).',
	})
})

test('cancelling a queued run drops it before it runs', async () => {
	const ecid = 'ec_user_cancel_queued'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})
	await stub.enqueue({
		request: runRequest('run_queued_cancel'),
		lease: lease(ecid, 'run_queued_cancel'),
		runRecord: null,
		requires: [],
		position: 1,
		expiresAt: Date.now() + 60_000,
	})
	expect(
		await stub.cancelRunFor({
			runId: 'run_queued_cancel',
			orgId: 'org_test',
			requesterUserId: 'user_someone_else',
		}),
	).toEqual({ status: 'not_found' })
	expect(await stub.listQueued()).toHaveLength(1)
	expect(
		await stub.cancelRunFor({
			runId: 'run_queued_cancel',
			orgId: 'org_test',
			requesterUserId: 'user_requester',
		}),
	).toEqual({
		status: 'cancelled',
		queued: true,
		requesterUserId: 'user_requester',
	})
	expect(await stub.listQueued()).toEqual([])
	expect(
		await stub.cancelRunFor({ runId: 'run_queued_cancel', orgId: 'org_test' }),
	).toEqual({ status: 'not_found' })
})

test('a queued run whose earlier attempt was refused can still be cancelled', async () => {
	const ecid = 'ec_user_cancel_retry'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})
	await stub.enqueue({
		request: runRequest('run_queued_retry'),
		lease: lease(ecid, 'run_queued_retry'),
		runRecord: null,
		requires: [],
		position: 1,
		expiresAt: Date.now() + 60_000,
	})
	await runInDurableObject(stub, async (_instance, state) => {
		state.storage.sql.exec(
			`INSERT INTO runs (run_id, state, lease_json, deadline, accept_by, created_at)
			 VALUES ('run_queued_retry', 'rejected', ?, ?, ?, ?)`,
			JSON.stringify(lease(ecid, 'run_queued_retry')),
			Date.now() + 60_000,
			Date.now(),
			Date.now(),
		)
	})
	expect(
		await stub.cancelRunFor({
			runId: 'run_queued_retry',
			orgId: 'org_test',
			requesterUserId: 'user_requester',
		}),
	).toEqual({
		status: 'cancelled',
		queued: true,
		requesterUserId: 'user_requester',
	})
	expect(await stub.listQueued()).toEqual([])
	expect(
		await stub.cancelRunFor({ runId: 'run_queued_retry', orgId: 'org_test' }),
	).toEqual({ status: 'finished', state: 'rejected' })
})

test('pausing fails queued runs, tells the connected daemon, and a reconnect welcome carries the pause', async () => {
	const ecid = 'ec_pause'
	const { stub, next } = await connect(ecid)
	await stub.enqueue({
		request: runRequest('run_queued_paused'),
		lease: lease(ecid, 'run_queued_paused'),
		runRecord: null,
		requires: [],
		position: 1,
		expiresAt: Date.now() + 60_000,
	})
	const pause = {
		at: '2026-11-05T00:00:00.000Z',
		by: 'kent',
		reason: 'disk full',
	}
	await stub.setPaused({ paused: pause, name: 'build-box' })
	expect(await stub.listQueued()).toEqual([])
	expect((await next('state.update')).body).toEqual({ paused: pause })
	// Still connected: a paused daemon stays online for resume, status and update.
	expect(await stub.getStatus()).toMatchObject({ online: true })

	const reconnected = await connect(ecid)
	expect(reconnected.welcome.body).toMatchObject({ paused: pause })
	await stub.setPaused({ paused: null, name: 'build-box' })
	expect((await reconnected.next('state.update')).body).toEqual({
		paused: null,
	})
})

test('control requests round-trip over the signed socket, and fail fast when they cannot', async () => {
	const offline = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName('ec_control_offline'),
	)
	await offline.issueConnectTicket({
		snapshot: snapshot('ec_control_offline'),
		nonce: crypto.randomUUID(),
	})
	expect(await offline.control({ op: 'status' })).toEqual({
		ok: false,
		code: 'context_offline',
	})

	const old = await connect('ec_control_old')
	expect(await old.stub.control({ op: 'status' })).toEqual({
		ok: false,
		code: 'daemon_outdated',
	})

	const { stub, next, send } = await connect('ec_control', {
		capabilities: { features: ['daemon-control'] },
	})
	const status = stub.control({ op: 'logs', args: { lines: 2 } })
	const request = await next('control.request')
	expect(request.body).toMatchObject({ op: 'logs', args: { lines: 2 } })
	await send(
		'control.result',
		{ id: request.body.id, ok: true, data: { lines: ['a', 'b'] } },
		{ re: request.seq },
	)
	expect(await status).toEqual({ ok: true, data: { lines: ['a', 'b'] } })

	const restart = stub.control({ op: 'restart' })
	const restartRequest = await next('control.request')
	await send('control.result', {
		id: restartRequest.body.id,
		ok: false,
		code: 'not_service_managed',
		message: 'This daemon runs in a terminal.',
	})
	expect(await restart).toEqual({
		ok: false,
		code: 'not_service_managed',
		message: 'This daemon runs in a terminal.',
	})

	expect(await stub.control({ op: 'status', timeoutMs: 1_000 })).toEqual({
		ok: false,
		code: 'daemon_timeout',
	})
})

test('shell commands are listed newest first for one org, without named commands', async () => {
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName('ec_shell_use'),
	)
	const started = (orgId: string, detail: Record<string, unknown>) =>
		stub.recordAudit({ event: 'command_started', orgId, detail })
	await started('org_a', { command: 'ls' })
	await started('org_a', { command: 'kdocker', capability: 'kdocker' })
	await started('org_b', { command: 'whoami' })
	await started('org_a', { command: 'docker ps', entryPackageIds: ['pkg_1'] })
	await stub.recordAudit({ event: 'command_finished', orgId: 'org_a' })

	const all = await stub.listShellCommands({ orgId: 'org_a', limit: 10 })
	expect(all.more).toBe(false)
	expect(all.rows.map((row) => JSON.parse(row.detailJson).command)).toEqual([
		'docker ps',
		'ls',
	])
	const first = await stub.listShellCommands({ orgId: 'org_a', limit: 1 })
	expect(first.rows).toHaveLength(1)
	expect(first.more).toBe(true)
})

test('early-resolved dispatch, awaitResult, and control settle immediately with long timeouts', async () => {
	const ecid = 'ec_early_waiters'
	const { stub, next, send, ws } = await connect(ecid, {
		capabilities: { features: ['daemon-control'] },
	})
	const longAcceptBy = Date.now() + 5 * 60_000
	const dispatching = stub.dispatch({
		request: { ...runRequest('run_early'), acceptBy: longAcceptBy },
		lease: lease(ecid, 'run_early'),
		runRecord: null,
		position: 1,
	})
	const offer = await next('run.request')
	await send('run.accept', { runId: 'run_early' }, { re: offer.seq })
	expect(await dispatching).toEqual({ outcome: 'committed' })
	await next('run.commit')

	const waiting = stub.awaitResult({ runId: 'run_early', waitMs: 15 * 60_000 })
	await send('run.result', {
		runId: 'run_early',
		isError: false,
		content: [{ type: 'text', text: 'ok' }],
		structuredContent: { result: 'ok' },
	})
	await next('run.result.ack')
	expect(await waiting).toMatchObject({
		state: 'succeeded',
		result: { structuredContent: { result: 'ok' } },
	})

	const controlling = stub.control({ op: 'status', timeoutMs: 60_000 })
	const ctlReq = await next('control.request')
	await send(
		'control.result',
		{ id: ctlReq.body.id, ok: true, data: { alive: true } },
		{ re: ctlReq.seq },
	)
	expect(await controlling).toEqual({ ok: true, data: { alive: true } })
	ws.close()
}, 60_000)

test('failed sends in dispatch and control cancel their waiters and report offline', async () => {
	consoleError.mockImplementation(() => {})

	const dispatchEcid = 'ec_failed_send_dispatch'
	const dispatchSession = await connect(dispatchEcid)
	await runInDurableObject(dispatchSession.stub, (_instance, state) => {
		state.storage.sql.exec(`DELETE FROM meta WHERE key = 'snapshot'`)
	})
	expect(
		await dispatchSession.stub.dispatch({
			request: {
				...runRequest('run_send_fail'),
				acceptBy: Date.now() + 5 * 60_000,
			},
			lease: lease(dispatchEcid, 'run_send_fail'),
			runRecord: null,
			position: 1,
		}),
	).toEqual({ outcome: 'offline' })
	await runInDurableObject(dispatchSession.stub, (_instance, state) => {
		expect(
			state.storage.sql
				.exec<{ state: string }>(
					`SELECT state FROM runs WHERE run_id = 'run_send_fail'`,
				)
				.one().state,
		).toBe('aborted')
	})

	const controlEcid = 'ec_failed_send_control'
	const controlSession = await connect(controlEcid, {
		capabilities: { features: ['daemon-control'] },
	})
	await runInDurableObject(controlSession.stub, (_instance, state) => {
		state.storage.sql.exec(`DELETE FROM meta WHERE key = 'snapshot'`)
	})
	expect(
		await controlSession.stub.control({ op: 'status', timeoutMs: 60_000 }),
	).toEqual({
		ok: false,
		code: 'context_offline',
	})

	expect(consoleError).toHaveBeenCalledWith(
		'execution_context_frame_send_failed',
		expect.objectContaining({
			frameType: 'run.request',
			reason: 'server keys unavailable',
		}),
	)
	expect(consoleError).toHaveBeenCalledWith(
		'execution_context_frame_send_failed',
		expect.objectContaining({
			frameType: 'control.request',
			reason: 'server keys unavailable',
		}),
	)
}, 60_000)

test('hot SQL queries in alarm, dispatch, and pruneHistory use secondary indexes without full table scans', async () => {
	const ecid = 'ec_query_plans'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})

	const plans = await runInDurableObject(stub, (_instance, state) => {
		const sql = state.storage.sql
		const now = Date.now()
		sql.exec(
			`INSERT INTO runs (run_id, state, lease_json, deadline, accept_by, started_at, created_at, ready_sid, ready_at)
			 VALUES ('r1', 'committed', '{}', ?, ?, ?, ?, 'ses_1', NULL),
			        ('r2', 'dispatched', '{}', ?, ?, NULL, ?, NULL, NULL),
			        ('r3', 'succeeded', '{}', ?, ?, ?, ?, NULL, NULL)`,
			now + 60_000,
			now + 30_000,
			now,
			now,
			now + 60_000,
			now + 30_000,
			now,
			now,
			now,
			now,
			now,
		)
		sql.exec(
			`INSERT INTO history (run_id, attempt, requester_user_id, run_org_id, dispatched_at, position)
			 VALUES ('r1', 1, 'u1', 'org_test', ?, 1)`,
			now,
		)
		sql.exec(`INSERT INTO audit (at, event) VALUES (?, 'test')`, now)
		sql.exec(
			`INSERT INTO queued (run_id, request_json, lease_json, requires_json, position, expires_at, created_at)
			 VALUES ('q1', '{}', '{}', '[]', 1, ?, ?)`,
			now + 60_000,
			now,
		)

		const explain = (query: string, ...bindings: Array<unknown>) =>
			sql
				.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings)
				.toArray()
				.map((row) => row.detail)

		return {
			activeRunCount: explain(
				`SELECT COUNT(*) AS n FROM runs WHERE state IN ('dispatched', 'committed')`,
			),
			recentTickets: explain(
				`SELECT COUNT(*) AS n FROM tickets WHERE expires_at > ?`,
				now,
			),
			deleteTickets: explain(`DELETE FROM tickets WHERE expires_at <= ?`, now),
			deleteNonces: explain(`DELETE FROM nonces WHERE expires_at <= ?`, now),
			alarmStaleRuns: explain(
				`SELECT run_id, state, lease_json, deadline, accept_by, run_record_json,
				   result_json, cancel_reason, started_at
				 FROM runs WHERE state = 'committed' AND deadline <= ?`,
				now - ecpLostAfterDeadlineMs,
			),
			alarmOverdueRuns: explain(
				`SELECT run_id FROM runs WHERE state = 'committed' AND deadline <= ?`,
				now - ecpDeadlineCancelGraceMs,
			),
			alarmUnreadyRuns: explain(
				`SELECT run_id, state, lease_json, deadline, accept_by, run_record_json,
				   result_json, cancel_reason, started_at
				 FROM runs
				 WHERE state = 'committed' AND ready_sid IS NOT NULL
				   AND ready_at IS NULL AND started_at <= ?`,
				now - ecpRunReadyWindowMs,
			),
			wsCloseUnreadyRuns: explain(
				`SELECT run_id, state, lease_json, deadline, accept_by, run_record_json,
				   result_json, cancel_reason, started_at
				 FROM runs
				 WHERE state = 'committed' AND ready_sid IS NOT NULL
				   AND ready_at IS NULL AND ready_sid = ?`,
				'ses_1',
			),
			alarmAbortDispatched: explain(
				`UPDATE runs SET state = 'aborted', ended_at = ?
				 WHERE state IN ('dispatched') AND accept_by <= ?`,
				now,
				now - ecpCommitGraceMs,
			),
			alarmExpireQueued: explain(
				`DELETE FROM queued WHERE expires_at <= ?
				 RETURNING run_id, run_record_json, created_at`,
				now,
			),
			alarmQueuedMin: explain(`SELECT MIN(expires_at) AS at FROM queued`),
			alarmNextDeadline: explain(
				`SELECT MIN(deadline) AS deadline FROM runs WHERE state = 'committed'`,
			),
			alarmNextUnready: explain(
				`SELECT MIN(started_at) AS at FROM runs
				 WHERE state = 'committed' AND ready_sid IS NOT NULL AND ready_at IS NULL`,
			),
			pruneHistoryByAge: explain(
				`DELETE FROM history WHERE dispatched_at < ?`,
				now,
			),
			pruneAuditByAge: explain(`DELETE FROM audit WHERE at < ?`, now),
			pruneHistoryCutoff: explain(
				`SELECT dispatched_at, rowid FROM history
				 ORDER BY dispatched_at DESC, rowid DESC
				 LIMIT 1 OFFSET ?`,
				1000,
			),
			pruneHistoryOlderThanCutoff: explain(
				`DELETE FROM history WHERE dispatched_at < ?`,
				now,
			),
			pruneHistoryTiedCutoff: explain(
				`DELETE FROM history WHERE dispatched_at = ? AND rowid <= ?`,
				now,
				1,
			),
			pruneRunsByAge: explain(
				`DELETE FROM runs WHERE created_at < ? AND state NOT IN ('dispatched', 'committed')`,
				now,
			),
		}
	})

	for (const [name, details] of Object.entries(plans)) {
		const joined = details.join(' | ')
		expect(
			joined,
			`${name} should use indexes without full scans, temp sorts, or list subqueries`,
		).not.toMatch(
			/\b(SCAN (runs|audit|tickets|nonces|queued)|USE TEMP B-TREE|LIST SUBQUERY)\b/,
		)
	}

	expect(plans.activeRunCount.join(' | ')).toMatch(
		/SEARCH runs USING COVERING INDEX runs_state_/,
	)
	expect(plans.recentTickets.join(' | ')).toMatch(
		/SEARCH tickets USING (?:COVERING )?INDEX tickets_expires_at/,
	)
	expect(plans.deleteTickets.join(' | ')).toMatch(
		/SEARCH tickets USING (?:COVERING )?INDEX tickets_expires_at/,
	)
	expect(plans.deleteNonces.join(' | ')).toMatch(
		/SEARCH nonces USING (?:COVERING )?INDEX nonces_expires_at/,
	)
	expect(plans.alarmStaleRuns.join(' | ')).toMatch(
		/SEARCH runs USING (?:COVERING )?INDEX runs_state_deadline/,
	)
	expect(plans.alarmOverdueRuns.join(' | ')).toMatch(
		/SEARCH runs USING (?:COVERING )?INDEX runs_state_deadline/,
	)
	expect(plans.alarmUnreadyRuns.join(' | ')).toMatch(
		/SEARCH runs USING (?:COVERING )?INDEX runs_unready/,
	)
	expect(plans.wsCloseUnreadyRuns.join(' | ')).toMatch(
		/SEARCH runs USING (?:COVERING )?INDEX runs_unready/,
	)
	expect(plans.alarmAbortDispatched.join(' | ')).toMatch(
		/SEARCH runs USING (?:COVERING )?INDEX runs_state_accept_by/,
	)
	expect(plans.alarmExpireQueued.join(' | ')).toMatch(
		/SEARCH queued USING (?:COVERING )?INDEX queued_expires_at/,
	)
	expect(plans.alarmQueuedMin.join(' | ')).toMatch(
		/SEARCH queued USING COVERING INDEX queued_expires_at/,
	)
	expect(plans.alarmNextDeadline.join(' | ')).toMatch(
		/SEARCH runs USING COVERING INDEX runs_state_deadline/,
	)
	expect(plans.alarmNextUnready.join(' | ')).toMatch(
		/SEARCH runs USING (?:COVERING )?INDEX runs_unready/,
	)
	expect(plans.pruneHistoryByAge.join(' | ')).toMatch(
		/SEARCH history USING (?:COVERING )?INDEX history_dispatched/,
	)
	expect(plans.pruneAuditByAge.join(' | ')).toMatch(
		/SEARCH audit USING (?:COVERING )?INDEX audit_at/,
	)
	expect(plans.pruneHistoryCutoff.join(' | ')).toContain(
		'COVERING INDEX history_dispatched',
	)
	expect(plans.pruneHistoryOlderThanCutoff.join(' | ')).toMatch(
		/SEARCH history USING (?:COVERING )?INDEX history_dispatched/,
	)
	expect(plans.pruneHistoryTiedCutoff.join(' | ')).toMatch(
		/SEARCH history USING (?:COVERING )?INDEX history_dispatched/,
	)
	expect(plans.pruneRunsByAge.join(' | ')).toMatch(
		/SEARCH runs USING (?:COVERING )?INDEX runs_created_at/,
	)
})

test('pruneHistory is throttled to once per hour across alarm and read RPCs and runs again after one hour', async () => {
	const ecid = 'ec_prune_throttle'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})

	const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000
	const oneHourMs = 60 * 60 * 1000
	const insertExpired = (suffix: string) =>
		runInDurableObject(stub, (_instance, state) => {
			const oldTs = Date.now() - thirtyOneDaysMs
			state.storage.sql.exec(
				`INSERT INTO history (run_id, attempt, requester_user_id, run_org_id, dispatched_at, position)
				 VALUES (?, 1, 'user_requester', 'org_test', ?, 1)`,
				`old_hist_${suffix}`,
				oldTs,
			)
			state.storage.sql.exec(
				`INSERT INTO audit (at, event, org_id) VALUES (?, ?, 'org_test')`,
				oldTs,
				`old_audit_${suffix}`,
			)
			state.storage.sql.exec(
				`INSERT INTO runs (run_id, state, lease_json, deadline, accept_by, created_at)
				 VALUES (?, 'succeeded', '{}', ?, ?, ?),
				        (?, 'committed', '{}', ?, ?, ?)`,
				`old_done_${suffix}`,
				oldTs,
				oldTs,
				oldTs,
				`old_active_${suffix}`,
				Date.now() + 60_000,
				Date.now() + 30_000,
				oldTs,
			)
		})

	const counts = () =>
		runInDurableObject(stub, (_instance, state) => ({
			history: state.storage.sql
				.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM history`)
				.one().n,
			audit: state.storage.sql
				.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM audit`)
				.one().n,
			doneRuns: state.storage.sql
				.exec<{ n: number }>(
					`SELECT COUNT(*) AS n FROM runs WHERE state = 'succeeded'`,
				)
				.one().n,
			activeRuns: state.storage.sql
				.exec<{ n: number }>(
					`SELECT COUNT(*) AS n FROM runs WHERE state = 'committed'`,
				)
				.one().n,
			lastPrunedAt:
				state.storage.sql
					.exec<{ value: string }>(
						`SELECT value FROM meta WHERE key = 'history_last_pruned_at'`,
					)
					.toArray()[0]?.value ?? null,
		}))

	await insertExpired('first')
	await stub.listHistory({})
	const afterFirst = await counts()
	expect(afterFirst).toMatchObject({
		history: 0,
		audit: 0,
		doneRuns: 0,
		activeRuns: 1,
	})
	expect(Number(afterFirst.lastPrunedAt)).toBeGreaterThan(0)

	// Within the 1-hour throttle window, alarm and read RPCs skip pruning.
	await insertExpired('second')
	await runInDurableObject(stub, async (instance) => {
		await instance.alarm()
	})
	await stub.listHistory({})
	await stub.listAudit({ orgId: 'org_test' })
	await stub.listShellCommands({ orgId: 'org_test', limit: 10 })
	await stub.getStartedRun({
		runId: 'old_hist_second',
		requesterUserId: 'user_requester',
		orgId: 'org_test',
	})
	expect(await counts()).toMatchObject({
		history: 1,
		audit: 1,
		doneRuns: 1,
		activeRuns: 2,
		lastPrunedAt: afterFirst.lastPrunedAt,
	})

	// Once 1 hour has elapsed, pruning runs again and advances the timestamp.
	const oneHourAgo = Date.now() - oneHourMs
	await runInDurableObject(stub, (instance, state) => {
		state.storage.sql.exec(
			`UPDATE meta SET value = ? WHERE key = 'history_last_pruned_at'`,
			String(oneHourAgo),
		)
		return instance.alarm()
	})
	const afterHour = await counts()
	expect(afterHour).toMatchObject({
		history: 0,
		audit: 0,
		doneRuns: 0,
		activeRuns: 2,
	})
	expect(Number(afterHour.lastPrunedAt)).toBeGreaterThan(oneHourAgo)
})

test('pruneHistory enforces the 1,000-row history cap with deterministic tie-breaking on duplicate dispatched_at', async () => {
	const ecid = 'ec_history_cap'
	const stub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(ecid),
	)
	await stub.issueConnectTicket({
		snapshot: snapshot(ecid),
		nonce: crypto.randomUUID(),
	})

	const base = Date.now() - 10_000
	await runInDurableObject(stub, (_instance, state) => {
		const sql = state.storage.sql
		// 2 older rows strictly below the tie timestamp
		sql.exec(
			`INSERT INTO history (run_id, attempt, requester_user_id, run_org_id, dispatched_at, position)
			 VALUES ('older_1', 1, 'u1', 'org_test', ?, 1),
			        ('older_2', 1, 'u1', 'org_test', ?, 1)`,
			base - 1000,
			base - 500,
		)
		// 6 rows sharing the exact same dispatched_at boundary timestamp
		for (let i = 1; i <= 6; i += 1) {
			sql.exec(
				`INSERT INTO history (run_id, attempt, requester_user_id, run_org_id, dispatched_at, position)
				 VALUES (?, 1, 'u1', 'org_test', ?, 1)`,
				`tie_${i}`,
				base,
			)
		}
		// 997 newer rows above the tie timestamp -> 1,005 total rows
		for (let i = 1; i <= 997; i += 1) {
			sql.exec(
				`INSERT INTO history (run_id, attempt, requester_user_id, run_org_id, dispatched_at, position)
				 VALUES (?, 1, 'u1', 'org_test', ?, 1)`,
				`newer_${i}`,
				base + i,
			)
		}
	})

	await stub.listHistory({ limit: 1 })

	const result = await runInDurableObject(stub, (_instance, state) => {
		const sql = state.storage.sql
		const total = sql
			.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM history`)
			.one().n
		const remainingTies = sql
			.exec<{ run_id: string }>(
				`SELECT run_id FROM history WHERE run_id LIKE 'tie_%' ORDER BY rowid ASC`,
			)
			.toArray()
			.map((row) => row.run_id)
		const remainingOlder = sql
			.exec<{ run_id: string }>(
				`SELECT run_id FROM history WHERE run_id LIKE 'older_%'`,
			)
			.toArray()
		const remainingNewer = sql
			.exec<{ n: number }>(
				`SELECT COUNT(*) AS n FROM history WHERE run_id LIKE 'newer_%'`,
			)
			.one().n
		return { total, remainingTies, remainingOlder, remainingNewer }
	})

	expect(result.total).toBe(1000)
	expect(result.remainingOlder).toEqual([])
	expect(result.remainingTies).toEqual(['tie_4', 'tie_5', 'tie_6'])
	expect(result.remainingNewer).toBe(997)

	// Re-running prune when at exactly 1,000 rows deletes nothing.
	await runInDurableObject(stub, (instance, state) => {
		state.storage.sql.exec(
			`DELETE FROM meta WHERE key = 'history_last_pruned_at'`,
		)
		return instance.alarm()
	})
	await runInDurableObject(stub, (_instance, state) => {
		expect(
			state.storage.sql
				.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM history`)
				.one().n,
		).toBe(1000)
	})
})

test('alarm deadline, accept_by, and started_at transitions honor exact grace boundaries', async () => {
	// 1. Offline context: lost-after-deadline, accept_by abort, and unready window.
	const offlineEcid = 'ec_alarm_boundaries_offline'
	const offlineStub = env.EXECUTION_CONTEXT_SESSION.get(
		env.EXECUTION_CONTEXT_SESSION.idFromName(offlineEcid),
	)
	await offlineStub.issueConnectTicket({
		snapshot: snapshot(offlineEcid),
		nonce: crypto.randomUUID(),
	})

	await runInDurableObject(offlineStub, async (instance, state) => {
		const now = Date.now()
		const insertRun = (
			runId: string,
			rowState: string,
			deadline: number,
			acceptBy: number,
			startedAt: number | null,
			readySid: string | null = null,
		) => {
			state.storage.sql.exec(
				`INSERT INTO runs (run_id, state, lease_json, deadline, accept_by, started_at, created_at, ready_sid, ready_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
				runId,
				rowState,
				JSON.stringify(lease(offlineEcid, runId)),
				deadline,
				acceptBy,
				startedAt,
				now,
				readySid,
			)
		}
		insertRun(
			'run_lost_due',
			'committed',
			now - ecpLostAfterDeadlineMs - 10,
			now,
			now - 60_000,
		)
		insertRun(
			'run_lost_future',
			'committed',
			now - ecpLostAfterDeadlineMs + 60_000,
			now,
			now - 60_000,
		)
		insertRun(
			'run_accept_due',
			'dispatched',
			now + 60_000,
			now - ecpCommitGraceMs - 10,
			null,
		)
		insertRun(
			'run_accept_future',
			'dispatched',
			now + 60_000,
			now - ecpCommitGraceMs + 60_000,
			null,
		)
		insertRun(
			'run_unready_due',
			'committed',
			now + 60_000,
			now,
			now - ecpRunReadyWindowMs - 10,
			'ses_offline',
		)
		insertRun(
			'run_unready_future',
			'committed',
			now + 60_000,
			now,
			now - ecpRunReadyWindowMs + 60_000,
			'ses_offline',
		)

		await instance.alarm()

		const states = Object.fromEntries(
			state.storage.sql
				.exec<{ run_id: string; state: string }>(
					`SELECT run_id, state FROM runs`,
				)
				.toArray()
				.map((row) => [row.run_id, row.state]),
		)
		expect(states).toEqual({
			run_lost_due: 'lost',
			run_lost_future: 'committed',
			run_accept_due: 'aborted',
			run_accept_future: 'dispatched',
			run_unready_due: 'lost',
			run_unready_future: 'committed',
		})
	})

	// 2. Online context: deadline cancel grace cancels due runs and leaves others committed.
	const onlineEcid = 'ec_alarm_boundaries_online'
	const { stub: onlineStub, next, send, ws } = await connect(onlineEcid)
	for (const runId of ['run_cancel_due', 'run_cancel_future']) {
		const dispatching = onlineStub.dispatch({
			request: runRequest(runId),
			lease: lease(onlineEcid, runId),
			runRecord: null,
			position: 1,
		})
		const req = await next('run.request')
		await send('run.accept', { runId }, { re: req.seq })
		expect((await dispatching).outcome).toBe('committed')
		await next('run.commit')
	}
	await runInDurableObject(onlineStub, async (instance, state) => {
		const now = Date.now()
		state.storage.sql.exec(
			`UPDATE runs SET deadline = ? WHERE run_id = 'run_cancel_due'`,
			now - ecpDeadlineCancelGraceMs - 10,
		)
		state.storage.sql.exec(
			`UPDATE runs SET deadline = ? WHERE run_id = 'run_cancel_future'`,
			now - ecpDeadlineCancelGraceMs + 60_000,
		)
		await instance.alarm()
	})
	expect((await next('run.cancel')).body).toMatchObject({
		runId: 'run_cancel_due',
		reason: 'deadline',
	})
	expect(
		await onlineStub.awaitResult({ runId: 'run_cancel_due', waitMs: 0 }),
	).toEqual({ state: 'cancelled', reason: 'deadline' })
	expect(
		await onlineStub.awaitResult({ runId: 'run_cancel_future', waitMs: 0 }),
	).toEqual({ state: 'pending' })
	ws.close()
}, 60_000)
