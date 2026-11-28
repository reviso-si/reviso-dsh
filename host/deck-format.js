import { parse } from 'parse5'

const ignored = new Set(['meta', 'link', 'base', 'title', 'template', 'script', 'style', 'pre', 'code', 'textarea'])

function deckRoot(content, html) {
  if (!html && !content.trimStart().startsWith('<')) return
  if (!content.includes('hr-deck') && !content.includes('&')) return
  const document = parse(content)
  const body = document.childNodes.find(node => node.tagName === 'html')?.childNodes
    .find(node => node.tagName === 'body')
  const pending = [...(body?.childNodes || [])].reverse()
  while (pending.length) {
    const node = pending.pop()
    if (node.nodeName === '#comment' || ignored.has(node.tagName)) continue
    if (node.nodeName === '#text') {
      // Without an explicit HTML format, prose or a Markdown fence wins.
      if (!html && node.value.trim()) return
      continue
    }
    if (node.tagName === 'div') {
      const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]))
      if (attrs.class?.split(/\s+/u).includes('hr-deck')) return attrs
    }
    const children = node.childNodes || []
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index])
  }
}

export function isHtmlFormat(format) {
  return ['html', 'htm'].includes(format?.trim().toLowerCase())
}

export function resolveDeckFormat(args) {
  const html = isHtmlFormat(args.source_format)
  if (args.source_format && !html) return args
  if (args.document_kind === 'document') return args
  const root = deckRoot(args.content, html)
  if (!root && args.document_kind !== 'html_deck') return args
  return { ...args, source_format: 'html', document_kind: 'html_deck',
    deck_contract_version: args.deck_contract_version ?? (root?.['data-contract-version'] || 'html-deck/1') }
}
