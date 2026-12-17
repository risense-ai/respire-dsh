import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MemoryRuntime } from '../lib/runtime.js'
import { RuntimeClient } from '../vendor/respire-runtime-client.mjs'
import { runtimeFixture } from './runtime-fixture.ts'

const id = '33333333-3333-4333-8333-333333333333'
const parent = '44444444-4444-4444-8444-444444444444'
const signal = () => new AbortController().signal

test('Runtime operations use exact REST paths, shapes and guarded scope', async t => {
  const fixture = await runtimeFixture(t, call => ({ body: call.path === '/v1/memories/recall'
    ? { hits: [{ memory: { id, title: '事实', content: '正文' }, score: 0.8 }] }
    : call.path === '/v1/memories/resolve?prefix=33333333' ? { id }
    : { id: call.path.endsWith(parent) ? parent : id, content: '事实', parent_id: parent, importance: 'important' } }))
  const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
  await runtime.call('status', {}, signal())
  await runtime.call('recall', { query: '中文 "quotes" & $(unsafe)\n下一行', top_k: 5 }, signal())
  await runtime.call('show', { id: '33333333' }, signal())
  await runtime.call('remember', { content: '事实', importance: 'important', parent_id: parent, operation_id: 'create-1' }, signal())
  await runtime.call('update', { id, content: '新事实', operation_id: 'update-1' }, signal())
  await runtime.call('retitle', { id, title: '事实句标题', operation_id: 'deadbeef' }, signal())
  for (const operation of ['prompt', 'agent-config', 'taxonomy', 'tree', 'candidates']) await runtime.call(operation, operation === 'candidates' ? { content: '事实' } : {}, signal())
  await runtime.call('receipt', { id: 'deadbeef' }, signal())
  assert.ok(fixture.calls.every(call => call.path.startsWith('/v1/')))
  assert.ok(fixture.calls.every(call => call.authorization === 'Bearer fixture-profile'))
  assert.deepEqual(fixture.calls.find(call => call.path === '/v1/memories/recall').body, { query: '中文 "quotes" & $(unsafe)\n下一行', top_k: 5 })
  const writes = fixture.calls.filter(call => ['POST', 'PATCH'].includes(call.method) && !['/v1/memories/recall', '/v1/memories/candidates'].includes(call.path))
  assert.deepEqual(writes.map(call => [call.method, call.path]), [['POST', '/v1/memories'], ['PATCH', `/v1/memories/${id}`], ['POST', `/v1/memories/${id}/retitle`]])
  for (const call of writes) assert.deepEqual(call.body.expected_scope, { account_id: fixture.health.account_id, instance_id: fixture.health.instance_id, generation: 1 })
  assert.equal(writes[1].body.id, undefined)
  assert.equal(writes[2].body.title, '事实句标题')
})

test('explicit null parents on update and retitle fail before mutation', async t => {
  for (const importance of ['important', 'trivial']) {
    const fixture = await runtimeFixture(t, call => ({ body: { id: call.path.endsWith(parent) ? parent : id, content: '事实', importance, parent_id: parent } }))
    const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
    for (const operation of ['update', 'retitle']) {
      await assert.rejects(runtime.call(operation, { id, content: '新事实', title: '新标题', parent_id: null }, signal()),
        error => error.code === 'parent_required')
    }
    assert.equal(fixture.calls.filter(call => ['POST', 'PATCH', 'DELETE'].includes(call.method)).length, 0)
  }
})

test('receipts accept operation IDs and reject unsafe identifiers before requests', async t => {
  const fixture = await runtimeFixture(t, call => ({ body: { operation_id: decodeURIComponent(call.path.split('/').at(-1)), status: 'committed' } }))
  const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
  const operationIds = ['create-1', 'cancel-once', 'deadbeef', 'op_1', '操作-1']
  for (const operationId of operationIds) {
    assert.deepEqual(await runtime.call('receipt', { id: operationId }, signal()), { operation_id: operationId, status: 'committed' })
  }
  assert.deepEqual(fixture.calls.filter(call => call.path !== '/v1/health').map(call => [call.method, call.path]),
    operationIds.map(operationId => ['GET', `/v1/memories/receipts/${encodeURIComponent(operationId)}`]))
  const before = fixture.calls.length
  for (const unsafe of [undefined, null, 1, '', '  ', '.', '..', '../status', 'a/b', 'a\\b', 'a\0b', 'a\nb', 'a\rb', 'a\tb', 'a\x1bb', 'a\x7fb', 'a\u0085b']) {
    await assert.rejects(runtime.call('receipt', { id: unsafe }, signal()), error => error.code === 'invalid_id')
  }
  for (const operation of ['show', 'update', 'retitle']) {
    await assert.rejects(runtime.call(operation, { id: 'create-1' }, signal()), error => error.code === 'invalid_id')
  }
  assert.equal(fixture.calls.length, before)
})

