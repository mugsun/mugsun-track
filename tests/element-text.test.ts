// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { createIsMasked, elementText } from '../src/plugins/element-text'

describe('elementText 可见文本与隐私边界', () => {
  const masked = createIsMasked(['[', '.v1'])
  it.each([
    'data-track-mask', 'data-track-exclude', 'contenteditable',
    'contenteditable="true"', 'contenteditable="plaintext-only"', 'class="v1"'
  ])('跳过 %s 整棵子树，直接访问其后代也返回空串', (attribute) => {
    const el = document.createElement('div')
    el.innerHTML = ` v<span ${attribute}><b>v1</b></span><i>1</i> `
    expect(elementText(el, masked)).toBe('v1')
    expect(elementText(el.querySelector('b')!, masked)).toBe('')
  })

  it('密码框、表单项和脚本不贡献文本，显式 contenteditable=false 的普通文本保留', () => {
    const el = document.createElement('div')
    el.innerHTML = '<input type="password" value="v1"><textarea>v1</textarea>' +
      '<select><option>v1</option></select><script>v1</script><style>v1</style>' +
      '<noscript>v1</noscript><i contenteditable="false">s1</i>'
    const password = el.querySelector('input')!
    expect(masked(password)).toBe(true)
    expect(elementText(password, masked)).toBe('')
    expect(elementText(el, masked)).toBe('s1')
  })

  it('无效的自定义选择器不影响后续规则和硬屏蔽', () => {
    const el = document.createElement('div')
    el.innerHTML = '<b class="v1">s1</b><i data-track-mask>v1</i>v1'
    expect(masked(el.querySelector('b')!)).toBe(true)
    expect(masked(el.querySelector('i')!)).toBe(true)
    expect(elementText(el, masked)).toBe('v1')
  })

  it('先过滤再 trim，默认及自定义截断均保全代理对', () => {
    const el = document.createElement('div')
    const prefix = 'v'.repeat(63)
    el.innerHTML = `  <i data-track-mask>v1</i>${prefix}<b>𠮷</b>s1 `
    expect(elementText(el, masked)).toBe(prefix)
    expect(elementText(el, masked, 65)).toBe(prefix + '𠮷')
    expect(elementText(el, masked, 0)).toBe('')
  })
})
