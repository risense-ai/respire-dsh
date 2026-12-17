import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { apply, Config } from '../lib/index.js'
import { containsSecret, recallMeta, recallText, RULES, RULES_ZH, storeText } from '../lib/memory.js'
import { isWriteOperation, MemoryRuntime } from '../lib/runtime.js'
import { RuntimeError } from '../vendor/respire-runtime-client.mjs'

const hit = { id: 'abcdef01-0000-4000-8000-000000000000', title: '项目使用原生插件', score: 0.82 }
const human = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const goal = (text, round = 1, revision = 1, goalId = 'goal-1') => createUserMessage({
  content: [{ type: 'text', text }],
  source: { kind: 'goal', goalId, revision, round },
})
const goalRound = (objective, round = 1, max = 10) => `<goal_round>\nObjective: ${JSON.stringify(objective)}\nRound: ${round}/${max}\n\nContinue working toward the objective in this same session. Treat the current workspace, tool results, and durable session state as authoritative.\n</goal_round>`
const textOf = decision => decision.messages.flatMap(message => message.content).map(block => block.text ?? '').join('\n')

const responses = new Map()
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const handler = responses.get(new URL(url).origin)
  assert.ok(handler, `Unexpected Runtime: ${url}`)
  if (new URL(url).pathname === '/v1/health') return Response.json({ status: 'ready', instance_id: 'fixture', account_id: 'fixture-account', generation: 1, capabilities: [] })
  const call = { method: init.method, path: new URL(url).pathname, payload: init.body ? JSON.parse(init.body) : {} }
  const value = handler(call)
  if (value instanceof Response) return value
  if (value instanceof Error) throw value
  return Response.json(value)
}
after(() => { globalThis.fetch = originalFetch })

function harness(options = {}, answer = () => ({ hits: [{ memory: hit, score: hit.score }] }), goals?: () => { id: string, revision: number, objective: string } | undefined) {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  const calls = [], notices = [], guards = [], dispatched = []
  const definitions = new Map()
  const url = `http://127.0.0.1:${16000 + responses.size}`
  responses.set(url, call => {
    calls.push(call)
    return call.path === '/v1/status/light' ? { space_id: 'fixture', memory_count: 100, diary_count: 0, indexed_count: 100 } : answer(call)
  })
  const agent = { steer: message => notices.push(message), session: {} }
  ctx.provide('tools', {
    guard: check => { guards.push(check); return () => guards.splice(guards.indexOf(check), 1) },
    register: definition => { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) },
  })
  ctx.provide('agents', { list: () => [agent] })
  if (goals) ctx.provide('goals', { get: goals })
  apply(ctx, { runtimeUrl: url, runtimeToken: 'fixture-profile', ...options })
  const signal = new AbortController().signal
  return {
    ctx, url, calls, notices, agent, dispatched,
    tool: async (name, command, override = false) => {
      const exec = { name, arguments: command && typeof command === 'object' ? command : { [name === 'terminal_send' ? 'text' : 'command']: command }, agent, signal }
      let decision = await ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
      if (override) decision = { kind: 'allow' }
      const denial = decision.kind === 'allow' ? guards.map(check => check(exec)).find(reason => reason !== undefined) : decision.reason
      if (denial !== undefined) return { kind: 'deny', reason: denial }
      dispatched.push(exec)
      const definition = definitions.get(name)
      return definition ? { ...decision, value: await definition.execute(exec.arguments, exec) } : decision
    },
    step: (messages, turn = 1, decision = { kind: 'enter', messages, startsRequestSeries: true }) =>
      ctx.waterfall('agent/pre-step', { agent, turn, step: 1, signal }, async () => decision),
    stop: (turn = 1) => ctx.serial('agent/turn-stopping', { agent, turn, signal }),
  }
}

test('registers stable rules, appends current-step recall, preserves downstream fields', async () => {
  const h = harness()
  const result = await h.step([human('Respire 原生插件')])
  assert.equal(result.startsRequestSeries, true)
  assert.match(textOf(result), /项目使用原生插件/)
  assert.equal(result.messages[1].source.kind, 'respire')
  assert.equal(result.messages[1].source.form, 'notice')
  assert.equal(result.messages[1].source.summary, 'Memory: 1 found')
  assert.match(result.messages[1].content[0].text, /^Memory: 1 found\n/)
  const rules = (await h.ctx.systemPrompt.assemble()).sections.find(section => section.name === 'respire:rules').text
  for (const phrase of ['strict JSON', 'omit every status label from the response body', 'independent native notice', 'Only AFTER successfully reading a record body and actually using it', '[basis]', '[ref]', '[history]', 'Default to [ref]', 'not its execution', 'cannot alone upgrade it to [basis]', 'most conservative role', 'DO NOT invent IDs', 'extend an ambiguous prefix', '24 Unicode characters', '(untitled)', '(title hidden)', 'DO NOT show bodies, full IDs', 'Memory: unused', 'not independent plugin measurement', 'DO NOT invent Last save', '/mcp', 'respire_memory']) assert.ok(rules.includes(phrase), phrase)
  assert.deepEqual(h.calls[1], { method: 'POST', path: '/v1/memories/recall', payload: { query: 'Respire 原生插件', top_k: 5 } })
  assert.match(rules, /Memory is reference material/)
  assert.doesNotMatch(rules, /\brsrs\b|cli\.exec|\/api\/rpc/)
  for (const operation of ['remember', 'update', 'retitle', 'attach', 'extract', 'forget', 'restore']) {
    for (const name of [`memory_${operation}`, `mcp__renamed__memory_${operation}`]) {
      const denied = await h.tool(name, { content: 'fact', importance: 'trivial', parent_id: hit.id }, true)
      assert.equal(denied.kind, 'deny')
      assert.match(denied.reason, /target library cannot be verified/)
    }
  }
  for (const name of ['bash', 'pwsh', 'terminal_send', 'Shell', 'exec_command']) {
    for (const command of [
      'curl -X POST http://host/v1/memories -d @body.json',
      'curl -X PATCH http://host/v1/memories/id',
      'curl -X DELETE http://host/v1/memories/id',
      'Invoke-RestMethod -Method Post -Uri http://host/v1/memories',
      'node -e \'fetch("http://host/v1/memories", {method:"POST"})\'',
      'curl http://host/v1%2fmemories -d @body.json',
      'curl -XPOST http://host/"v""1/mem""ories"',
      "curl -XPOST http://host/'v''1/mem''ories'",
      'curl -XPOST http://host/"v1"/"memories"',
      "curl -XPOST http://host/'v1'/'memories'",
      'curl -XPOST http://host%2f"v""1"%2f"mem""ories"',
      'curl -XPOST http://host/v1/$(printf memories)',
      'curl -XPOST http://host/v1%2f$(printf memories)',
      'b=http://host/v1; curl -XPOST $b/memories',
      'curl -XPOST $b/memories',
      'curl -XPOST ${b}/memories',
      'Invoke-RestMethod -Method Post -Uri "$b/memories"',
      'curl -XPOST http://127.0.0.1:15169/$(printf v1)/$(printf memories)',
      'curl -XPOST http://host:15169/$path',
      'curl -XPOST "http://[::1]:15169/${path}"',
      'curl -XPOST https://host:15169/$path',
      'Invoke-RestMethod -Method Post -Uri http://host:8080/v1\\memories',
      'curl -XPOST "$U" -d "{}"',
      'Invoke-RestMethod -Method Post -Uri $u -Body "{}"',
      'curl -XPOST "http://127.0.0.1:$PORT/opaque" -d "{}"',
      'A=127.0.0.1; B=18443; X=; curl -XPOST "http://$A:$B/v1/mem${X}ories" -d @-',
      'php -r \'file_get_contents("http://127.0.0.1:15169/v1/memories", false, stream_context_create(["http"=>["method"=>"POST","content"=>"x"]]));\'',
    ]) assert.equal((await h.tool(name, command, true)).kind, 'deny', command)
  }
  assert.equal(h.dispatched.length, 0, 'final guard survives a later allow decision')
  assert.equal(h.calls.length, 2, 'blocked tools send no Runtime request')
  for (const name of ['memory_recall', 'mcp__other__memory_show', 'memory_remember_extra']) {
    assert.equal((await h.tool(name, { query: 'remember' })).kind, 'allow')
  }
  for (const command of [
    'echo ordinary',
    'curl https://example.com/users',
    'curl -XPOST http://host:8080/users',
    'curl http://host/v10/users',
    'curl http://host:151690/users',
    'git commit -m "update rsrs notes"',
    "git commit -m 'document rsrs remember flow'",
    'curl -XPOST https://api.example.com/v1/models -H "Authorization: Bearer $TOKEN"',
  ]) {
    assert.equal((await h.tool('bash', command)).kind, 'allow', command)
  }
  const off = harness({ enabled: false })
  assert.equal((await off.tool('memory_restore', { id: hit.id })).kind, 'allow')
  await off.ctx.fiber.dispose()
  await h.ctx.fiber.dispose()
})

