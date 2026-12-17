import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import z from '@deepseek-ai/schemastery'
import { containsSecret, MCP_WRITE_DENIAL, SHELL_WRITE_DENIAL, shellTool, memoryToolWrite, memoryWrite, recallMeta, record, RULES, RULES_ZH, SKILL_PREFIX, SKIP_PREFIX, STORE_PREFIX, STORE_GUIDANCE, storeText } from './memory.js'
import { isWriteOperation, MemoryRuntime, OPERATIONS, WRITE_OPERATIONS } from './runtime.js'
import { RuntimeError } from '../vendor/respire-runtime-client.mjs'
import type { Json } from '../vendor/respire-runtime-client.mjs'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    respire: { kind: 'respire' } & ContextFormed
  }
}

export const name = 'respire'
export const inject = ['agents', 'systemPrompt', 'tools']

export type GoalRecall = 'off' | 'first' | 'every'

export type RulesLocale = 'en' | 'zh' | 'bilingual'

export interface Config {
  enabled?: boolean
  runtimeUrl?: string
  runtimeToken?: string
  runtimeDataDir?: string
  recallLimit?: number
  recallThreshold?: number
  budgetChars?: number
  minPromptChars?: number
  storeNudgeEvery?: number
  goalRecall?: GoalRecall
  goalRecallEvery?: number
  goalNudgeEvery?: number
  rulesLocale?: RulesLocale
  timeoutMs?: number
  obstacleRecall?: boolean
  obstacleWindowSec?: number
  obstacleRepeat?: number
  obstacleHoldWrites?: boolean
  obstacleHoldAfter?: number
  obstacleHoldTtlSec?: number
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  runtimeUrl: z.string(),
  runtimeToken: z.string(),
  runtimeDataDir: z.string(),
  recallLimit: z.number().default(5),
  recallThreshold: z.number().default(0),
  budgetChars: z.number().default(1500),
  minPromptChars: z.number().default(2),
  storeNudgeEvery: z.number().default(1),
  goalRecall: z.union([z.const('off'), z.const('first'), z.const('every')]).default('first'),
  goalRecallEvery: z.number().default(1),
  goalNudgeEvery: z.number().default(0),
  rulesLocale: z.union([z.const('en'), z.const('zh'), z.const('bilingual')]).default('en'),
  timeoutMs: z.number().default(20000),
  obstacleRecall: z.boolean().default(true),
  obstacleWindowSec: z.number().default(300),
  obstacleRepeat: z.number().default(2),
  obstacleHoldWrites: z.boolean().default(false),
  obstacleHoldAfter: z.number().default(3),
  obstacleHoldTtlSec: z.number().default(1800),
})

interface GoalMessageSource {
  kind: 'goal'
  goalId: string
  revision: number
  round: number
}

interface GoalViewLike {
  id: string
  revision: number
  objective: string
}

interface TurnState {
  turn: number
  processed: Set<string>
  hadUser: boolean
  hadGoal: boolean
  goalRound: number
  goalNudged: boolean
  reminded: boolean
}

interface ObstacleState {
  recent: { sig: string, at: number }[]
  pending?: { level: 1 | 2, text: string }
  consecutive: number
  holdSince?: number
}

interface RecallEntry {
  fullId: string
  requestId: string | null
}

interface RecallHistory {
  lastRequestId: string | null
  byShort: Map<string, RecallEntry>
  byFull: Map<string, string | null>
}

interface AgentState {
  checked: boolean
  ready: boolean
  rounds: number
  goalKey?: string
  statusFailedTurn?: unknown
  hasStatusFailedTurn?: boolean
  turn?: TurnState
  obstacle?: ObstacleState
  recallHistory?: RecallHistory
}

function recordRecallHistory(state: AgentState, meta: { requestId: string | null, ids: Record<string, string> }): void {
  const history = state.recallHistory ??= { lastRequestId: null, byShort: new Map(), byFull: new Map() }
  history.lastRequestId = meta.requestId
  for (const [shortId, fullId] of Object.entries(meta.ids)) {
    history.byShort.set(shortId, { fullId, requestId: meta.requestId })
    history.byFull.set(fullId, meta.requestId)
    if (history.byShort.size > 200) {
      const oldest = history.byShort.keys().next().value
      if (oldest !== undefined) history.byShort.delete(oldest)
    }
    if (history.byFull.size > 200) {
      const oldest = history.byFull.keys().next().value
      if (oldest !== undefined) history.byFull.delete(oldest)
    }
  }
}

