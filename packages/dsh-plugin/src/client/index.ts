/**
 * 插件的**浏览器半**（DSH Web 前端里的用量面板）。
 *
 * ## 它是一个 cordis 插件
 *
 * DSH 把 `__DSH_BOOT__` 里的每一条都变成一个客户端 cordis 条目，
 * 所以本模块就是一个普通插件：导出 `apply(ctx)` 与 `inject`。
 * 与宿主半的差别只有一条 —— **它不能 import 宿主半的任何东西**
 * （模块表只预置了 9 个模块，见 `build-client.ts` 的纯度校验）。
 * 两边靠 `/api/tokenReport.stats` 这条 HTTP 路由对话，
 * 契约类型放在 `./protocol.js`，两边都 import 它。
 *
 * ## 为什么 `apply` 里处处都在「先问有没有」
 *
 * 宿主（Node 侧）缺服务时插件整个不激活是可接受的；但**页面里缺服务时
 * 静默消失是不可接受的** —— 用户只会看到「装了插件但界面上什么都没有」。
 * 所以这里每个可选能力都降级成一条告警，而不是让 fiber 卡死。
 *
 * ## 已知的静默失败模式（做诊断时先看这两条）
 *
 * 1. **slot 名字写错** → `slots.inject()` 永不回调 → 面板不出现、无任何报错。
 * 2. **`/api/tokenReport.stats` 没挂上**（宿主缺 `connection`）→
 *    面板会出现但显示「宿主未提供用量数据通道（404）」。
 *    这个提示是刻意写清楚的，见 `store.ts` 的 `describeFetchFailure()`。
 *
 * ## 位置来自宿主，并且可以**就地**改
 *
 * 用量面板挂在哪儿（输入框上方 / 标题栏右上角）来自宿主半的
 * `GET /api/tokenReport.config` —— **DSH 的客户端插件条目拿不到插件 config**
 * （`WebBootEntry` 里没有 config 字段，壳层组装条目时只传 `name`），
 * 所以部署 YAML 里的 `config.ui.position` 到不了页面，只能由宿主半经 HTTP 送过来。
 *
 * ⚠️ 取配置失败 / 超时 / 旧宿主 404 一律**回退默认位置并照常挂载**：
 *   「问不到位置」绝不能让面板消失 —— 那正是本项目最难排查的一类故障。
 *
 * ★ 位置**只在挂载时**用到（组件本身不认识位置），所以设置页改完位置后
 *   可以简单地把旧的挂载点退掉、按新位置重新注册一遍 —— 见 `position.ts`。
 *   这也是为什么 `registerSurface()` 必须把 `slots.inject()` 的退订函数交上来。
 */

import {
  UI_CONFIG_PATH,
  UI_DEFAULT_POSITION,
  readUiConfig,
  type UiPosition,
} from './protocol.js'
import { UsageBadge, UsageDock } from './components.js'
import { onPositionApplied } from './position.js'
import { createUsageStore, type UsageStore, type UsageStoreDeps } from './store.js'
import { installStyles } from './styles.js'

/**
 * 需要的客户端服务。
 *
 * ⚠️ 名字 `'slots'` 是 DSH 前端注册 slot 服务的**服务名**，
 *   不是包名。写成包名（`@deepseek-ai/dsh-client-ui-slots`）会让 fiber
 *   永远等不到依赖 → 面板静默消失。
 */
export const inject = ['slots'] as const

/**
 * 常驻用量条的挂载点（输入框上方整条）。
 *
 * 与官方 GoalBar 同一个 slot —— 都是 `kind: 'list'`，
 * 谁都能往里加一条，靠 `order` 决定上下顺序。
 */
export const DOCK_SLOT = 'conversation.input.dock'

/** 会话标题栏右侧的挂载点（一排小控件里的一个）。 */
export const HEADER_SLOT = 'conversation.session.header.utilities'

/** 排在官方条目之后：GoalBar 是「当前目标」，比用量更要紧，应该在更上面。 */
export const DOCK_ORDER = 20

/** 徽章排在默认位置。 */
export const BADGE_ORDER = 0

/**
 * 取「面板位置」的最长等待（毫秒）。
 *
 * 这条请求只回一个常量对象（宿主侧不查库、不读文件），正常在毫秒级返回。
 * 上限是给「路由挂上了但被中间层吞掉」这类异常兜底的：位置不值得
 * 让面板晚出现十几秒，超过上限就按默认位置挂载。
 */
export const UI_CONFIG_TIMEOUT_MS = 1_500

