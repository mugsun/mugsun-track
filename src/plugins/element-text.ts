import { truncate } from '../core/utils'

const ALWAYS_MASK = 'input[type="password"], [data-track-mask]'
const NO_TEXT = [
  'input', 'textarea', 'select', 'option', 'script', 'style', 'noscript',
  '[data-track-exclude]', '[contenteditable]:not([contenteditable="false"])'
].join(',')

export function createIsMasked(selectors: string[]) {
  // 自定义选择器逐条检查，非法项不能使其他屏蔽规则失效。
  return (el: Element): boolean =>
    !!el.closest(ALWAYS_MASK) || selectors.some((selector) => {
      try {
        return !!el.closest(selector)
      } catch {
        return false
      }
    })
}

/** 先跳过整棵受保护子树，再按文档顺序合并文字，保留原有 trim / 截断语义。 */
export function elementText(el: Element, isMasked: (node: Element) => boolean, max = 64): string {
  if (el.closest(NO_TEXT) || isMasked(el)) return ''
  const nodes = NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT
  const walker = el.ownerDocument.createTreeWalker(el, nodes, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT
      const child = node as Element
      return child.matches(NO_TEXT) || isMasked(child)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_SKIP
    }
  })
  let text = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    text += node.nodeValue
  }
  return truncate(text.trim(), max)
}