function resolveMarkPayload(state: AgentState, payload: Record<string, unknown>): Record<string, unknown> {
  const history = state.recallHistory
  if (!history) return payload
  const next = { ...payload }
  const matchedRequestIds = new Set<string>()
  let matchedNullRequest = false
  if (Array.isArray(next.ids)) {
    next.ids = next.ids.map(item => {
      if (typeof item !== 'string') return item
      const entry = history.byShort.get(item)
      if (entry) {
        if (entry.requestId) matchedRequestIds.add(entry.requestId)
        else matchedNullRequest = true
        return entry.fullId
      }
      if (history.byFull.has(item)) {
        const req = history.byFull.get(item)
        if (req) matchedRequestIds.add(req)
        else matchedNullRequest = true
      }
      return item
    })
  }
  if (matchedNullRequest) {
    throw new RuntimeError('invalid_arguments', 'Cannot submit query-log-mark when originating recall request_id is null')
  }
  if (matchedRequestIds.size > 1) {
    throw new RuntimeError('invalid_arguments', 'Supply explicit request_id when marking memories from multiple recalls')
  }
  if (next.request_id === undefined || next.request_id === 'last' || next.request_id === 'current') {
    const resolvedReq = matchedRequestIds.size === 1 ? [...matchedRequestIds][0] : history.lastRequestId
    if (resolvedReq) next.request_id = resolvedReq
  } else if (matchedRequestIds.size === 1 && !matchedRequestIds.has(String(next.request_id))) {
    throw new RuntimeError('invalid_arguments', 'Explicit request_id does not match the originating recall request_id')
  }
  return next
}

function contextMessage(text: string, summary?: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text: summary ? `${summary}\n${text}` : text }],
    source: summary ? { kind: 'respire', form: 'notice', summary } : { kind: 'respire' } })
}

function messageText(message: UserMessage): string {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
}

// Obstacle-recall hard mechanism: classify one completed tool outcome as a failure.
// Denied calls reach tools/post-execute too (the harness routes a pre-execute deny
// through the same pipeline), throwing tools set isError, and bash reports a non-zero
// exit only as an `[exit code: N]` marker in its content — never as isError.
function obstacleFailure(result: unknown, downstream: unknown): { text: string, deny: boolean } | undefined {
  const textOf = (shape: Record<string, unknown>): string => {
    const reason = [shape.reason, shape.feedback, shape.message]
      .find(value => typeof value === 'string' && value) as string | undefined
    if (reason) return reason
    if (!Array.isArray(shape.content)) return ''
    return shape.content.flatMap(block => {
      const entry = record(block)
      return entry && entry.type === 'text' && typeof entry.text === 'string' ? [entry.text] : []
    }).join('\n')
  }
  for (const candidate of [result, downstream]) {
    const shape = record(candidate)
    if (!shape) continue
    const kind = typeof shape.kind === 'string' ? shape.kind : ''
    const deny = kind === 'deny' || kind === 'block'
    const failed = deny || kind === 'error' || kind === 'aborted' || shape.isError === true
    const text = textOf(shape)
    if (failed && text) return { text, deny }
    if (/\[exit code: [1-9]\d*\]/.test(text)) return { text, deny: false }
  }
  return undefined
}

// Denials key on the memory operation; shell failures include the command and exit marker.
function obstacleSignature(exec: MemoryExecution, failure: { text: string, deny: boolean }, command: unknown): string {
  const first = obstacleFirstLine(failure.text)
  if (exec.name === 'respire_memory') command = record(exec.arguments)?.operation
  if (failure.deny) {
    const operation = exec.name === 'respire_memory' ? command : typeof command === 'string'
      ? command.match(/\b(remember|update|recall|show|tree|taxonomy)\b/)?.[0] : undefined
    return `${exec.name}|memory ${operation ?? 'write'}|${first.slice(0, 160)}`
  }
  const hint = (typeof command === 'string' ? command : '').replace(/\s+/g, ' ').trim().slice(0, 80)
  return `${exec.name}|${hint}|${first.match(/\[exit code: [1-9]\d*\]/)?.[0] ?? first.slice(0, 120)}`
}