/**
 * 位置 → 要注册的挂载点。
 *
 * **纯函数**，所以三种位置各有单测钉住（`test/client/mounting.test.ts`）——
 * 顺序即注册顺序，`both` 与 0.2.0 的既有顺序一致（dock 在前）。
 */
export function resolveSurfaces(position: UiPosition): readonly string[] {
  if (position === 'header') return [HEADER_SLOT]
  if (position === 'both') return [DOCK_SLOT, HEADER_SLOT]
  // 'dock'（默认）以及任何意外的值：只挂输入框上方的用量条
  return [DOCK_SLOT]
}

/** 每个挂载点的注册参数（order 与组件）。 */
function surfaceSpec(slot: string): { order: number; component: unknown } {
  return slot === HEADER_SLOT
    ? { order: BADGE_ORDER, component: UsageBadge }
    : { order: DOCK_ORDER, component: UsageDock }
}

/** 一条 slot 注册所需的字段（DSH 的 `BaseOptions` 里我们用到的那些）。 */
interface SlotRegistration {
  name: string
  /** list 类 slot 必填：同 id 的注册是同一个「格子」。 */
  id: string
  order?: number
  /** 业务面工厂。返回值会作为 props 交给组件。 */
  inject?: () => Record<string, unknown>
}

/**
 * 浏览器半真正依赖的那一小块 slots 能力。
 *
 * 与宿主半同样的思路：**结构化窄接口**而不是 import 第一方的类型包。
 * 好处是不必为了一个 `register` 的类型把 `@deepseek-ai/dsh-client-ui-slots`
 * 及其整条类型依赖（cordis / client-store / react）拖进本包的编译期。
 *
 * ⚠️ `inject` 的语义是「等这个 slot 被声明出来再注册」—— 注册到未声明的
 *   slot 会**直接抛错**（`SlotCore.register` 的文档明写），所以不能直接
 *   `register`，必须先 `inject`。
 */
interface SlotsLike {
  /** @returns 退订函数（真框架里返回 disposer；老版本可能返回 undefined）。 */
  inject(name: string, callback: () => unknown): unknown
  register(options: SlotRegistration, component: unknown): () => void
}

/** 浏览器半真正依赖的那一小块客户端 Context。 */
export interface ClientContext {
  slots?: SlotsLike
  logger?: { info?(message: string): void; warn?(message: string): void }
  /** cordis 的 fiber 作用域清理。 */
  effect?(callback: () => (() => void) | void): void
  /** 按名字取服务（`ctx.get('slots')` 的老写法，第三方插件常见）。 */
  get?(name: string): unknown
}

/** 插件在浏览器里的名字（与宿主半同名，便于排障时对上号）。 */
export const name = 'token-report'

/**
 * 浏览器半的注入点。
 *
 * 与 `store.ts` 同一个思路：**能注入才可单测** —— 挂载点的位置来自一条 HTTP，
 * 而这条 HTTP 正是本模块最需要被测的分支（成功 / 404 / 超时 / 垃圾载荷）。
 */
export interface ClientDeps {
  /** 取数与取配置共用的 fetch；默认全局 `fetch`。 */
  fetch?: UsageStoreDeps['fetch']
  /** 取配置的超时上限（毫秒）。 */
  configTimeoutMs?: number
}

/** `apply()` 实际使用的依赖：`fetch` 一定是可调用函数。 */
export interface ResolvedClientDeps {
  fetch: UsageStoreDeps['fetch']
  configTimeoutMs: number
}

/**
 * 归一化 `apply()` 的第二参数。
 *
 * ## 🚨 为什么不能直接把它当 `ClientDeps`
 *
 * DSH 装载客户端插件时调的是 `plugin.apply(ctx, config)`，第二个参数是
 * **宿主同步下来的插件 config**（`WebBootEntry.config`，即 `SyncedConfigValues`），
 * **不是**本插件自己的依赖注入。0.2.x 上它通常是 `undefined`，所以
 * `deps.fetch ?? defaultFetch()` 一直工作；到了 0.3.0，一旦这个对象上带了一个
 * 同名但非函数的 `fetch` 字段（或宿主把别的对象原样传下来），
 * `fetch(...)` 就会抛 `t.fetch is not a function` —— 面板直接不工作。
 *
 * 所以这里**只认函数**，其余一律回退全局 `fetch`；`configTimeoutMs` 同理只认
 * 有限正数。归一化时把非法值记下来，由 `apply()` 告警一次 —— 静默吞掉会让
 * 「宿主到底传了什么」永远查不出来。
 */