test('remote URLs and loopback tunnels isolate local discovery and credentials', async t => {
  await mkdir('.verification', { recursive: true })
  const directory = await mkdtemp(join(process.cwd(), '.verification', 'remote-profile-'))
  t.after(() => rm(directory, { recursive: true }))
  await mkdir(join(directory, 'runtime'))
  await writeFile(join(directory, 'runtime', 'endpoint.json'), 'invalid local discovery', 'utf8')
  await writeFile(join(directory, 'runtime', 'token'), 'local-file-credential', 'utf8')
  const fixture = await runtimeFixture(t)
  const env = { RSRS_RPC_TOKEN: 'local-env-credential', RSRS_RPC_PORT: '1', RSRS_DATA_DIR: directory }
  const remote = new RuntimeClient({ url: fixture.url, remote: true, token: 'explicit-remote', env })
  await remote.request('GET', '/v1/status/light')
  await new RuntimeClient({ url: fixture.url, env }).request('GET', '/v1/status/light')
  assert.deepEqual(fixture.calls.filter(call => call.path === '/v1/status/light').map(call => call.authorization), ['Bearer explicit-remote', undefined])
  await assert.rejects(remote.ownerHandshake(), error => error.code === 'owner_required')
  assert.throws(() => new MemoryRuntime({ remote: true, env }), /explicit target/)
  assert.throws(() => new MemoryRuntime({ url: 'http://user:pass@example.test' }), /without credentials/)
})

test('auth, invalid JSON, redirects and uncertain writes surface without replay', async t => {
  for (const reply of [{ status: 401, body: { error: 'PRIVATE_DIAGNOSTIC' } }, { status: 403, body: {} }, { status: 409, body: {} }, { status: 302, body: {} }, { status: 200, raw: 'not-json' }]) {
    const fixture = await runtimeFixture(t, () => reply)
    const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
    await assert.rejects(runtime.call('remember', { content: '事实', operation_id: 'one-attempt' }, signal()), error => {
      assert.doesNotMatch(error.message, /PRIVATE_DIAGNOSTIC|fixture-profile/)
      return ['http_error', 'invalid_json'].includes(error.code)
    })
    assert.equal(fixture.calls.filter(call => call.path === '/v1/memories').length, 1)
  }
})

test('scope changes, missing parents and credentials fail before mutation', async t => {
  const fixture = await runtimeFixture(t, call => ({ body: { id: call.path.endsWith(parent) ? parent : id, content: '事实', importance: 'important', parent_id: null } }))
  const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
  await assert.rejects(runtime.call('remember', { content: '事实', importance: 'important' }, signal()), error => error.code === 'parent_required')
  await assert.rejects(runtime.call('update', { id, importance: 'important' }, signal()), error => error.code === 'parent_required')
  await runtime.client.connect()
  fixture.health.generation++
  await assert.rejects(runtime.call('remember', { content: '事实', parent_id: parent }, signal()), error => error.code === 'scope_mismatch')
  await assert.rejects(runtime.call('remember', { content: 'password=PRIVATE_CANARY' }, signal()), error => error.code === 'contains_secret')
  await assert.rejects(runtime.call('remember', { content: '事实', expected_scope: { account_id: 'other-account' } }, signal()), error => error.code === 'scope_mismatch')
  assert.equal(fixture.calls.filter(call => ['POST', 'PATCH', 'DELETE'].includes(call.method)).length, 0)
})