function obstacleFirstLine(text: string): string {
  return text.split('\n').map(line => line.trim()).find(line => line) ?? ''
}

function obstacleNotice(name: string, failure: string): string {
  return `【respire · 遇障先翻忆】上一轮工具调用失败（${name}：${obstacleFirstLine(failure).slice(0, 160)}）。在改代码、改配置或重试之前，你必须先 recall（2–3 组词，三组皆空方算无记忆）：
  1) respire_memory {operation: "recall", payload: {query: "<组件+症状>"}}
  2) respire_memory {operation: "recall", payload: {query: "<报错原文片段>"}}
  3) respire_memory {operation: "recall", payload: {query: "<环境名>"}}
命中则循既证之法，弃法须陈三；未命中先读现场、立假设、最小步验证，禁无假设连试，两试无进展即停手，三试受阻须三件齐备（卡点＋已试诸法＋当前假设）。`
}

function obstacleRepeatNotice(count: number, windowSec: number, failure: string): string {
  return `【respire · 遇障先翻忆 · 重复失败 ×${count}】同一错误签名在 ${windowSec} 秒内出现第 ${count} 次：
"${failure.slice(0, 300)}"
这极可能是已有记忆覆盖的坑：禁止同法继续重试。先执行
  respire_memory {operation: "recall", payload: {query: "<报错原文片段>"}}
再按命中记录行动；三组关键词皆空则按受阻三件（卡点＋已试诸法＋当前假设）回报，不得空手抛问。`
}

function goalSource(message: UserMessage): GoalMessageSource | undefined {
  const source = message.source as unknown as Record<string, unknown>
  if (source.kind !== 'goal') return
  const { goalId, revision, round } = source
  if (typeof goalId !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision)
    || typeof round !== 'number' || !Number.isSafeInteger(round) || round <= 0) return
  return { kind: 'goal', goalId, revision, round }
}

function goalKeyOf(source: GoalMessageSource): string {
  return `${source.goalId}:${source.revision}`
}

function goalObjectiveText(text: string): string | undefined {
  const match = /<goal_round>\s*Objective:\s*("(?:[^"\\]|\\.)*")/.exec(text)
  const quoted = match?.[1]
  if (!quoted) return
  try {
    const value: unknown = JSON.parse(quoted)
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  } catch { return }
}

function goalQuery(ctx: Context, agent: Agent, source: GoalMessageSource, text: string): string | undefined {
  try {
    const goals = (ctx as unknown as { get?: (name: string) => unknown }).get?.('goals') as
      { get?: (agent: Agent) => GoalViewLike | undefined } | undefined
    const view = goals?.get?.(agent)
    if (view && view.id === source.goalId && view.revision === source.revision
      && typeof view.objective === 'string' && view.objective.trim()) return view.objective.trim()
  } catch { /* optional goal service: fall back to the retained prompt text */ }
  return goalObjectiveText(text) ?? (text || undefined)
}

function shouldRecallGoal(state: AgentState, source: GoalMessageSource, goalRecall: GoalRecall, every: number): boolean {
  if (goalRecall === 'off') return false
  if (goalRecall === 'first') return state.goalKey !== goalKeyOf(source)
  return source.round === 1 || source.round % every === 0
}

// Structural tools contract keeps the existing host dependency versions unchanged.
interface MemoryExecution { name: string, arguments: unknown, agent?: Agent, signal: AbortSignal }
interface ToolDecision { kind: string, reason?: string, [key: string]: unknown }
interface ToolsContext {
  tools: {
    guard(check: (exec: MemoryExecution) => string | undefined): unknown
    register(definition: {
      name: string, description: string, parameters: unknown,
      output: { schema: unknown, render(args: unknown, value: Json): { type: 'text', text: string }[] },
      execute(args: unknown, exec: MemoryExecution): Promise<Json>,
    }): () => void
  }
  on(event: 'tools/pre-execute', listener: (exec: MemoryExecution, next: () => Promise<ToolDecision>) => Promise<ToolDecision>): unknown
  on(event: 'tools/post-execute', listener: (exec: MemoryExecution, result: unknown, next: () => Promise<ToolDecision>) => Promise<ToolDecision>): unknown
}

