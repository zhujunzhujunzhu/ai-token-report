/**
 * 浏览器半 `apply()` 的**第二参数**测试。
 *
 * ★ 这个文件存在的理由是一次真实事故：DSH 0.3.0 把宿主的 config 作为
 *   `plugin.apply(ctx, config)` 的第二参数传下来，而面板把它当成了自己的
 *   依赖注入。当那个对象上带了一个非函数的 `fetch` 时，取数就抛
 *   `t.fetch is not a function` —— 面板在界面上还挂着，只是永远不取数。
 *
 * 所以这里钉三件事：
 *
 * 1. `normalizeClientDeps()` 只认函数，其余一律回退；
 * 2. `apply()` 在**任何**第二参数形态下都不抛、面板照常挂载；
 * 3. 全局 `fetch` 也没有时，给出能读懂的说明（而不是 `t.fetch is not a function`）。
 */

import { beforeEach, describe, expect, test } from 'bun:test'

import {
  apply,
  normalizeClientDeps,
  resolveGlobalFetch,
  resolveSurfaces,
  UI_CONFIG_TIMEOUT_MS,
} from '../../src/client/index.js'
import { UI_CONFIG_PATH, UI_DEFAULT_POSITION } from '../../src/client/protocol.js'

/** 假 slots：立刻回调 inject，并记录注册。 */
function fakeSlots(): { slots: unknown; registered: string[] } {
  const registered: string[] = []
  return {
    registered,
    slots: {
      inject(_name: string, callback: () => unknown) {
        callback()
        return () => {}
      },
      register(options: { name: string }) {
        registered.push(options.name)
        return () => {}
      },
    },
  }
}

/** 假 logger：把每条日志收起来，供断言。 */
function fakeLogger(): { logger: { info(message: string): void; warn(message: string): void }; lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    logger: {
      info: (message) => lines.push(`info ${message}`),
      warn: (message) => lines.push(`warn ${message}`),
    },
  }
}

/** 一个只会回 `/api/tokenReport.config` 的 fetch（取数请求一律给空 JSON）。 */
function stubFetch(calls: string[]) {
  return async (input: string) => {
    calls.push(input)
    if (input === UI_CONFIG_PATH) {
      return new Response(JSON.stringify({ position: 'dock' }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: true, metrics: null }), {
      headers: { 'content-type': 'application/json' },
    })
  }
}

describe('normalizeClientDeps：只认函数', () => {
  test('undefined / null / 空对象都回退全局 fetch，且不算「被覆盖」', () => {
    for (const raw of [undefined, null, {}]) {
      const deps = normalizeClientDeps(raw)
      expect(typeof deps.fetch).toBe('function')
      expect(deps.configTimeoutMs).toBe(UI_CONFIG_TIMEOUT_MS)
      expect(deps.rejected).toEqual([])
    }
  })

  test('★ 非函数的 fetch（对象 / 字符串 / 数字 / null）一律回退并记录原因', () => {
    const cases: Array<[unknown, string]> = [
      [{ fetch: {} }, '对象'],
      [{ fetch: 'x' }, 'string'],
      [{ fetch: 123 }, 'number'],
      [{ fetch: null }, 'null'],
    ]
    for (const [raw, expected] of cases) {
      const deps = normalizeClientDeps(raw)
      expect(typeof deps.fetch).toBe('function')
      expect(deps.rejected.join(' ')).toContain(expected)
    }
  })

  test('★ 函数形态的 fetch 必须原样采用（不能误判成非法）', async () => {
    const marker = 'https://example.invalid/x'
    const custom = async () => new Response('{}')
    const deps = normalizeClientDeps({ fetch: custom })
    expect(deps.fetch).toBe(custom)
    expect(deps.rejected).toEqual([])
    // 真的调用一次，确认它被用上了
    await deps.fetch(marker)
  })

  test('configTimeoutMs 只认有限正数', () => {
    expect(normalizeClientDeps({ configTimeoutMs: 2500 }).configTimeoutMs).toBe(2500)
    expect(normalizeClientDeps({ configTimeoutMs: 2500 }).rejected).toEqual([])
    for (const bad of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, '2500', {}]) {
      const deps = normalizeClientDeps({ configTimeoutMs: bad })
      expect(deps.configTimeoutMs).toBe(UI_CONFIG_TIMEOUT_MS)
      expect(deps.rejected.join(' ')).toContain('configTimeoutMs')
    }
  })

  test('第二参数本身不是对象（字符串 / 数字 / 数组）也不抛', () => {
    for (const raw of ['config', 42, true, []]) {
      const deps = normalizeClientDeps(raw)
      expect(typeof deps.fetch).toBe('function')
    }
  })
})