test('deadlines and cancellation never replay writes or report success', async t => {
  const fixture = await runtimeFixture(t, async () => {
    await new Promise(resolve => setTimeout(resolve, 60))
    return { body: { id, content: '事实' } }
  })
  const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile', timeouts: { write: 10 } })
  await assert.rejects(runtime.call('remember', { content: '事实' }, signal()), error => error.code === 'timeout')
  const cancelled = new AbortController()
  cancelled.abort()
  const before = fixture.calls.length
  await assert.rejects(runtime.call('remember', { content: '事实' }, cancelled.signal), /abort/i)
  assert.equal(fixture.calls.length, before)
  const draining = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
  const controller = new AbortController()
  const pending = draining.call('remember', { content: '事实', operation_id: 'cancel-once' }, controller.signal)
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(pending, /abort/i)
  assert.equal(fixture.calls.filter(call => call.body?.operation_id === 'cancel-once').length, 1)
})

test('M18 operations (merge, chain, diary, diary-search, diary-fragment, query-log-mark) validate and route', async t => {
  const second = '55555555-5555-4555-8555-555555555555'
  const reqId = '66666666-6666-4666-8666-666666666666'
  const fixture = await runtimeFixture(t, call => {
    if (call.path.startsWith(`/v1/memories/${id}/chain`)) return { body: { root: id, nodes: [] } }
    if (call.path === '/v1/memories/merge') return { status: 201, body: { id, content: 'merged', parent_id: parent } }
    if (call.path.startsWith('/v1/diary/search')) return { body: { fragments: [] } }
    if (call.path.startsWith('/v1/diary/fragment')) return { body: { fragment: { id: 'f1' } } }
    if (call.path.startsWith('/v1/diary')) return { body: { date: '2026-12-18', entries: [] } }
    if (call.path === '/v1/query-log/mark') return { body: { ok: true } }
    return { body: { id: call.path.endsWith(parent) ? parent : id, content: '事实', parent_id: parent, importance: 'important' } }
  })
  const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
  await runtime.call('chain', { id, depth: 3 }, signal())
  await runtime.call('diary', { date: '2026-12-18' }, signal())
  await runtime.call('diary', { date: '2026-12-18', content: 'log' }, signal())
  await runtime.call('diary-search', { query: 'test', limit: 3 }, signal())
  await runtime.call('diary-fragment', { source_id: 's1', fragment_id: 'f1', neighbors: 1 }, signal())
  await runtime.call('query-log-mark', { request_id: reqId, ids: [id], good: true }, signal())
  await runtime.call('merge', { ids: [id, second], content: 'merged', importance: 'important', parent_id: parent }, signal())
  assert.ok(fixture.calls.some(call => call.method === 'GET' && call.path === `/v1/memories/${id}/chain?depth=3`))
  assert.ok(fixture.calls.some(call => call.method === 'GET' && call.path === '/v1/diary?date=2026-12-18'))
  assert.ok(fixture.calls.some(call => call.method === 'POST' && call.path === '/v1/diary' && call.body?.content === 'log'))
  assert.ok(fixture.calls.some(call => call.method === 'GET' && call.path === '/v1/diary/search?query=test&limit=3'))
  assert.ok(fixture.calls.some(call => call.method === 'GET' && call.path === '/v1/diary/fragment?source_id=s1&fragment_id=f1&neighbors=1'))
  const mark = fixture.calls.find(call => call.method === 'POST' && call.path === '/v1/query-log/mark')
  assert.equal(mark.body.request_id, reqId)
  assert.equal(mark.body.good, true)
  assert.equal(mark.body.source, 'model')
  assert.deepEqual(mark.body.ids, [id])
  const mergeCall = fixture.calls.find(call => call.method === 'POST' && call.path === '/v1/memories/merge')
  assert.deepEqual(mergeCall.body.ids, [id, second])
  assert.equal(mergeCall.body.content, 'merged')
  assert.equal(mergeCall.body.importance, 'important')
  assert.equal(mergeCall.body.parent_id, parent)
  await assert.rejects(runtime.call('merge', { ids: [id], content: 'x' }, signal()), error => error.code === 'invalid_id')
  await assert.rejects(runtime.call('merge', { ids: [id, second], content: 'x', importance: 'important' }, signal()), error => error.code === 'parent_required')
  await assert.rejects(runtime.call('query-log-mark', { request_id: 'bad', ids: [id], good: true }, signal()), error => error.code === 'invalid_arguments')
  await assert.rejects(runtime.call('query-log-mark', { request_id: reqId, ids: ['abcdef01'], good: true }, signal()), error => error.code === 'invalid_id')
})
