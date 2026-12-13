/**
 * dsh-session-notice —— 回合停止监听（核心逻辑，依赖注入以便单测）。
 *
 * 权威机制（本机 dsh 0.2.0-rc.2 源码复核、0.2.2-rc.1 隔离实例真机复核，机制与 0.1.x 一致）：
 * - 回合结束必须以 `ctx.on('session/event')` 监听并按 `event.type === 'turn/end'`
 *   分派；`agent/turn-stopping` 只在自然收尾触发、会漏 abort/error；`ctx.on('turn/end')`
 *   永不触发；
 * - 最后文本：优先读 `session.deriveMessages()`（surface 折叠出的 LLM 历史，
 *   0.2.2 与 0.3 都有且不是 deprecated），倒序找最后一条带非空 text block 的
 *   assistant 消息。`snapshotEvents()` 的 @deprecated 注解在 0.2.2-rc.5 就已存在、
 *   0.3.0-rc.1 注解文本与之完全相同（new calls are prohibited），既有逻辑可暂缓
 *   迁移，因此只在 `deriveMessages` 缺席或抛错时回退到
 *   `snapshotEvents()` —— 兼容测试替身与更老的运行时。回退结果不再合并：
 *   `deriveMessages()` 成功时以其为准，避免把 compaction / rewind 已撤下的
 *   assistant 文本重新推出去。
 * @module dsh-session-notice/event-listener
 */

import { type BarkConfig, type BarkPushPayload, type PushVerdict, composePushPayload, MAX_REQUEST_BYTES } from './bark-service.js'
import { pendingQuestionIntent, type PendingQuestion } from './intervention.js'
import { composeBody, intentOfTurnEnd, type NotificationIntent } from './intent.js'

/** 与 dsh-session 的 Session 兼容的最小形状（运行时不 import DSH 包）。 */
export interface SessionLike {
  id: string
  header?: { cwd?: string }
  /**
   * surface 折叠出的 LLM 历史（dsh 0.2.2 与 0.3 都提供，且未标 deprecated）。
   * 可选：测试替身与更老的运行时可能没有。
   */
  deriveMessages?(): readonly MessageLike[]
  snapshotEvents(): readonly SessionEventLike[]
}

/** 与 dsh-llm Message 兼容的最小形状（只关心 role 与 content blocks）。 */
export interface MessageLike {
  role?: string
  content?: ReadonlyArray<{ type?: string; text?: string }>
}

/** 与 SessionEvent 兼容的最小形状。 */
export interface SessionEventLike {
  type: string
  seq?: number
  data?: {
    turn?: number
    reason?: { kind?: string; error?: { message?: string; code?: string; status?: number }; reason?: { kind?: string; reason?: string } }
    message?: { content?: ReadonlyArray<{ type?: string; text?: string }> }
  }
}

/** 拼接一条消息里的非空 text blocks（跳过 reasoning / tool 等）。 */
function textOfBlocks(blocks: ReadonlyArray<{ type?: string; text?: string }> | undefined): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** 从 deriveMessages() 的 LLM 历史里倒序取最后一条助手文本。 */
function lastAssistantTextOfMessages(messages: readonly MessageLike[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    const text = textOfBlocks(message.content)
    if (text.length > 0) return text
  }
  return ''
}

/** 从会话日志取最后一条助手文本（倒序扫 assistant/message 的 text blocks）。 */
function lastAssistantTextOfEvents(events: readonly SessionEventLike[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const text = textOfBlocks(event.data?.message?.content)
    if (text.length > 0) return text
  }
  return ''
}

/**
 * 从会话取最后一条助手文本。
 *
 * 优先 `deriveMessages()`（surface 折叠后的历史，compaction / rewind 已撤下的
 * 文本不会复活）；它缺席或抛错时才回退到 `snapshotEvents()`（测试替身与更老的
 * 运行时）。`deriveMessages()` 成功返回时以其为准，不与回退结果合并。
 */
export function lastAssistantText(session: SessionLike): string {
  if (typeof session.deriveMessages === 'function') {
    try {
      return lastAssistantTextOfMessages(session.deriveMessages())
    } catch {
      // 回退到事件日志；下面若也失败则按无文本处理。
    }
  }
  return lastAssistantTextOfEvents(session.snapshotEvents())
}