export function normalizeClientDeps(raw: unknown): ResolvedClientDeps & { rejected: readonly string[] } {
  const rejected: string[] = []
  const source: Record<string, unknown> =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  if (raw !== undefined && raw !== null && typeof raw !== 'object') {
    rejected.push(`第二参数类型是 ${typeof raw}`)
  }

  const candidate = source['fetch']
  let fetchImpl: UsageStoreDeps['fetch']
  if (typeof candidate === 'function') {
    fetchImpl = candidate as UsageStoreDeps['fetch']
  } else {
    if (candidate !== undefined) rejected.push(`fetch 是 ${describeValue(candidate)}，不是函数`)
    fetchImpl = defaultFetch()
  }

  const timeout = source['configTimeoutMs']
  let configTimeoutMs = UI_CONFIG_TIMEOUT_MS
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) {
    configTimeoutMs = timeout
  } else if (timeout !== undefined) {
    rejected.push(`configTimeoutMs 是 ${describeValue(timeout)}，不是正数`)
  }

  return { fetch: fetchImpl, configTimeoutMs, rejected }
}

/** 把非法值描述成一行可读文本（告警里要能看出宿主传了什么）。 */
function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `数组(${value.length})`
  if (typeof value === 'object') return `对象(${Object.keys(value as object).slice(0, 5).join(',')})`
  return `${typeof value} ${JSON.stringify(value)}`
}

/** 浏览器半的入口。 */
export async function apply(ctx: ClientContext, raw: unknown = {}): Promise<void> {
  const deps = normalizeClientDeps(raw)
  // ⚠️ 只在**真的被宿主覆盖成非函数**时告警：正常 `{}` / `undefined` 不该刷日志。
  if (deps.rejected.length > 0) {
    ctx.logger?.warn?.(
      `token-report: 忽略宿主传入的非法依赖（${deps.rejected.join('；')}），已回退到全局 fetch`,
    )
  }

  // 两条取服务的路子都认：`ctx.slots` 是 cordis 的服务代理，
  // `ctx.get('slots')` 是老写法（已安装的第三方插件 dsh-git-rollback 用的就是它）。
  const slots = ctx.slots ?? (ctx.get?.('slots') as SlotsLike | undefined)
  if (slots === undefined || typeof slots.inject !== 'function') {
    ctx.logger?.warn?.('token-report: 客户端 slots 服务不可用，用量面板未挂载')
    return
  }

  // ★ 位置必须在**注册之前**定下来：注册是一次性的，注册完再改就等于先挂错地方
  //   （`both` 模式下渲染 null 能不能不占位，list 类 slot 并没有承诺）。
  //
  // ⚠️ 但 store 与清理必须在 **await 之前**就绪：取配置期间 fiber 有可能被卸载
  //   （HMR 重新装载就是这么干的），先 await 再 `ctx.effect(...)` 会让那次卸载
  //   拿不到清理函数，把轮询定时器留在页面里。
  const store = createUsageStore({ fetch: deps.fetch })
  const teardownStyles = installStyles()

  // ★ 就地换位置用的两个句柄：已注册的挂载点、以及位置总线的退订函数。
  //   它们都在**同一个** ctx.effect 里被回收 —— 再加一个 effect 会让
  //   「取配置期间被卸载」那条路径多一个可能漏掉清理的点。
  let unmounted = false
  let registered: (() => void)[] = []
  let unsubscribe: (() => void) | undefined

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      unmounted = true
      unsubscribe?.()
      disposeSurfaces(registered)
      registered = []
      // 面板卸载后不该还有定时器在解码日志
      store.dispose()
      teardownStyles()
    })
  }

  const position = await loadPosition(ctx, deps)
  // 取配置期间 fiber 被卸载了：什么都别再注册（否则会留下没人回收的挂载点）
  if (unmounted) return

  registered = mountSurfaces(slots, position, store)
  ctx.logger?.info?.(`token-report: 用量面板已挂载（${resolveSurfaces(position).join(' + ')}）`)

  // ★ 设置页改完位置后就地换地方：不必刷新页面，更不必重启 DSH。
  //   实现是「退掉旧的挂载点 + 按新位置重新注册」——`slots.inject()` 的
  //   退订是幂等的，而位置只在挂载时用到（组件本身不认识位置）。
  unsubscribe = onPositionApplied((next) => {
    if (unmounted || next === position) return
    disposeSurfaces(registered)
    registered = mountSurfaces(slots, next, store)
    ctx.logger?.info?.(`token-report: 面板位置已切换为 ${next}（${resolveSurfaces(next).join(' + ')}）`)
  })
}

