import type { KeyValueStore } from '../types'
import { jsonSlot, uuid } from './utils'

interface IdentityState {
  /** anonymous_id：crypto.randomUUID 持久化 */
  a: string
  /** identify 绑定的登录用户 */
  u: string | number | null
}

/**
 * 身份管理：distinct_id 恒为 anonymous_id；
 * identify(user_id) 绑定（绑定落库由服务端按 token 裁定），reset() 换匿名身份。
 */
export class IdentityManager {
  private _t_state!: IdentityState
  private _t_canPersist: boolean

  private _t_kv: ReturnType<typeof jsonSlot<IdentityState>>

  constructor(
    kv: KeyValueStore,
    storageKey: string,
    shouldPersist = true
  ) {
    this._t_kv = jsonSlot(kv, storageKey)
    this._t_canPersist = shouldPersist
    const saved = this._t_kv()
    if (!saved?.a) this.reset()
    else this._t_state = { a: saved.a, u: saved.u ?? null }
  }

  /** 延迟启用持久化（consent 授权 / optIn 后落盘，此前零写入） */
  enablePersist(): void {
    if (!this._t_canPersist) {
      this._t_canPersist = true
      this._t_persist()
    }
  }

  get distinctId(): string {
    return this._t_state.a
  }

  get userId(): string | number | null {
    return this._t_state.u
  }

  identify(userId: string | number): void {
    this._t_state.u = userId
    this._t_persist()
  }

  /** 登出/切换账号：清空登录身份并更换 anonymous_id，避免串号 */
  reset(persist = true): void {
    this._t_state = { a: uuid(), u: null }
    this._t_canPersist &&= persist
    this._t_persist()
  }

  private _t_persist(): void {
    if (this._t_canPersist) this._t_kv(this._t_state)
  }
}
