import { createServer } from 'node:http'
import { once } from 'node:events'

export async function runtimeFixture(t, answer = () => ({ body: {} })) {
  const calls = []
  const health = { status: 'ready', instance_id: 'fixture-runtime', account_id: 'fixture-account', generation: 1, capabilities: [] }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    const call = { method: req.method, path: req.url, authorization: req.headers.authorization, body: text ? JSON.parse(text) : undefined }
    calls.push(call)
    const reply = req.url === '/v1/health' ? { body: health } : await answer(call)
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
    res.end(reply.raw ?? JSON.stringify(reply.body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  return { url: `http://127.0.0.1:${server.address().port}`, health, calls }
}