export function apply(ctx: Context, options: Config = {}): void {
  const config = { enabled: true, recallLimit: 5, recallThreshold: 0,
    budgetChars: 1500, minPromptChars: 2, storeNudgeEvery: 1, goalRecall: 'first' as GoalRecall,
    goalRecallEvery: 1, goalNudgeEvery: 0, rulesLocale: 'en' as RulesLocale, timeoutMs: 20000,
    obstacleRecall: true, obstacleWindowSec: 300, obstacleRepeat: 2,
    obstacleHoldWrites: false, obstacleHoldAfter: 3, obstacleHoldTtlSec: 1800, ...options }
  for (const [key, minimum, maximum] of [
    ['recallLimit', 1, 20], ['budgetChars', 200, 20000], ['minPromptChars', 1, 1000],
    ['storeNudgeEvery', 0, 1000], ['goalRecallEvery', 1, 1000], ['goalNudgeEvery', 0, 1000],
    ['timeoutMs', 1, 120000],
    ['obstacleWindowSec', 10, 3600], ['obstacleRepeat', 2, 10],
    ['obstacleHoldAfter', 2, 20], ['obstacleHoldTtlSec', 60, 86400],
  ] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < minimum || config[key] > maximum) {
      throw new TypeError(`respire: invalid ${key}`)
    }
  }
  if (!['off', 'first', 'every'].includes(config.goalRecall)) throw new TypeError('respire: invalid goalRecall')
  if (!['en', 'zh', 'bilingual'].includes(config.rulesLocale)) throw new TypeError('respire: invalid rulesLocale')
  if (!Number.isFinite(config.recallThreshold) || config.recallThreshold < 0 || config.recallThreshold > 1) {
    throw new TypeError('respire: invalid recallThreshold')
  }
  if (typeof config.obstacleRecall !== 'boolean' || typeof config.obstacleHoldWrites !== 'boolean') {
    throw new TypeError('respire: invalid obstacleRecall/obstacleHoldWrites')
  }
  if (!config.enabled) return

  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const states = new WeakMap<Agent, AgentState>()
  const stateOf = (agent: Agent): AgentState => {
    let state = states.get(agent)
    if (!state) {
      state = { checked: false, ready: false, rounds: 0 }
      states.set(agent, state)
    }
    return state
  }

  const toolHost = ctx as unknown as ToolsContext
  if (typeof toolHost.tools?.guard !== 'function') throw new Error('respire: this Harness version must support tools.guard()')
  const commandOf = (exec: MemoryExecution) => {
    const args = record(exec.arguments)
    return exec.name === 'terminal_send' ? args?.text : args?.command ?? args?.cmd
  }
  const runtime = new MemoryRuntime({ url: config.runtimeUrl, token: config.runtimeToken,
    mainDataDir: config.runtimeDataDir,
    timeouts: { health: Math.min(config.timeoutMs, 3000), recall: config.timeoutMs, write: config.timeoutMs } })
  const holdReason = (exec: MemoryExecution): string | undefined => {
    if (!config.obstacleHoldWrites || !exec.agent) return
    const obstacle = stateOf(exec.agent).obstacle
    if (obstacle?.holdSince === undefined) return
    if (Date.now() - obstacle.holdSince >= config.obstacleHoldTtlSec * 1000) {
      obstacle.holdSince = undefined
      obstacle.consecutive = 0
      return
    }
    return '【respire 拦截】连续失败已达阈值，写操作暂缓：先用前台 respire_memory recall 查询（2–3 组词）。show 不算解除；obstacleHoldWrites 关闭或 TTL 到期后放行。'
  }
  toolHost.tools.guard(exec => {
    if (memoryToolWrite(exec.name)) return MCP_WRITE_DENIAL
    if (shellTool(exec.name) && memoryWrite(commandOf(exec), config.runtimeUrl)) return SHELL_WRITE_DENIAL
    if (exec.name === 'respire_memory') {
      const args = record(exec.arguments)
      if (isWriteOperation(args?.operation, args?.payload)) return holdReason(exec)
    }
  })
  ctx.effect(() => toolHost.tools.register({
    name: 'respire_memory',
    description: 'Foreground Respire Runtime tool. Read prompt and agent-config before writing; recall candidates and show full bodies. For important records, choose and read a full parent_id. Use operation IDs and receipt after an uncertain write; never replay automatically. No shell or separate MCP server is needed.',
    parameters: { type: 'object', properties: {
      operation: { type: 'string', enum: OPERATIONS },
      payload: { type: 'object', additionalProperties: true, description: 'Runtime JSON: recall {query, top_k}; show/chain {id}; remember {content, title, importance, parent_id, operation_id}; update/retitle {id, ...fields}; merge {ids, content, title, parent_id, source_revisions}; diary {date, content}; diary-search {query}; diary-fragment {source_id, fragment_id}; query-log-mark {request_id, ids, good, source}; receipt {id: operation_id}; status/prompt/agent-config/tree/taxonomy {}.' },
    }, required: ['operation', 'payload'], additionalProperties: false },
    output: { schema: {}, render(args, value) {
      const operation = record(args)?.operation
      const summary = typeof operation === 'string' && WRITE_OPERATIONS.has(operation)
        ? storeText(value, String(record(record(args)?.payload)?.title ?? '')).text + '\n' : ''
      return [{ type: 'text', text: summary + JSON.stringify(value) }]
    } },
    async execute(args, exec) {
      const input = record(args)
      const signal = AbortSignal.any([exec.signal, lifetime.signal])
      signal.throwIfAborted()
      try {
        let payload = input?.payload as Record<string, unknown> | undefined
        if (input?.operation === 'query-log-mark' && payload && exec.agent) {
          payload = resolveMarkPayload(stateOf(exec.agent), payload)
        }
        const value = await runtime.call(String(input?.operation), payload as Json, signal)
        if (input?.operation === 'recall' && exec.agent) {
          const state = stateOf(exec.agent)
          if (state.obstacle) { state.obstacle.consecutive = 0; state.obstacle.holdSince = undefined }
          const hits = record(value)?.hits
          if (Array.isArray(hits)) {
            recordRecallHistory(state, recallMeta(value, Math.max(hits.length, 1), 0, Number.MAX_SAFE_INTEGER))
          }
        }
        return value
      } catch (error) {
        const code = error instanceof RuntimeError ? error.code : signal.aborted ? 'cancelled' : 'failed'
        const status = error instanceof RuntimeError ? error.status : undefined
        if (error instanceof RuntimeError && code === 'candidate_review_required' && status === 422) {
          throw Object.assign(new RuntimeError(code, 'Respire Runtime 422 candidate_review_required: review overlapping candidates with candidates/show and pass exact_revision or use update/merge.', status), { cause: error })
        }
        if (error instanceof RuntimeError && code === 'index_pending' && status === 503) {
          throw Object.assign(new RuntimeError(code, 'Respire Runtime 503 index_pending: index is still building; do not treat unindexed results as empty or retry blind.', status), { cause: error })
        }
        const uncertain = ['timeout', 'transport_error', 'invalid_json', 'cancelled'].includes(code)
          || (code === 'http_error' || status != null) && (status == null || status >= 500 || status === 408 || status === 429)
        if (!uncertain) throw error
        const warning = isWriteOperation(input?.operation, input?.payload)
          ? ' For any submitted write, the outcome may be unknown; verify read-only before any explicit retry.' : ''
        throw Object.assign(new RuntimeError(code, `Respire Runtime: ${code}.${warning}`, status), { cause: error })
      }
    },
  }))

  // Obstacle-recall hard mechanism (L1/L2): observe final outcomes here. Denied
  // calls reach this waterfall as well, so the plugin's own guard denials count —
  // exactly the loop this mechanism exists to break. Classification is shape-tolerant
  // (result param OR downstream decision); `tools/result` (observe-only) stays the
  // documented fallback if a future Harness stops routing denials through here.
  toolHost.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    if (!exec.agent || (!config.obstacleRecall && !config.obstacleHoldWrites)) return downstream
    const state = stateOf(exec.agent)
    const obstacle = state.obstacle ?? (state.obstacle = { recent: [], consecutive: 0 })
    const now = Date.now()
    obstacle.recent = obstacle.recent.filter(entry => now - entry.at <= config.obstacleWindowSec * 1000)
    const failure = obstacleFailure(result, downstream)
    if (!failure) {
      obstacle.consecutive = 0
      return downstream
    }
    const sig = obstacleSignature(exec, failure, commandOf(exec))
    obstacle.consecutive++
    const hits = obstacle.recent.filter(entry => entry.sig === sig).length + 1
    obstacle.recent.push({ sig, at: now })
    if (config.obstacleHoldWrites && obstacle.holdSince === undefined
      && obstacle.consecutive >= config.obstacleHoldAfter) obstacle.holdSince = now
    if (config.obstacleRecall) {
      const level = hits >= config.obstacleRepeat ? 2 : 1
      if (!obstacle.pending || level > obstacle.pending.level) {
        obstacle.pending = { level, text: level === 2
          ? obstacleRepeatNotice(hits, config.obstacleWindowSec, failure.text)
          : obstacleNotice(exec.name, failure.text) }
      }
    }
    return downstream
  })

  ctx.systemPrompt.section({ name: 'respire:rules', order: 850, text: config.rulesLocale === 'zh' ? RULES_ZH : config.rulesLocale === 'bilingual' ? RULES + '\n\n' + RULES_ZH : RULES, interpolate: false })

  ctx.on('agent/pre-step', async ({ agent, turn, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || lifetime.signal.aborted) return decision
    const state = stateOf(agent)
    const triggers = decision.messages.filter(message => message.source.kind === 'user'
      || (goalSource(message) !== undefined && config.goalRecall !== 'off'))
    if (!triggers.length) return decision
    if (state.turn?.turn !== turn) {
      if (triggers.some(message => message.source.kind === 'user')) state.rounds++
      state.turn = { turn, processed: new Set(), hadUser: false, hadGoal: false, goalRound: 0, goalNudged: false, reminded: false }
    }
    const current = state.turn
    const additions: UserMessage[] = []
    // L1/L2 injection: deliver any pending obstacle reminder on the next step.
    if (state.obstacle?.pending) {
      additions.push(contextMessage(state.obstacle.pending.text))
      state.obstacle.pending = undefined
    }
    const combined = AbortSignal.any([signal, lifetime.signal])
    const call = (operation: string, payload: Json = {}) => runtime.call(operation, payload, combined)

    const ensureStatus = async (): Promise<void> => {
      if (state.checked) return
      // A single failed status check used to stick for the whole agent lifetime; retry on the next turn (user or goal).
      if (state.hasStatusFailedTurn && state.statusFailedTurn === turn) return
      state.checked = true
      try {
        const status = record(await call('status'))
        if (typeof status?.memory_count !== 'number') throw new Error('invalid status response')
        state.ready = true
        state.hasStatusFailedTurn = false
        state.statusFailedTurn = undefined
        if (status.memory_count < 10) additions.push(contextMessage('【respire · status】The store has few records; empty recall may be normal. Explicitly save confirmed project agreements; configure semantic models in the Runtime host.'))
      } catch (error) {
        state.checked = false
        state.hasStatusFailedTurn = true
        state.statusFailedTurn = turn
        if (combined.aborted) return
        ctx.logger.warn(`respire: status ${error instanceof RuntimeError ? error.code : 'failed'}`)
        additions.push(contextMessage('【respire · status】Runtime unavailable. Check the configured Runtime URL, authorization, host account and library unlock state. The current task continues.'))
      }
    }

    const recall = async (query: string): Promise<{ text: string, summary: string } | undefined> => {
      try {
        const doc = await call('recall', { query, top_k: config.recallLimit })
        const meta = recallMeta(doc, config.recallLimit, config.recallThreshold,
          config.budgetChars - `Memory: ${config.recallLimit} found\n`.length)
        const { text, count } = meta
        state.ready = true
        recordRecallHistory(state, meta)
        if (state.obstacle) { state.obstacle.consecutive = 0; state.obstacle.holdSince = undefined }
        const summary = count ? `Memory: ${count} found` : 'Memory: no match'
        return { text, summary }
      } catch (error) {
        if (combined.aborted) return
        const code = error instanceof RuntimeError ? error.code : 'invalid-output'
        ctx.logger.warn(`respire: recall ${code}`)
        return { text: `【respire · recall unavailable】${code}. No memory was obtained; continue with the current materials.`, summary: 'Memory: unavailable' }
      }
    }

    await ensureStatus()
    if (combined.aborted) return decision

    for (const message of triggers) {
      if (current.processed.has(message.id)) continue
      current.processed.add(message.id)
      const prompt = messageText(message)
      if (!prompt) continue
      const source = goalSource(message)
      if (source) {
        current.hadGoal = true
        current.goalRound = source.round
        if (!shouldRecallGoal(state, source, config.goalRecall, config.goalRecallEvery)) continue
        state.goalKey = goalKeyOf(source)
        const query = goalQuery(ctx, agent, source, prompt)
        if (!query) continue
        if (containsSecret(query)) {
          additions.push(contextMessage('【respire · skipped】The goal objective looks like it contains a credential and was not sent to the memory engine. Provide only the fact with the secret removed, or a safe location pointer.', 'Memory: skipped'))
          continue
        }
        const recalled = await recall(query)
        if (recalled) additions.push(contextMessage(recalled.text, recalled.summary))
        continue
      }
      current.hadUser = true
      if (SKIP_PREFIX.test(prompt)) {
        additions.push(contextMessage('Automatic recall was skipped for this message.', 'Memory: skipped'))
        continue
      }
      const store = STORE_PREFIX.exec(prompt)
      if (containsSecret(prompt)) {
        additions.push(contextMessage('【respire · skipped】The input looks like it contains a credential and was not sent to the memory engine. Provide only the fact with the secret removed, or a safe location pointer.', store ? 'Save: needs review' : 'Memory: skipped'))
        continue
      }
      if (store) {
        const content = prompt.slice(store[0].length).trim()
        if (!content) {
          additions.push(contextMessage('【respire · not stored】The content is empty; ask the user for the fact to save.', 'Save: needs review'))
          continue
        }
        state.ready = true
        additions.push(contextMessage(`【respire · store pending】${STORE_GUIDANCE}`, 'Save: needs review'))
        continue
      }
      if (prompt.length < config.minPromptChars) {
        additions.push(contextMessage('Automatic recall was skipped for this short message.', 'Memory: skipped'))
        continue
      }
      const query = prompt.replace(SKILL_PREFIX, '').trim() || prompt
      const recalled = await recall(query)
      if (recalled) additions.push(contextMessage(recalled.text, recalled.summary))
    }

    if (combined.aborted || !additions.length) return decision
    return { ...decision, messages: [...decision.messages, ...additions] }
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const state = states.get(agent)
    const current = state?.turn
    if (signal.aborted || lifetime.signal.aborted || !state?.ready || !current || current.turn !== turn) return
    if (current.hadGoal && config.goalNudgeEvery > 0
      && current.goalRound % config.goalNudgeEvery === 0 && !current.goalNudged) {
      current.goalNudged = true
      agent.steer(contextMessage('【respire · goal wrap-up check】This goal round may have produced new facts, decisions, agreements, or lessons. Check same-subject candidates, read full bodies with show, and prefer update or merge before creating a new record with a chosen parent; use a fact-sentence title. If already stored or nothing needs storing, end directly and do not repeat the answer.'))
      return
    }
    if (!current.hadUser || current.reminded || config.storeNudgeEvery === 0
      || state.rounds % config.storeNudgeEvery !== 0) return
    current.reminded = true
    agent.steer(contextMessage('【respire · wrap-up check, this round only】If this turn produced new facts, decisions, agreements, or lessons, check same-subject candidates, read full bodies with show, and prefer update or merge before creating a new record with a chosen parent; use a fact-sentence title. If already stored or nothing needs storing, end directly and do not repeat the answer.'))
  })
}
