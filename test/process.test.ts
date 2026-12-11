import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryRuntime } from '../lib/runtime.js'
import { runtimeFixture } from './runtime-fixture.ts'

// Real HTTP verifies JSON encoding and large writes without opening a user library.
test('real HTTP preserves Unicode, quotes, newlines, metacharacters and large bodies', async t => {
  const id = '33333333-3333-4333-8333-333333333333'
  const fixture = await runtimeFixture(t, call => ({ status: 201, body: { id, ...call.body } }))
  const runtime = new MemoryRuntime({ url: fixture.url, token: 'fixture-profile' })
  const content = '中文 "引号" & | $(echo unsafe)\n下一行'.repeat(5000)
  const result = await runtime.call('remember', { title: '事实句', content, operation_id: 'unicode-once' }, new AbortController().signal)
  assert.equal(result.content, content)
  assert.ok(Buffer.byteLength(content) > 100_000)
  assert.equal(fixture.calls.filter(call => call.path === '/v1/memories').length, 1)
  assert.equal(fixture.calls.at(-1).body.expected_scope.instance_id, fixture.health.instance_id)
})