describe('apply：任何第二参数都不能让面板消失', () => {
  let calls: string[]

  beforeEach(() => {
    calls = []
  })

  test('★ 宿主传了 {fetch:{}}（本次事故的形态）也不抛，面板照常挂载', async () => {
    const { slots, registered } = fakeSlots()
    const { logger, lines } = fakeLogger()
    const fetchImpl = stubFetch(calls)

    // 非函数 fetch：插件必须回退到全局 fetch，而全局 fetch 在测试里用桩替掉
    const originalFetch = globalThis.fetch
    globalThis.fetch = fetchImpl as unknown as typeof fetch
    try {
      await apply({ slots, logger, effect: () => {} } as never, { fetch: {}, configTimeoutMs: 'x' })
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(registered).toEqual([...resolveSurfaces(UI_DEFAULT_POSITION)])
    // 面板位置请求走的是回退后的全局 fetch
    expect(calls).toContain(UI_CONFIG_PATH)
    expect(lines.join('\n')).toContain('忽略宿主传入的非法依赖')
  })

  test('★ 第二参数是 null 也不抛（旧写法会直接 TypeError: e.fetch）', async () => {
    const { slots, registered } = fakeSlots()
    const { logger } = fakeLogger()

    const originalFetch = globalThis.fetch
    globalThis.fetch = stubFetch(calls) as unknown as typeof fetch
    try {
      await apply({ slots, logger, effect: () => {} } as never, null)
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(registered.length).toBeGreaterThan(0)
  })

  test('正常 {} 不产生「非法依赖」告警', async () => {
    const { slots } = fakeSlots()
    const { logger, lines } = fakeLogger()

    const originalFetch = globalThis.fetch
    globalThis.fetch = stubFetch(calls) as unknown as typeof fetch
    try {
      await apply({ slots, logger, effect: () => {} } as never, {})
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(lines.join('\n')).not.toContain('忽略宿主传入的非法依赖')
  })

  test('传入的函数形态 fetch 会被真的用上（不被回退覆盖）', async () => {
    const { slots } = fakeSlots()
    const { logger } = fakeLogger()
    const seen: string[] = []
    const custom = stubFetch(seen)

    await apply({ slots, logger, effect: () => {} } as never, { fetch: custom })
    expect(seen).toContain(UI_CONFIG_PATH)
    expect(calls).toEqual([])
  })

  /**
   * ★ 这条覆盖「脚本沙箱」路径，但**不去改真实的 `globalThis`**：
   *   全仓 `bun test` 会并发跑多个文件，删掉全局 `fetch` 会波及无关用例。
   *   所以直接给 `resolveGlobalFetch` 传一个没有 `fetch` 的作用域。
   */
  test('★ 全局 fetch 缺失时给的是可读说明，而不是 t.fetch is not a function', () => {
    expect(() => resolveGlobalFetch({})).toThrow('没有全局 fetch')
    expect(() => resolveGlobalFetch({ fetch: {} })).toThrow('没有全局 fetch')
    const impl = async () => new Response('{}')
    expect(resolveGlobalFetch({ fetch: impl })).toBe(impl)
  })

  test('★ 沙箱里取数失败只体现在告警里，面板仍然挂载', async () => {
    const { slots, registered } = fakeSlots()
    const { logger, lines } = fakeLogger()

    // ⚠️ 不去改动真实的 `globalThis.fetch`（全仓测试并发跑文件，改全局会波及无关用例）。
    //   这里用一个「等价于沙箱」的 fetch 桩：每次调用都抛同一条说明，
    //   复刻的正是 `resolveGlobalFetch` 在沙箱里会给出的行为。
    const sandboxFetch = () => {
      throw new Error(
        '当前宿主环境没有全局 fetch（客户端插件可能运行在脚本沙箱里）—— 用量面板无法取数',
      )
    }
    await apply({ slots, logger, effect: () => {} } as never, { fetch: sandboxFetch })

    expect(registered).toEqual([...resolveSurfaces(UI_DEFAULT_POSITION)])
    const text = lines.join('\n')
    expect(text).toContain('没有全局 fetch')
    expect(text).not.toContain('is not a function')
  })
})
