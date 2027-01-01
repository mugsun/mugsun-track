import type { KeyValueStore } from '../types'
import { jsonSlot, uuid } from './utils'

export interface SessionState {
  id: string
  startAt: number
  lastActivity: number
}

export interface TouchResult {
  session: SessionState
  /** 本次 touch 新建了会话 */
  isNew: boolean
  /** 因滑动过期被轮换掉的旧会话（无则为 null） */
  expired: SessionState | null
}

/**
 * 会话管理：30min 滑动过期。
 * 状态存 localStorage（KV 抽象注入），同浏览器多标签页共享同一会话，
 * 任一标签页活动即为整会话续期；每次 touch 先读最新状态再写回，
 * 因此跨标签页的续期即时可见。
 */
export class SessionManager {
  private _t_kv: ReturnType<typeof jsonSlot<SessionState>>
  private _t_timeoutMs: number

  constructor(
    kv: KeyValueStore,
    storageKey: string,
    timeoutMs: number = 1_800_000
  ) {
    this._t_kv = jsonSlot(kv, storageKey)
    this._t_timeoutMs = timeoutMs
  }

  touch(now: number): TouchResult {
    // 同步 API 无法等待 Web Locks。提交前复读，写后仅赢家能发出轮换事件。
    const latest = this.current(now) ?? this.current()
    const isNew = !latest || now - latest.lastActivity > this._t_timeoutMs
    const session = isNew ? { id: uuid(), startAt: now, lastActivity: now } : latest
    if (session.lastActivity < now) session.lastActivity = now
    this._t_kv(session)
    const winner = this.current() ?? session
    const rotated = isNew && winner.id === session.id
    return { session: winner, isNew: rotated, expired: rotated ? latest : null }
  }

  /** 只读不续期。传 now 时只返回有效会话，touch 仍需读取旧值以发送结束事件。 */
  current(now?: number): SessionState | null {
    const s = this._t_kv()
    return s?.id && typeof s.id === 'string' && Number.isFinite(s.lastActivity) &&
      (now === undefined || now - s.lastActivity <= this._t_timeoutMs) ? s : null
  }
}