/** 按位置注册挂载点，返回退订函数组。 */
function mountSurfaces(slots: SlotsLike, position: UiPosition, store: UsageStore): (() => void)[] {
  const disposers: (() => void)[] = []
  for (const slot of resolveSurfaces(position)) {
    const spec = surfaceSpec(slot)
    const dispose = registerSurface(slots, slot, spec.order, store, spec.component)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return disposers
}

/** 退掉一组挂载点。单项抛错不影响其余项（换位置不能因为一个 slot 坏了就卡住）。 */
function disposeSurfaces(disposers: readonly (() => void)[]): void {
  for (const dispose of disposers) {
    try {
      dispose()
    } catch {
      // 退订失败最多留下一个多余的面板，不该把切换过程打断
    }
  }
}

/**
 * 取面板位置。
 *
 * ★ **任何失败都回退 `UI_DEFAULT_POSITION` 并告警，绝不抛错、绝不中止挂载**：
 *   客户端插件条目拿不到插件 config，这条 HTTP 是唯一来源，而
 *   「读配置失败 → 面板不出现」是本项目最不可诊断的一类故障。
 *   回退值与宿主半 `installUiRoute()` 的缺省值**是同一个常量**。
 */
async function loadPosition(ctx: ClientContext, deps: ResolvedClientDeps): Promise<UiPosition> {
  const request = deps.fetch
  const timeoutMs = deps.configTimeoutMs
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await request(UI_CONFIG_PATH, { signal: controller.signal })
    if (!res.ok) return fallbackPosition(ctx, `HTTP ${res.status}`)
    // 非 JSON（SPA 兜底页）不该抛到这里：readUiConfig 对垃圾输入回退默认值
    const body = await res.json().catch(() => undefined)
    return readUiConfig(body)
  } catch (err) {
    return fallbackPosition(ctx, err instanceof Error ? err.message : String(err))
  } finally {
    clearTimeout(timer)
  }
}

/** 回退到默认位置，并把原因说清楚（面板照常出现，只是位置是默认的）。 */
function fallbackPosition(ctx: ClientContext, reason: string): UiPosition {
  ctx.logger?.warn?.(
    `token-report: 读取面板位置失败（${reason}），按默认位置 ${UI_DEFAULT_POSITION} 显示`,
  )
  return UI_DEFAULT_POSITION
}

/** 两个挂载点共用一条注册路径：只差 slot 名、顺序与组件。 */
function registerSurface(
  slots: SlotsLike,
  slot: string,
  order: number,
  store: UsageStore,
  component: unknown,
): (() => void) | undefined {
  // ⚠️ `slots.inject` 的返回值在这里**必须**往上交：它是这条挂载的唯一退订口，
  //   丢掉它就意味着「换位置」只能是单向的（旧的留在原地）。
  const injected = slots.inject(slot, () =>
    slots.register(
      {
        name: slot,
        // list 类 slot 的「格子」id：同一个 slot 里再插一个同 id 的会按 priority 分胜负
        id: 'token-report',
        order,
        // ★ 两个面板共用**同一个 store**：取数只做一次，两边数字必然一致
        inject: () => ({ usage: store }),
      },
      component,
    ),
  )
  return typeof injected === 'function' ? (injected as () => void) : undefined
}

/**
 * 取数用的 `fetch`。
 *
 * 同源请求默认带 cookie，而 `/api` 前缀由 DSH 的 connection 服务加了
 * Host/Origin 栅栏 + 浏览器会话鉴权 —— 所以这里**不需要**（也**不应该**）
 * 自己塞任何凭证：插件的 `appKey` 是上报给部门服务端用的，与面板无关。
 */
/**
 * 从给定作用域取**可调用**的全局 `fetch`。
 *
 * ⚠️ 0.3.0 起客户端插件可能跑在脚本沙箱（Script Realm）里：那里只有
 *   `ctx` / `React` / `host` / `styles` / `console`，**没有 `fetch`**。
 *   这里给出能读懂的说明，而不是让上层只看到 `t.fetch is not a function`。
 *
 * 单独抽成函数（而不是内联在 `defaultFetch` 里）是为了**可测**：
 * 传一个没有 `fetch` 的作用域就能覆盖沙箱路径，不必去改动真实全局。
 */
export function resolveGlobalFetch(scope: { fetch?: unknown } = globalThis): UsageStoreDeps['fetch'] {
  const impl = scope?.fetch
  if (typeof impl !== 'function') {
    throw new Error(
      '当前宿主环境没有全局 fetch（客户端插件可能运行在脚本沙箱里）—— 用量面板无法取数',
    )
  }
  return impl as UsageStoreDeps['fetch']
}

function defaultFetch(): UsageStoreDeps['fetch'] {
  return (input, init) => resolveGlobalFetch(globalThis)(input, init)
}