/** 有界去重账本：每会话:seq 一条，24h 窗口 + LRU 上限。 */
export function createDedupLedger(maxEntries = 500): { test(key: string): boolean } {
  const seen = new Map<string, number>()
  const windowMs = 24 * 60 * 60 * 1000
  return {
    test(key: string): boolean {
      const now = Date.now()
      const previous = seen.get(key)
      if (previous !== undefined && now - previous < windowMs) return false
      seen.set(key, now)
      if (seen.size > maxEntries) {
        const oldest = seen.keys().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      return true
    },
  }
}

/** 处理器依赖（全部可注入，测试不碰真实网络）。 */
export interface TurnEndHandlerDeps {
  /** 该会话是否开启「会通知」（持久化集合判定）。 */
  isEnabled(sessionId: string): boolean
  /** 当前配置；null = 未配置（server/key 缺失），静默跳过。可结合 session.header.cwd 生成默认 group。 */
  getConfig(session: SessionLike): BarkConfig | null
  /** 投递一条组装好的 payload；返回分类判定（conf 由闭包绑定）。 */
  deliver(payload: BarkPushPayload): Promise<PushVerdict>
  /**
   * 该会话是否存在「回合已结束但提问仍未回答」的 timed 挂起问题。
   *
   * timed 模式下提问超时会以 `{pending:true}` 正常工具结果收尾，回合**照常
   * 结束**并写 turn/end completed —— 不修正就会推一条误导性的「✅ 完成」。
   * 返回非 null 时把 completed 意图改写为「⏳ 等待回答」。缺省（不注入）时
   * 保持原行为，便于旧测试与无投影环境。
   */
  pendingQuestion?(session: SessionLike): PendingQuestion | null
  /** 会话 Web 地址（点击通知跳回会话）。 */
  sessionUrl?(sessionId: string): string | undefined
  /** 警告日志（脱敏后）。 */
  logger?: { warn(message: string): void }
}

/**
 * 创建 session/event 处理器。订阅本身（ctx.on）在插件入口完成，本函数只造 handler。
 * @returns (session, event) => void，供 ctx.on('session/event', handler) 使用。
 */
export function createTurnEndHandler(deps: TurnEndHandlerDeps): (session: SessionLike, event: SessionEventLike) => void {
  const dedup = createDedupLedger()
  return (session, event) => {
    if (event.type !== 'turn/end') return
    if (!deps.isEnabled(session.id)) return
    const conf = deps.getConfig(session)
    if (conf === null) return
    const reason = event.data?.reason
    if (reason === undefined) return
    const intent = intentOfTurnEnd(reason)
    if (intent === null) return
    // 人性化修正：回合「正常完成」但仍有 timed 提问挂起等待回答时，
    // 「✅ 完成」是误导 —— 改推「⏳ 等待回答」（见 deps.pendingQuestion）。
    let decided: NotificationIntent = intent
    if (intent.kind === 'completed' && deps.pendingQuestion !== undefined) {
      const pending = deps.pendingQuestion(session)
      if (pending !== null) decided = pendingQuestionIntent(pending)
    }
    // dedup 放在所有前置检查之后：禁用/未配置期间的 seq 不消耗记账，
    // 之后再开启时同一轮次的首次处理仍能推送。
    if (!dedup.test(`${session.id}:${event.seq ?? -1}`)) return
    const lastText = lastAssistantText(session)
    const draft = composeBody(decided, lastText)
    const { payload, bytes } = composePushPayload(conf, decided, draft.body, draft.totalChars, {
      sessionId: session.id,
      // turn 缺失时省略 id（避免与 turn=0 碰撞产生错误折叠）。
      turn: typeof event.data?.turn === 'number' ? event.data.turn : undefined,
      sessionUrl: deps.sessionUrl?.(session.id),
    })
    if (payload === null) {
      deps.logger?.warn(`[bark-notify] 整包 ${bytes} 字节超过 ${MAX_REQUEST_BYTES} 上限，已放弃（截断逻辑失效？）`)
      return
    }
    void deps.deliver(payload).then((verdict) => {
      // 只打分类与文案，绝不打印 server/key（凭据与密钥不进日志）。
      if (!verdict.ok) deps.logger?.warn(`[bark-notify] 推送未成功（${verdict.kind}）：${verdict.message}`)
    })
  }
}
