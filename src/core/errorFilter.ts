import { attempt } from './utils'
import type { ResolvedTrackOptions } from '../types'

type ErrorFlags = { name?: string; handled?: boolean; expected?: boolean } | null | undefined

/**
 * 错误是否应被忽略（不上报 $error）。
 * skipHandledErrors 为 true 时（默认 false）跳过 name==='HttpError' 与 handled/expected 标记的错误；
 * 再按 ignoreErrors（字符串子串 / RegExp / 谓词）匹配。谓词抛错按不忽略处理
 */
export function isIgnoredError(
  options: Pick<ResolvedTrackOptions, 'ignoreErrors' | 'skipHandledErrors'>,
  error: unknown,
  message: string
): boolean {
  if (options.skipHandledErrors && (
    (error as ErrorFlags)?.name === 'HttpError' ||
    (error as ErrorFlags)?.handled === true ||
    (error as ErrorFlags)?.expected === true
  )) return true
  const rules = options.ignoreErrors
  if (typeof rules === 'function') return attempt(() => rules(error, message)) === true
  return !!rules?.some((r) => typeof r === 'string' ? message.includes(r) : new RegExp(r).test(message))
}