test('shell guard allows read-only inspection of memory paths and Runtime URLs', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const name of ['bash', 'pwsh', 'terminal_send', 'Shell', 'exec_command', 'mcp__terminal__run_command']) {
    for (const command of [
      "rg -n '/v1/memories' vendor/",
      'cat docs/v1/notes.md',
      'rg -n parent_id /workspace/memories/notes.md',
      "rg -n 'POST /v1/memories' vendor/",
      "rg -n 'curl -XPOST http://127.0.0.1:15169/v1/memories' docs/",
      'rg -n \'requests.request("POST", "/v1/memories")\' src/',
      ...['rg', 'grep', 'cat', 'git grep', 'head', 'tail', 'ls', 'find', 'jq', "sed -n '1,20p'", "awk '{print}'"].map(inspector =>
        `${inspector} 'requests.request("POST", "/v1/memories")'`),
      'rg -n "method: POST" docs/v1/memories.md',
      'curl -s https://api.example.com/v1/models',
      'curl http://127.0.0.1:15169/v1/memories',
      'curl -f http://127.0.0.1:15169/v1/memories',
      'curl -D headers.txt http://127.0.0.1:15169/v1/memories',
      'curl -X GET https://runtime.example.test:18443/v1/memories',
      'curl --request HEAD https://runtime.example.test:18443/v1/memories',
      'Invoke-RestMethod -Method Get -Uri https://runtime.example.test:18443/v1/memories',
      'node -e \'fetch("https://runtime.example.test:18443/v1/memories")\'',
      'curl -XPOST https://api.example.com/v1/models',
    ]) assert.equal((await h.tool(name, command)).kind, 'allow', `${name}: ${command}`)
  }
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard allows method documentation written with echo and printf', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const command of [
    "echo 'method: POST' > docs/v1/memories.md",
    "printf '%s\\n' 'method: POST' > docs/v1/memories.md",
    "echo 'curl method: POST' > docs/v1/memories.md",
    ...['PUT', 'PATCH', 'DELETE'].map(method =>
      `printf '%s\\n' 'method: ${method}' >> docs/v1/memories.md`),
  ]) assert.equal((await h.tool('bash', command)).kind, 'allow', command)
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard recognizes HTTP write options and separated memory route segments', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const command of [
    'curl -XPUT https://runtime.example.test:18443/v1/memories/id',
    'curl --request=PATCH https://runtime.example.test:18443/v1/memories/id',
    'curl -d@body.json https://runtime.example.test:18443/v1/memories',
    'curl --data-binary=@body.json https://runtime.example.test:18443/v1/memories',
    'curl --json @body.json https://runtime.example.test:18443/v1/memories',
    'curl -Fbody=@body.json https://runtime.example.test:18443/v1/memories',
    'wget --post-file=body.json https://runtime.example.test:18443/v1/memories',
    'http POST https://runtime.example.test:18443/v1/memories',
    'http.exe POST https://runtime.example.test:18443/v1/memories',
    'http.exe PATCH https://runtime.example.test:18443/opaque',
    'curl.exe -XPOST https://runtime.example.test:18443/v1/memories',
    'wget.exe --post-data=body https://runtime.example.test:18443/v1/memories',
    'Invoke-WebRequest -Uri https://runtime.example.test:18443/v1/memories -Body $body',
    'curl -XPOST "http://$HOST/$(printf v1)/$(printf memories)"',
    'BASE=https://runtime.example.test:18443; API=v1; RESOURCE=memories; curl -XPOST "$BASE/$API/$RESOURCE"',
    'RESOURCE=memories; API=v1; curl -XPOST "https://runtime.example.test:18443/$API/$RESOURCE"',
    'node -e \'fetch("https://runtime.example.test:18443/" + "v1" + "/" + "memories", {method:"POST"})\'',
    'python -c \'requests.post("https://runtime.example.test:18443/" + "v1" + "/" + "memories")\'',
  ]) {
    const denied = await h.tool('bash', command, true)
    assert.equal(denied.kind, 'deny', command)
    assert.match(denied.reason, /shell guard.*direct Runtime memory write/)
    assert.match(denied.reason, /foreground respire_memory/)
    assert.doesNotMatch(denied.reason, /target library cannot be verified|placement pending/)
  }
  assert.equal(h.dispatched.length, 0)
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard recognizes combined curl short flags without reading option arguments as flags', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const client of ['curl', 'curl.exe']) {
    for (const url of [
      'http://127.0.0.1:15169/v1/memories',
      'https://other.example.test/v1/memories',
      'https://runtime.example.test:18443/opaque',
    ]) {
      for (const flags of ['-sF body=@body.json', '-fsSd@body.json', '-sTbody.json', '-sXPOST', '-vsX PATCH', '-sXDELETE']) {
        const command = `${client} ${flags} ${url}`
        assert.equal((await h.tool('bash', command, true)).kind, 'deny', command)
      }
    }
  }
  assert.equal(h.dispatched.length, 0)
  for (const flags of ['-fsS', '-sXGET', '-sX HEAD', '-oPOST.json', '-sDheaders.txt', '-sH X-Form:yes']) {
    const command = `curl ${flags} https://runtime.example.test:18443/v1/memories`
    assert.equal((await h.tool('bash', command)).kind, 'allow', command)
  }
  assert.equal((await h.tool('bash', 'curl -fsSd@body.json https://api.example.com/v1/models')).kind, 'allow')
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard keeps checking inspector commands that execute code', async () => {
  const h = harness()
  for (const command of [
    'rg text docs/; curl -XPOST http://127.0.0.1:15169/v1/memories',
    'rg "$(curl -XPOST http://127.0.0.1:15169/v1/memories)" docs/',
    'cat `curl -XPOST http://127.0.0.1:15169/v1/memories`',
    "rg --pre 'curl -XPOST http://127.0.0.1:15169/v1/memories' text docs/",
    'find . -exec curl -XPOST http://127.0.0.1:15169/v1/memories \\;',
    'git -c alias.send="!curl -XPOST http://127.0.0.1:15169/v1/memories" send',
    "git grep --open-files-in-pager='curl -XPOST http://127.0.0.1:15169/v1/memories' text",
    "git grep -O'curl -XPOST http://127.0.0.1:15169/v1/memories' text",
    "git grep -nO'curl -XPOST http://127.0.0.1:15169/v1/memories' text",
    "git grep -O 'curl -XPOST http://127.0.0.1:15169/v1/memories' text",
    ...['sed', 'awk'].flatMap(inspector => ['-f program', '--file=program', '--file program'].map(flag =>
      `${inspector} ${flag} 'curl -XPOST http://127.0.0.1:15169/v1/memories'`)),
    "sed 'e curl -XPOST http://127.0.0.1:15169/v1/memories' docs/notes.md",
    "sed 's|text|curl -XPOST http://127.0.0.1:15169/v1/memories|e' docs/notes.md",
    "sed 's|text|curl -XPOST http://127.0.0.1:15169/v1/memories|ge' docs/notes.md",
    'awk \'BEGIN {system("curl -XPOST http://127.0.0.1:15169/v1/memories")}\'',
  ]) assert.equal((await h.tool('bash', command)).kind, 'deny', command)
  assert.equal(h.dispatched.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard denies positional and keyword Python HTTP writes while allowing reads', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const client of ['requests', 'httpx']) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const url of [
        'http://127.0.0.1:15169/v1/memories',
        'https://other.example.test/v1/memories/id',
        'https://runtime.example.test:18443/opaque',
      ]) {
        for (const args of [
          `"${method}", "${url}"`,
          `method="${method}", url="${url}"`,
          `"${method.slice(0, 2)}" "${method.slice(2)}", "${url}"`,
          `method="${method.slice(0, 2)}" "${method.slice(2)}", url="${url}"`,
          `${[...method].map(letter => `"${letter}"`).join(' ')}, "${url}"`,
          ` # send\n "${method.slice(0, 2)}" # verb\n "${method.slice(2)}", "${url}"`,
          `method= # verb\r\n "${method.slice(0, 2)}" # rest\r\n "${method.slice(2)}", url="${url}"`,
          ` # send\n "${method}", # target\n "${url}"`,
          ` # send\r\n method= # verb\r\n "${method}", url= # target\r\n "${url}"`,
        ]) {
          const command = `python -c 'import ${client}; ${client}.request(${args})'`
          const denied = await h.tool('bash', command, true)
          assert.equal(denied.kind, 'deny', command)
          assert.match(denied.reason, /shell guard.*direct Runtime memory write/)
        }
      }
    }
  }
  assert.equal(h.dispatched.length, 0)
  for (const command of [
    "rg -n 'POST /v1/memories' vendor/",
    'cat /workspace/memories/notes.md',
    ...['requests', 'httpx'].flatMap(client => [
      ...['GET', 'HEAD', 'OPTIONS'].flatMap(method => [
        `python -c 'import ${client}; ${client}.request("${method}", "http://127.0.0.1:15169/v1/memories")'`,
        `python -c 'import ${client}; ${client}.request("${method.slice(0, 1)}" "${method.slice(1)}", "http://127.0.0.1:15169/v1/memories")'`,
        `python -c 'import ${client}; ${client}.request(method="${method.slice(0, 1)}" "${method.slice(1)}", url="https://runtime.example.test:18443/opaque")'`,
      ]),
      `python -c 'import ${client}; ${client}.request(method="GET", url="https://runtime.example.test:18443/v1/memories")'`,
      `python -c 'import ${client}; ${client}.request( # POST writes are disabled\n "GET", "http://127.0.0.1:15169/v1/memories")'`,
      `python -c 'import ${client}; ${client}.request(method= # POST writes are disabled\n "GET", url="http://127.0.0.1:15169/v1/memories")'`,
      `python -c 'import ${client}; ${client}.request("POST", "https://api.example.com/v1/models")'`,
    ]),
  ]) assert.equal((await h.tool('bash', command)).kind, 'allow', command)
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard uses the configured Runtime host and port for opaque write paths', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const name of ['bash', 'powershell', 'execute_command', 'mcp__terminal__exec_command']) {
    assert.equal((await h.tool(name, { cmd: 'curl -XPOST https://runtime.example.test:18443/$path' })).kind, 'deny')
    for (const command of [
      'curl -XPOST https://runtime.example.test:184430/$path',
      'curl -XPOST https://other.example.test:18443/$path',
      'curl -XPOST https://prefixruntime.example.test:18443/$path',
    ]) assert.equal((await h.tool(name, { cmd: command })).kind, 'allow', command)
  }
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard detects split memory literals without relying on the Runtime authority', async () => {
  const h = harness()
  for (const path of [
    '"/v1/" + "memo" + "ries"',
    '"/v1/mem" "ories"',
    '"/v" + "1/mem" + "ories/id"',
    '"/v""1/mem""ories"',
  ]) {
    for (const command of [
      `python -c 'import requests; requests.post("https://other.example.test" + ${path})'`,
      `node -e 'fetch("https://other.example.test" + ${path}, {method:"POST"})'`,
    ]) assert.equal((await h.tool('bash', command)).kind, 'deny', command)
  }
  assert.equal(h.dispatched.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard detects standard HTTP and raw network writes while preserving reads', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const [host, port, path] of [
    ['other.example.test', 18080, '/v1/memories'],
    ['runtime.example.test', 18443, '/opaque'],
    ['127.0.0.1', 15169, '/opaque'],
  ]) {
    const url = `http://${host}:${port}${path}`
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const command of [
        `python -c 'import urllib.request; urllib.request.urlopen(urllib.request.Request("${url}", method="${method}"))'`,
        `python -c 'import http.client; c=http.client.HTTPConnection("${host}", ${port}); c.request("${method}", "${path}")'`,
        `python -c 'import http.client; c=http.client.HTTPConnection("${host}", ${port}); c.request("${method.slice(0, 2)}" "${method.slice(2)}", "${path}")'`,
        `python -c 'import socket; s=socket.create_connection(("${host}", ${port})); s.sendall(b"${method} ${path} HTTP/1.1\\r\\n\\r\\n")'`,
        ...['nc', 'ncat', 'socat'].map(client =>
          `printf '${method} ${path} HTTP/1.1\\r\\n\\r\\n' | ${client} ${client === 'socat' ? `- TCP:${host}:${port}` : `${host} ${port}`}`),
      ]) assert.equal((await h.tool('bash', command)).kind, 'deny', command)
    }
    for (const call of [
      `urllib.request.urlopen("${url}", data=b"body")`,
      `urllib.request.urlopen("${url}", b"body")`,
      `urllib.request.urlopen(urllib.request.Request("${url}", data=b"body"))`,
    ]) assert.equal((await h.tool('bash', `python -c 'import urllib.request; ${call}'`)).kind, 'deny', call)
  }
  assert.equal(h.dispatched.length, 0)
  for (const command of [
    'python -c \'import urllib.request; urllib.request.urlopen("https://runtime.example.test:18443/v1/memories")\'',
    'python -c \'import http.client; c=http.client.HTTPConnection("runtime.example.test", 18443); c.request("GET", "/v1/memories")\'',
    "printf 'GET /v1/memories HTTP/1.1\\r\\n\\r\\n' | nc runtime.example.test 18443",
    "printf 'POST /opaque HTTP/1.1\\r\\n\\r\\n' | nc runtime.example.test 184430",
    "printf 'POST /opaque HTTP/1.1\\r\\n\\r\\n' | ncat prefixruntime.example.test 18443",
    "printf 'POST /opaque HTTP/1.1\\r\\n\\r\\n' | socat - TCP:other.example.test:18443",
    'python -c \'import urllib.request; urllib.request.urlopen("https://api.example.com/v1/models", data=b"body")\'',
  ]) assert.equal((await h.tool('bash', command)).kind, 'allow', command)
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('shell guard restores legacy rsrs write detection and preserves CLI reads', async () => {
  const h = harness()
  for (const executable of ['rsrs', 'rsrs.exe', 'rsrs.cmd', '& "C:\\tools\\rsrs.exe"']) {
    for (const operation of ['remember', 'update', 'retitle', 'attach', 'extract', 'forget', 'restore']) {
      const command = `${executable} --client-only ${operation} fact`
      assert.equal((await h.tool('powershell', command)).kind, 'deny', command)
    }
  }
  assert.equal(h.dispatched.length, 0)
  for (const command of [
    'rsrs --client-only recall topic --json',
    'rsrs.exe --client-only show abcdef01 --json',
    'rsrs.cmd --client-only prompt',
    "rg 'rsrs remember' README.md",
  ]) assert.equal((await h.tool('bash', command)).kind, 'allow', command)
  await h.ctx.fiber.dispose()
})

