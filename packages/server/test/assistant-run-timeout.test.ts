/** 每轮时长上限来自部署配置：超时文案说清实际值，用户主动停止不再冒充「超过两分钟」。 */
import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { AssistantEvent } from '@ai-token-report/shared'
import { AssistantRoute, assistantRunLimitText } from '../src/assistant-route.js'
import { AssistantStore } from '../src/assistant/store.js'
import type { AssistantEngine, AssistantRun } from '../src/assistant/runtime.js'
import { seedDatabaseIdentity } from './database-fixture.js'

const root = await mkdtemp(join(tmpdir(), 'atr-assistant-run-timeout-'))
const token = 'run-timeout-owner'
const identity = await seedDatabaseIdentity({ sqlitePath: join(root, 'portal.sqlite') }, [{ token, name: '时长上限夹具', role: 'admin' }])
const owner = (await identity.resolveBearer(token))!
const routes: AssistantRoute[] = []
afterAll(async () => {
  await Promise.all(routes.map(route => route.close()))
  if (!resolve(root).startsWith(join(resolve(tmpdir()), 'atr-assistant-run-timeout-'))) throw new Error('临时目录超出测试边界')
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})
function fixture(engine: AssistantEngine, runTimeoutMs?: number) {
  // Windows 还要容纳 64 位成员目录、会话 UUID 与原子落盘临时文件，夹具目录保持短名。
  const store = new AssistantStore(join(root, randomUUID().slice(0, 8)))
  const route = new AssistantRoute(identity, store, engine, {}, runTimeoutMs)
  routes.push(route)
  const chat = (prompt: string, sessionId?: string, signal?: AbortSignal) => route.handle('POST', 'chat', `Bearer ${token}`, { prompt, ...(sessionId ? { session_id: sessionId } : {}) }, signal)
  return { route, store, chat }
}
async function consume(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toContain('text/event-stream')
  // ★ 读到 HTTP 流关闭后，服务端 finally 的保存与解锁也必须已经完成。
  const text = await response.text()
  const events = text.split('\n\n').flatMap(frame => {
    const data = frame.split('\n').find(line => line.startsWith('data: '))
    return data ? [JSON.parse(data.slice(6)) as AssistantEvent] : []
  })
  const accepted = events.find(event => event.type === 'session') as Extract<AssistantEvent, { type: 'session' }> | undefined
  expect(accepted).toBeDefined()
  return { text, events, id: accepted!.session.session_id }
}
/** 引擎一直挂起到被取消：模拟慢模型或卡住的上游连接。 */
async function hangUntilAborted(input: AssistantRun): Promise<void> {
  input.emit({ type: 'text', text: '查询还在继续。' })
  await new Promise<void>(resolve => {
    if (input.signal.aborted) resolve()
    else input.signal.addEventListener('abort', resolve, { once: true })
  })
  input.signal.throwIfAborted()
}

test('每轮上限来自配置：按实际值提示超时、保留已输出正文、释放会话锁', async () => {
  let calls = 0
  const idle: AssistantEngine = { async run(input) {
    calls++
    if (calls > 1) { input.emit({ type: 'text', text: '完整回答。' }); return }
    await hangUntilAborted(input)
  } }
  const f = fixture(idle, 2_000)
  const first = await consume(await f.chat('生成一份很长的报表'))
  expect(first.events.filter(event => event.type === 'error')).toEqual([{ type: 'error', reason: '本轮对话超过 2 秒上限，已自动停止；请缩小范围或分批提问后重试' }])
  expect(first.events.some(event => event.type === 'done')).toBe(false)
  const saved = await f.store.get(owner.memberId, first.id)
  expect(saved.messages).toEqual([{ role: 'user', text: '生成一份很长的报表' }, { role: 'assistant', text: '查询还在继续。' }])
  // 超时终态必须先把锁放掉，否则同会话下一轮会拿到 409 而不是回答。
  const second = await consume(await f.chat('把范围缩小到本月', first.id))
  expect(second.id).toBe(first.id)
  expect(second.events.at(-1)).toEqual({ type: 'done' })
  expect(calls).toBe(2)
})

test('用户主动停止只报已停止，不冒充时长上限', async () => {
  const f = fixture({ run: hangUntilAborted })
  const stop = new AbortController()
  const response = await f.chat('生成一份很长的报表', undefined, stop.signal)
  stop.abort()
  const stopped = await consume(response)
  expect(stopped.events.filter(event => event.type === 'error')).toEqual([{ type: 'error', reason: '对话已停止' }])
  expect(stopped.text).not.toContain('分钟')
})

test('上限文案按实际值渲染，秒级配置不会被四舍五入成整分钟', () => {
  expect(assistantRunLimitText(600_000)).toBe('10 分钟')
  expect(assistantRunLimitText(120_000)).toBe('2 分钟')
  expect(assistantRunLimitText(90_000)).toBe('1 分 30 秒')
  expect(assistantRunLimitText(10_000)).toBe('10 秒')
  expect(assistantRunLimitText(1)).toBe('1 秒')
})