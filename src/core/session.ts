import type { KeyValueStore } from '../types'
import { safeParse, uuid } from './utils'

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
  constructor(
    private kv: KeyValueStore,
    private storageKey: string,
    private timeoutMs: number = 30 * 60 * 1000
  ) {}

  touch(now: number): TouchResult {
    const saved = this.current()
    const isNew = !saved || now - saved.lastActivity > this.timeoutMs
    const session = isNew
      ? { id: uuid(), startAt: now, lastActivity: now }
      : { ...saved, lastActivity: now }
    try {
      this.kv.setItem(this.storageKey, JSON.stringify(session))
    } catch {
      // 写失败时下次 touch 重建
    }
    return { session, isNew, expired: isNew ? saved : null }
  }

  /** 只读当前会话（不续期） */
  current(): SessionState | null {
    const s = safeParse<SessionState>(this.kv.getItem(this.storageKey))
    if (!s || typeof s.id !== 'string') return null
    return s
  }
}