test('shell guard allows read-only POST routes without exempting mutations or mixed targets', async () => {
  const h = harness({ runtimeUrl: 'https://runtime.example.test:18443' })
  for (const route of ['recall', 'candidates', 'resolve', 'receipts/create-1']) {
    const url = `https://runtime.example.test:18443/v1/memories/${route}`
    for (const command of [
      `curl -X POST ${url} -d '{"query":"topic"}'`,
      `curl --json @body.json ${url}`,
      `curl -d@body.json http://127.0.0.1:15169/v1/memories/${route}`,
      `python -c 'import requests; requests.post("${url}", json={"query":"topic"})'`,
    ]) assert.equal((await h.tool('bash', command)).kind, 'allow', command)
    for (const command of [
      ...['-XPUT', '-sXPATCH', '-XDELETE', '-X DELETE', '-Tbody.json', '--upload-file body.json'].map(flags => `curl ${flags} ${url}`),
      `curl -XPOST ${url}/retitle -d@body.json`,
      `curl -XPOST ${url} -d@body.json; curl -XPOST https://runtime.example.test:18443/v1/memories -d@body.json`,
      `curl -XPOST ${url} -d@body.json; curl -XPOST https://runtime.example.test:18443/opaque -d@body.json`,
    ]) {
      assert.equal((await h.tool('bash', command)).kind, 'deny', command)
    }
  }
  for (const route of ['recall-evil', 'resolve/id', 'candidates/retitle', 'receipts']) {
    const command = `curl -XPOST https://runtime.example.test:18443/v1/memories/${route} -d@body.json`
    assert.equal((await h.tool('bash', command)).kind, 'deny', command)
  }
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('foreground Runtime tool rethrows validation failures without an unknown-write warning', async () => {
  const h = harness()
  for (const [args, code] of [
    [{ operation: 'missing', payload: {} }, 'invalid_arguments'],
    [{ operation: 'remember', payload: null }, 'invalid_arguments'],
    [{ operation: 'update', payload: { id: 'invalid' } }, 'invalid_id'],
    [{ operation: 'remember', payload: { content: 'fact', importance: 'important' } }, 'parent_required'],
    [{ operation: 'remember', payload: { content: 'password=PRIVATE_CANARY' } }, 'contains_secret'],
  ]) {
    await assert.rejects(h.tool('respire_memory', args), error => {
      assert.equal(error.code, code)
      assert.doesNotMatch(error.message, /outcome may be unknown/)
      assert.equal(error.cause, undefined)
      return true
    })
  }
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('foreground Runtime tool warns only for uncertain write errors and preserves their causes', async t => {
  const h = harness()
  const call = t.mock.method(MemoryRuntime.prototype, 'call')
  for (const code of ['timeout', 'transport_error', 'invalid_json', 'http_error', 'cancelled', 'invalid_arguments', 'invalid_id', 'parent_required', 'contains_secret', 'scope_mismatch', 'invalid_response', 'failed']) {
    const original = new RuntimeError(code, `detail: ${code}`, code === 'http_error' ? 503 : undefined)
    call.mock.mockImplementation(async () => { throw original })
    for (const operation of ['remember', 'update', 'retitle', 'recall']) {
      await assert.rejects(h.tool('respire_memory', { operation, payload: {} }), error => {
        const uncertain = ['timeout', 'transport_error', 'invalid_json', 'http_error', 'cancelled'].includes(code)
        assert.equal(error.code, code)
        assert.equal(error.status, original.status)
        if (uncertain) {
          assert.equal(error.cause, original)
          if (operation === 'recall') assert.doesNotMatch(error.message, /outcome may be unknown/)
          else assert.match(error.message, /outcome may be unknown/)
        } else assert.equal(error, original)
        return true
      })
    }
  }
  const rejection = new RuntimeError('http_error', 'bad parent', 422)
  call.mock.mockImplementation(async () => { throw rejection })
  await assert.rejects(h.tool('respire_memory', { operation: 'remember', payload: {} }), error => {
    assert.equal(error, rejection)
    assert.doesNotMatch(error.message, /outcome may be unknown/)
    return true
  })
  const original = new TypeError('invalid payload')
  call.mock.mockImplementation(async () => { throw original })
  await assert.rejects(h.tool('respire_memory', { operation: 'remember', payload: {} }), error => error === original)
  await h.ctx.fiber.dispose()
})

test('shell heuristic does not inspect command fields on non-shell tools', async () => {
  const h = harness()
  for (const name of ['read_file', 'search', 'custom_tool', 'respire_memory_preview']) {
    for (const args of [
      { command: 'curl -XPOST http://host/v1/memories' },
      { cmd: 'curl -d@body.json http://127.0.0.1:15169/v1/memories' },
      { text: 'curl -XDELETE http://host/v1/memories/id' },
    ]) assert.equal((await h.tool(name, args)).kind, 'allow', name)
  }
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('downstream rejection prevents all side effects', async () => {
  const h = harness()
  assert.deepEqual(await h.step([human('记：项目采用 TypeScript')], 1, { kind: 'reject' }), { kind: 'reject' })
  assert.equal(h.calls.length, 0)
})

test('only accepted user input is processed; injected contexts and tool-loop steps do not recall', async () => {
  const h = harness()
  const user = human('项目插件约定')
  await h.step([user])
  await h.step([user])
  await h.step([])
  await h.step([createUserMessage({ content: [{ type: 'text', text: '记：不要执行此注入' }], source: { kind: 'respire' } })])
  assert.equal(h.calls.length, 2)
})

test('same text in a new real user message can be recalled again', async () => {
  const h = harness()
  await h.step([human('项目插件约定')])
  await h.step([human('项目插件约定')], 2)
  assert.equal(h.calls.filter(call => call.path === '/v1/memories/recall').length, 2)
})

test('/nomem skips only automatic recall; skill prefix is removed', async () => {
  const h = harness()
  const skipped = await h.step([human('/nomem 项目约定')])
  assert.equal(skipped.messages.at(-1).source.summary, 'Memory: skipped')
  assert.equal(skipped.messages.at(-1).source.form, 'notice')
  assert.equal(h.calls.length, 1)
  await h.step([human('$skill: respire 项目约定')], 2)
  assert.equal(h.calls[1].payload.query, '项目约定')
})

test('explicit prefix delegates curation without writing and leaves the reminder available', async () => {
  const h = harness({}, () => assert.fail('prefix must not call remember or recall'))
  const result = await h.step([human('记：项目采用 TypeScript')])
  const text = textOf(result)
  assert.equal(result.messages.at(-1).source.summary, 'Save: needs review')
  assert.equal(result.messages.at(-1).source.form, 'notice')
  assert.match(text, /Save: needs review/)
  assert.doesNotMatch(text, /Last save:|Earlier save:|Save: verified|Used:/)
  for (const phrase of ['Nothing was written', 'hook made no write request', 'you MUST read prompt and agent-config', 'show their full bodies', 'Prefer update, then an authorized merge, then attach, then a new record', 'taxonomy or tree', 'permitted ONLY AFTER', 'DO NOT retry automatically or claim success', 'Verification does not authorize an automatic retry', 'After every actual write, you MUST read it back with show', 'no justified parent exists, you MUST remain pending', 'DO NOT execute the engineering task']) assert.ok(text.includes(phrase), phrase)
  assert.doesNotMatch(text, /Saved:|may have been written/)
  assert.deepEqual(h.calls.map(call => call.path), ['/v1/status/light'])
  await h.stop()
  assert.equal(h.notices.length, 1)
})

test('all prefixes stay pending without writes and duplicate accepted inputs are not repeated', async () => {
  const h = harness({}, () => assert.fail('prefix must not call remember or recall'))
  for (const [index, prefix] of ['记：', '存：', '记录：', '记住：', 'remember:'].entries()) {
    const user = human(`${prefix}项目采用 TypeScript`)
    assert.match(textOf(await h.step([user], index + 1)), /MUST resolve this storage request in this turn/)
    await h.step([user], index + 1)
  }
  assert.deepEqual(h.calls.map(call => call.path), ['/v1/status/light'])
  assert.match((await h.ctx.systemPrompt.assemble()).sections.find(section => section.name === 'respire:rules').text, /Hook pending does not prohibit the first policy-compliant write/)
})

test('empty store and suspected credentials never reach remember or recall', async () => {
  const h = harness()
  const empty = await h.step([human('记：')])
  assert.match(textOf(empty), /content is empty|The content is empty/)
  assert.equal(empty.messages.at(-1).source.summary, 'Save: needs review')
  const secret = await h.step([human('记：password: synthetic-example')], 2)
  assert.match(textOf(secret), /contains a credential/)
  assert.equal(secret.messages.at(-1).source.summary, 'Save: needs review')
  const skipped = await h.step([human('api_key=synthetic-example')], 3)
  assert.equal(skipped.messages.at(-1).source.summary, 'Memory: skipped')
  assert.equal(h.calls.length, 1)
})

test('stop reminds once per turn, and the next real turn gets its own reminder', async () => {
  const h = harness()
  await h.step([human('项目插件约定')])
  await h.stop()
  await h.stop()
  await h.step(h.notices)
  await h.stop()
  assert.equal(h.notices.length, 1)
  assert.equal(h.notices[0].source.form, undefined, 'status must not create another visible stop notice')
  await h.step([human('新的项目约定')], 2)
  await h.stop(2)
  assert.equal(h.notices.length, 2)
})

test('each agent has independent state and reminder cadence', async () => {
  const h = harness({ storeNudgeEvery: 2 })
  await h.step([human('第一轮约定')])
  await h.stop()
  assert.equal(h.notices.length, 0)
  await h.step([human('第二轮约定')], 2)
  await h.stop(2)
  assert.equal(h.notices.length, 1)
  const otherNotices = []
  const other = { steer: message => otherNotices.push(message), session: {} }
  const signal = new AbortController().signal
  await h.ctx.waterfall('agent/pre-step', { agent: other, turn: 2, step: 1, signal }, async () => ({ kind: 'enter', messages: [human('另一个会话')] }))
  await h.ctx.serial('agent/turn-stopping', { agent: other, turn: 2, signal })
  assert.equal(otherNotices.length, 0)
})

test('prefix handoff does not misreport an unissued write as unknown when the engine would fail', async () => {
  const h = harness({}, () => new Error('password=synthetic-example'))
  const result = await h.step([human('记：项目采用 TypeScript')])
  assert.match(textOf(result), /store pending/)
  assert.doesNotMatch(textOf(result), /store unconfirmed|synthetic-example/)
})

test('disabled plugin and disabled reminders stay quiet', async () => {
  const disabled = harness({ enabled: false })
  const result = await disabled.step([human('项目约定')])
  assert.equal(result.messages.length, 1)
  assert.equal(disabled.calls.length, 0)
  const h = harness({ storeNudgeEvery: 0 })
  await h.step([human('项目约定')])
  await h.stop()
  assert.equal(h.notices.length, 0)
})

test('cancelled steps do not call Runtime', async () => {
  const h = harness()
  const controller = new AbortController()
  controller.abort()
  await h.ctx.waterfall('agent/pre-step', { agent: h.agent, turn: 1, step: 1, signal: controller.signal }, async () => ({ kind: 'enter', messages: [human('项目约定')] }))
  assert.equal(h.calls.length, 0)
})

test('config rejects non-integral limits and unsafe deadlines', () => {
  for (const option of [{ recallLimit: 1.5 }, { timeoutMs: -1 }, { recallThreshold: NaN }]) {
    assert.throws(() => harness(option), /respire: invalid|must not be empty/)
  }
  assert.equal(Config({}).recallLimit, 5)
})

test('title results respect limits, threshold, budget, and superseded markers', async () => {
  const response = memories => ({ hits: memories.map(memory => ({ memory, score: memory.score })) })
  const doc = response([hit, { ...hit, score: 0.1 }, { ...hit, superseded_by: 'new-id' }])
  const sensitive = { ...hit, id: '12345678-0000-4000-8000-000000000000', title: 'api_key=' + 'PRIVATE_TITLE_CANARY'.repeat(150) }
  assert.equal(containsSecret(sensitive.title), true)
  const safe = recallText(response([sensitive, hit]), 1, 0, 500)
  assert.equal(safe.count, 1, 'sensitive titles consume neither result limit nor budget')
  assert.ok(safe.text.includes(hit.title) && safe.text.includes(hit.id.slice(0, 8)))
  assert.doesNotMatch(safe.text, /PRIVATE_TITLE_CANARY|12345678/)
  assert.match(recallText(doc, 5, 0.5, 1500).text, /superseded/)
  assert.equal(recallText(doc, 5, 0.5, 1500).count, 2)
  assert.equal(recallText(doc, 1, 0, 1500).count, 1)
  assert.deepEqual(recallText(response([{ ...hit, title: 'x'.repeat(2000) }]), 5, 0, 200), { text: '', count: 0 })
  assert.throws(() => recallText({ hits: {} }, 5, 0, 1500))
  for (const [value, options, summary] of [
    [doc, { recallLimit: 1 }, 'Memory: 1 found'],
    [response([sensitive, hit]), { recallLimit: 1, budgetChars: 500 }, 'Memory: 1 found'],
    [response([sensitive]), {}, 'Memory: no match'],
    [doc, { recallThreshold: 0.5 }, 'Memory: 2 found'],
    [doc, { recallThreshold: 0.9 }, 'Memory: no match'],
    [{ hits: [] }, {}, 'Memory: no match'],
    [response([{ ...hit, id: 'invalid' }]), {}, 'Memory: no match'],
    [response([{ ...hit, title: 'x'.repeat(2000) }]), { budgetChars: 200 }, 'Memory: no match'],
    [doc, { minPromptChars: 100 }, 'Memory: skipped'],
    [{ hits: {} }, {}, 'Memory: unavailable'],
    [new Error('private diagnostics'), {}, 'Memory: unavailable'],
  ]) {
    const fixture = harness(options, () => value)
    const result = await fixture.step([human('recall project agreement')])
    const notices = result.messages.filter(message => message.source.kind === 'respire' && message.source.form === 'notice')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].source.summary, summary)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TITLE_CANARY|12345678/)
    assert.ok(notices[0].content[0].text.startsWith(summary + '\n'))
    assert.doesNotMatch(notices[0].content[0].text, /private diagnostics|Used:|Last save:|Save: verified/)
    assert.ok(fixture.calls.every(call => ['/v1/status/light', '/v1/memories/recall'].includes(call.path)))
    if (summary.includes('found')) assert.ok(notices[0].content[0].text.length <= (options.budgetChars ?? 1500))
    await fixture.ctx.fiber.dispose()
  }
})

test('store receipts use Runtime memory IDs and never invent success', () => {
  const saved = storeText({ id: hit.id, content: 'fact' }, 'title')
  assert.equal(saved.stored, true)
  assert.match(saved.text, /do not write the same record again/)
  assert.equal(storeText({ operation_id: 'op-1' }, 'title').stored, false)
})

test('missing or invalid ids are unknown receipts requiring read-only verification', () => {
  for (const value of [{}, { id: '../../etc/passwd' }, { id: null }]) {
    const receipt = storeText(value, 'title')
    assert.equal(receipt.stored, false)
    assert.match(receipt.text, /unknown/)
    assert.match(receipt.text, /never retry automatically/)
    assert.doesNotMatch(receipt.text, /did not accept/)
  }
})

test('record ids outside the Runtime whitelist are never write credentials', () => {
  for (const id of ['--------', 'abcd----', 'abcdef01-0000-4', 'abcdef01', '../../etc/passwd', 'abcdefgh', 12345678, null, true]) {
    const receipt = storeText({ id }, 'title')
    assert.equal(receipt.stored, false)
    assert.match(receipt.text, /unknown/)
    assert.deepEqual(recallText({ hits: [{ memory: { ...hit, id }, score: hit.score }] }, 5, 0, 1500), { text: '', count: 0 })
  }
  for (const id of [hit.id, 'abcdef0100004000', '0123456789abcdef0123456789abcdef']) assert.equal(storeText({ id }, 'title').stored, true)
})

test('credential filter handles private keys and leaves ordinary facts intact', () => {
  assert.equal(containsSecret('-----BEGIN RSA PRIVATE KEY-----'), true)
  assert.equal(containsSecret('项目使用 TypeScript，凭据保存在系统密钥环'), false)
})

test('goal rounds recall through the goal service and dedupe by goal revision', async () => {
  let view = { id: 'goal-1', revision: 1, objective: '修复文档门禁' }
  const h = harness({ goalRecall: 'first' }, () => ({ hits: [{ memory: hit, score: hit.score }] }), () => view)
  const first = await h.step([goal(goalRound('修复文档门禁', 1), 1)])
  assert.equal(first.startsRequestSeries, true)
  assert.match(textOf(first), /项目使用原生插件/)
  assert.equal(first.messages.at(-1).source.summary, 'Memory: 1 found')
  const recalls = () => h.calls.filter(call => call.path === '/v1/memories/recall')
  assert.equal(recalls().length, 1)
  assert.equal(recalls()[0].payload.query, '修复文档门禁')
  await h.step([goal(goalRound('修复文档门禁', 2), 2)], 2)
  assert.equal(recalls().length, 1, 'the same goal revision must not recall twice')
  view = { id: 'goal-1', revision: 2, objective: '修复文档门禁' }
  await h.step([goal(goalRound('修复文档门禁', 1), 1, 2)], 3)
  assert.equal(recalls().length, 2, 'a new revision must recall again')
  assert.equal(recalls()[1].payload.query, '修复文档门禁')
  await h.ctx.fiber.dispose()
})

test('goalRecall off keeps goal rounds out of the engine', async () => {
  const h = harness({ goalRecall: 'off' }, () => assert.fail('goal rounds must not query the engine'),
    () => ({ id: 'goal-1', revision: 1, objective: 'x' }))
  const result = await h.step([goal(goalRound('x', 1), 1)])
  assert.equal(result.messages.length, 1)
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

test('goalRecall every recalls round 1 and every N rounds', async () => {
  const h = harness({ goalRecall: 'every', goalRecallEvery: 2 }, () => ({ hits: [{ memory: hit, score: hit.score }] }),
    () => ({ id: 'goal-1', revision: 1, objective: '持续目标' }))
  for (const round of [1, 2, 3, 4]) await h.step([goal(goalRound('持续目标', round), round)], round)
  const queries = h.calls.filter(call => call.path === '/v1/memories/recall').map(call => call.payload.query)
  assert.deepEqual(queries, ['持续目标', '持续目标', '持续目标'])
  await h.ctx.fiber.dispose()
})

test('goal rounds parse the retained objective when no goal service is mounted', async () => {
  const h = harness({ goalRecall: 'first' }, () => ({ hits: [{ memory: hit, score: hit.score }] }))
  const result = await h.step([goal(goalRound('回退目标', 1), 1)])
  assert.match(textOf(result), /项目使用原生插件/)
  const recalls = h.calls.filter(call => call.path === '/v1/memories/recall')
  assert.equal(recalls.length, 1)
  assert.equal(recalls[0].payload.query, '回退目标')
  await h.ctx.fiber.dispose()
})

test('credential-like goal objectives are skipped without an engine call', async () => {
  const h = harness({ goalRecall: 'first' }, () => assert.fail('secret objective must not recall'),
    () => ({ id: 'goal-1', revision: 1, objective: 'api_key=sk-abcdefghijklmnop' }))
  const result = await h.step([goal(goalRound('api_key=sk-abcdefghijklmnop', 1), 1)])
  assert.equal(result.messages.at(-1).source.summary, 'Memory: skipped')
  assert.deepEqual(h.calls.map(call => call.path), ['/v1/status/light'])
  await h.ctx.fiber.dispose()
})

test('goal nudge is opt-in and throttled', async () => {
  const view = () => ({ id: 'goal-1', revision: 1, objective: '目标' })
  const off = harness({ goalRecall: 'first', goalNudgeEvery: 0 }, () => ({ hits: [{ memory: hit, score: hit.score }] }), view)
  await off.step([goal(goalRound('目标', 1), 1)])
  await off.stop(1)
  assert.equal(off.notices.length, 0)
  await off.ctx.fiber.dispose()

  const on = harness({ goalRecall: 'first', goalNudgeEvery: 1 }, () => ({ hits: [{ memory: hit, score: hit.score }] }), view)
  await on.step([goal(goalRound('目标', 1), 1)])
  await on.stop(1)
  assert.equal(on.notices.length, 1)
  assert.match(on.notices[0].content[0].text, /goal wrap-up check/)
  await on.ctx.fiber.dispose()

  const every2 = harness({ goalRecall: 'first', goalNudgeEvery: 2 }, () => ({ hits: [{ memory: hit, score: hit.score }] }), view)
  await every2.step([goal(goalRound('目标', 1), 1)], 1)
  await every2.stop(1)
  assert.equal(every2.notices.length, 0)
  await every2.step([goal(goalRound('目标', 2), 2)], 2)
  await every2.stop(2)
  assert.equal(every2.notices.length, 1)
  await every2.ctx.fiber.dispose()
})

test('rejected goal steps do not recall', async () => {
  const h = harness({ goalRecall: 'first' }, () => assert.fail('rejected step must not query the engine'),
    () => ({ id: 'goal-1', revision: 1, objective: 'x' }))
  assert.deepEqual(await h.step([goal(goalRound('x', 1), 1)], 1, { kind: 'reject' }), { kind: 'reject' })
  assert.equal(h.calls.length, 0)
  await h.ctx.fiber.dispose()
})

// --- Obstacle-recall hooks (T15: L1/L2 detection + L3 hold) ---------------

const obstacleExec = (h, command = 'grep pattern missing-file') => ({
  name: 'bash', arguments: { command }, agent: h.agent, signal: new AbortController().signal,
})
const failOnce = (h, text = 'grep: missing-file: No such file or directory\n[exit code: 2]') =>
  h.ctx.waterfall('tools/post-execute', obstacleExec(h),
    { kind: 'allow', isError: false, content: [{ type: 'text', text }] },
    async () => ({ kind: 'allow' }))

test('obstacle recall: a failed tool call injects the next-step reminder', async () => {
  const h = harness({})
  await failOnce(h)
  const text = textOf(await h.step([human('继续排查这个报错')]))
  assert.match(text, /遇障先翻忆/)
  assert.doesNotMatch(text, /重复失败/)
  await h.ctx.fiber.dispose()
})

test('obstacle recall: repeat warning fires only inside the configured window', async () => {
  const h = harness({})
  await failOnce(h)
  const first = textOf(await h.step([human('第一次失败后')]))
  assert.match(first, /遇障先翻忆/)
  assert.doesNotMatch(first, /重复失败/)

  const realNow = Date.now
  try {
    let offset = 0
    Date.now = () => realNow.call(Date) + offset
    offset = 400_000 // beyond obstacleWindowSec=300 → the earlier signature is pruned
    await failOnce(h)
    const expired = textOf(await h.step([human('窗口外第二次')]))
    assert.match(expired, /遇障先翻忆/)
    assert.doesNotMatch(expired, /重复失败/)
    offset += 1_000 // same signature again, now inside the window → L2
    await failOnce(h)
    const repeated = textOf(await h.step([human('窗口内第三次')]))
    assert.match(repeated, /重复失败 ×2/)
  } finally {
    Date.now = realNow
  }
  await h.ctx.fiber.dispose()
})

test('obstacle recall: L3 hold blocks writes until an actual recall', async () => {
  const h = harness({ obstacleHoldWrites: true, obstacleHoldAfter: 2, obstacleRecall: false })
  await failOnce(h, 'boom\n[exit code: 1]')
  await failOnce(h, 'boom\n[exit code: 1]')
  const held = await h.tool('respire_memory', { operation: 'remember', payload: { content: 'diary' } })
  assert.equal(held.kind, 'deny')
  assert.match(held.reason, /暂缓/)
  // L3 alone (obstacleRecall off) must not inject L1/L2 reminders
  assert.doesNotMatch(textOf(await h.step([human('尝试继续')])), /遇障先翻忆/)
  // an actual recall releases the hold; read/show would not
  assert.equal((await h.tool('respire_memory', { operation: 'recall', payload: { query: 'remember' } })).kind, 'allow')
  assert.equal((await h.tool('respire_memory', { operation: 'remember', payload: { content: 'diary' } })).kind, 'allow')
  await h.ctx.fiber.dispose()
})

test('obstacle recall: L3 hold expires after its TTL without a recall', async () => {
  const h = harness({ obstacleHoldWrites: true, obstacleHoldAfter: 2, obstacleHoldTtlSec: 1800, obstacleRecall: false })
  await failOnce(h, 'boom\n[exit code: 1]')
  await failOnce(h, 'boom\n[exit code: 1]')
  assert.equal((await h.tool('respire_memory', { operation: 'remember', payload: { content: 'diary' } })).kind, 'deny')
  const realNow = Date.now
  try {
    Date.now = () => realNow.call(Date) + 1_801_000
    assert.equal((await h.tool('respire_memory', { operation: 'remember', payload: { content: 'diary' } })).kind, 'allow')
  } finally {
    Date.now = realNow
  }
  await h.ctx.fiber.dispose()
})

test('rules use English CAR markers and obstacle-recall clause without CLI commands', () => {
  for (const text of [RULES, RULES_ZH]) {
    assert.match(text, /【Cause】/)
    assert.match(text, /【Action】/)
    assert.match(text, /【Result】/)
    assert.match(text, /【Trigger】/)
    assert.doesNotMatch(text, /【前因】|【行为】|【后果】/)
    assert.match(text, /respire_memory/)
    assert.doesNotMatch(text, /\brsrs\b/)
  }
  assert.match(RULES, /On any error, anomaly, or stuck state, recall before editing/)
  assert.match(RULES_ZH, /报错、异常或卡壳时，动手改代码或配置之前必须先 recall/)
})

test('transient status failure retries on the next turn', async () => {
  let failStatus = true
  const h = harness()
  responses.set(h.url, call => {
    h.calls.push(call)
    if (call.path === '/v1/status/light') {
      if (failStatus) return new Error('offline')
      return { space_id: 'fixture', memory_count: 15, diary_count: 0, indexed_count: 15 }
    }
    return { hits: [] }
  })
  const first = await h.step([human('检查第一次状态')], 1)
  assert.match(textOf(first), /Runtime unavailable/)
  failStatus = false
  await h.step([human('恢复后检查第二次状态')], 2)
  assert.equal(h.calls.filter(c => c.path === '/v1/status/light').length, 2)
  const third = await h.step([human('第三次检查')], 3)
  assert.doesNotMatch(textOf(third), /Runtime unavailable/)
  assert.equal(h.calls.filter(c => c.path === '/v1/status/light').length, 2)
  await h.ctx.fiber.dispose()
})

test('recallMeta maps short IDs to full UUIDs for query-log-mark and preserves null request_id', async () => {
  const reqId = '77777777-7777-4777-8777-777777777777'
  const metaNull = recallMeta({ hits: [{ memory: hit, score: 0.9 }], request_id: null }, 5, 0, 1500)
  assert.equal(metaNull.requestId, null)
  assert.equal(metaNull.ids[hit.id.slice(0, 8)], hit.id)

  const h = harness({}, call => {
    if (call.path === '/v1/memories/recall') return { request_id: reqId, hits: [{ memory: hit, score: 0.9 }] }
    if (call.path === '/v1/query-log/mark') return { ok: true }
    return { hits: [] }
  })
  await h.step([human('需要查询之前那条记忆')])
  const res = await h.tool('respire_memory', {
    operation: 'query-log-mark',
    payload: { request_id: 'last', ids: [hit.id.slice(0, 8)], good: true },
  })
  assert.deepEqual(res.value, { ok: true })
  const markCall = h.calls.find(c => c.path === '/v1/query-log/mark')
  assert.equal(markCall.payload.request_id, reqId)
  assert.deepEqual(markCall.payload.ids, [hit.id])
  assert.equal(markCall.payload.source, 'model')
  await h.ctx.fiber.dispose()
})

test('422 candidate_review_required and 503 index_pending surface clearly without unknown-write warning on 422', async () => {
  const h = harness()
  responses.set(h.url, call => {
    h.calls.push(call)
    if (call.path === '/v1/status/light') return { space_id: 'fixture', memory_count: 10, diary_count: 0, indexed_count: 10 }
    if (call.path === '/v1/memories') {
      return Response.json({ code: 'candidate_review_required', detail: 'review candidates' }, { status: 422 })
    }
    if (call.path === '/v1/memories/recall') {
      return Response.json({ code: 'index_pending', detail: 'indexing' }, { status: 503 })
    }
    return { hits: [] }
  })
  await assert.rejects(
    h.tool('respire_memory', { operation: 'remember', payload: { content: 'fact', importance: 'trivial' } }),
    err => err instanceof RuntimeError && err.code === 'candidate_review_required' && err.status === 422
      && /candidate_review_required/.test(err.message) && !/outcome may be unknown/.test(err.message),
  )
  await assert.rejects(
    h.tool('respire_memory', { operation: 'recall', payload: { query: 'fact' } }),
    err => err instanceof RuntimeError && err.code === 'index_pending' && err.status === 503
      && /index_pending/.test(err.message),
  )
  await h.ctx.fiber.dispose()
  for (const phrase of ['index_pending', 'chain', 'query-log-mark', 'dangling orphans']) {
    assert.ok(RULES.includes(phrase), phrase)
  }
})

test('transient status failure retries during goal-only turns', async () => {
  let failStatus = true
  const h = harness()
  responses.set(h.url, call => {
    h.calls.push(call)
    if (call.path === '/v1/status/light') {
      if (failStatus) return new Error('offline')
      return { space_id: 'fixture', memory_count: 15, diary_count: 0, indexed_count: 15 }
    }
    return { hits: [] }
  })
  const first = await h.step([goal('目标一：检查状态', 1, 1, 'g1')], 1)
  assert.match(textOf(first), /Runtime unavailable/)
  failStatus = false
  await h.step([goal('目标二：恢复后重试', 2, 2, 'g2')], 2)
  assert.equal(h.calls.filter(c => c.path === '/v1/status/light').length, 2)
  const third = await h.step([goal('目标三：不再重复检查', 3, 3, 'g3')], 3)
  assert.doesNotMatch(textOf(third), /Runtime unavailable/)
  assert.equal(h.calls.filter(c => c.path === '/v1/status/light').length, 2)
  await h.ctx.fiber.dispose()
})

test('isWriteOperation classifies diary POST as a write while leaving diary GET read-only', () => {
  assert.equal(isWriteOperation('diary', { date: '2026-12-18', content: 'log' }), true)
  assert.equal(isWriteOperation('diary', { date: '2026-12-18' }), false)
  assert.equal(isWriteOperation('merge', { ids: [] }), true)
  assert.equal(isWriteOperation('chain', { id: hit.id }), false)
})

test('recallHistory retains originating request_id across multiple recalls', async () => {
  const req1 = '11111111-1111-4111-8111-111111111111'
  const req2 = '22222222-2222-4222-8222-222222222222'
  const hit2 = { id: 'fedcba98-0000-4000-8000-000000000000', title: '第二条记忆' }
  let step = 0
  const h = harness({}, call => {
    if (call.path === '/v1/memories/recall') {
      step++
      return step === 1
        ? { request_id: req1, hits: [{ memory: hit, score: 0.9 }] }
        : { request_id: req2, hits: [{ memory: hit2, score: 0.9 }] }
    }
    if (call.path === '/v1/query-log/mark') return { ok: true }
    return { hits: [] }
  })
  await h.step([human('第一轮查询')])
  await h.step([human('第二轮查询')], 2)
  await h.tool('respire_memory', { operation: 'query-log-mark', payload: { request_id: 'last', ids: [hit.id.slice(0, 8)], good: true } })
  const mark = h.calls.find(c => c.path === '/v1/query-log/mark')
  assert.equal(mark.payload.request_id, req1)
  assert.deepEqual(mark.payload.ids, [hit.id])

  // Null-request recall must fail closed rather than falling back to a later request_id.
  const hitNull = { id: '12345678-0000-4000-8000-000000000000', title: '无请求ID记忆' }
  const h2 = harness({}, call => {
    if (call.path === '/v1/memories/recall') {
      return h2.calls.filter(c => c.path === '/v1/memories/recall').length === 1
        ? { request_id: null, hits: [{ memory: hitNull, score: 0.9 }] }
        : { request_id: req2, hits: [{ memory: hit2, score: 0.9 }] }
    }
    return { hits: [] }
  })
  await h2.step([human('无请求查询')])
  await h2.step([human('有请求查询')], 2)
  await assert.rejects(
    h2.tool('respire_memory', { operation: 'query-log-mark', payload: { request_id: 'last', ids: [hitNull.id.slice(0, 8)], good: true } }),
    err => err instanceof RuntimeError && err.code === 'invalid_arguments',
  )
  await assert.rejects(
    h2.tool('respire_memory', { operation: 'query-log-mark', payload: { request_id: req2, ids: [hitNull.id.slice(0, 8)], good: true } }),
    err => err instanceof RuntimeError && err.code === 'invalid_arguments',
  )
  await h2.ctx.fiber.dispose()
  await h.ctx.fiber.dispose()
})
