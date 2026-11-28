import { createHash } from 'node:crypto'
import { parse } from 'parse5'

const SRC_VALUE = /^src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/diu
const DATA_URI = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.*)$/is
const ASSET_URL = /^\/api\/documents\/[^/\s]+\/assets\/[^/\s]+$/u
const MAX_DECODED = 5 * 1024 * 1024

function decodedBytes(encoded) {
  const match = /^([A-Za-z0-9+/]*)(=*)$/u.exec(encoded)
  if (!match || match[0].length !== encoded.length || (!match[1] && match[2])) return null
  const remainder = match[1].length % 4
  if (remainder === 1 || (remainder && match[2].length !== 4 - remainder)) return null
  return Buffer.from(encoded, 'base64')
}

export function findEmbeddedImages(content) {
  if (typeof content !== 'string') throw new TypeError('deck content must be a string')
  const doc = parse(content, { sourceCodeLocationInfo: true })
  const nodes = [doc]
  const images = []
  while (nodes.length) {
    const node = nodes.pop()
    if (node.tagName === 'img') {
      const image = embeddedSource(content, node)
      if (image) images.push(image)
    }
    const children = (node.content ?? node).childNodes || []
    for (let i = children.length - 1; i >= 0; i--) nodes.push(children[i])
  }
  return images.sort((a, b) => a.start - b.start)
}

function embeddedSource(content, node) {
  const value = node.attrs.find(attr => attr.name === 'src')?.value.trim()
  const match = value && DATA_URI.exec(value)
  if (!match) return
  const mime = match[1].toLowerCase()
  const encoded = match[2]
  const data = decodedBytes(encoded)
  if (!data) throw new Error(`embedded ${mime} is not valid base64`)
  if (data.length === 0) throw new Error(`embedded ${mime} is empty`)
  if (data.length > MAX_DECODED) {
    throw new Error(`embedded ${mime} is ${data.length} bytes; maximum upload image size is ${MAX_DECODED} bytes`)
  }
  const { startOffset, endOffset } = node.sourceCodeLocation.attrs.src
  const span = SRC_VALUE.exec(content.slice(startOffset, endOffset))?.indices.slice(1).find(Boolean)
  if (!span) throw new Error('could not locate the embedded image source')
  const [start, end] = span.map(pos => startOffset + pos)
  const digest = createHash('sha256').update(data).digest('hex')
  return { mime, encoded, digest, start, end, rawUri: content.slice(start, end) }
}

export function rewriteEmbeddedImages(content, uploads, images = findEmbeddedImages(content)) {
  if (images.length !== uploads.length) {
    throw new Error('upload count does not match embedded image count')
  }
  const pieces = []
  let cursor = 0
  let previousEnd = -1
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index]
    const url = String(uploads[index] || '')
    if (image.start < previousEnd || image.end < image.start) {
      throw new Error('embedded image positions overlap')
    }
    if (image.rawUri !== content.slice(image.start, image.end)) {
      throw new Error('embedded image positions changed during upload')
    }
    if (!ASSET_URL.test(url)) throw new Error('upload returned an invalid asset URL')
    pieces.push(content.slice(cursor, image.start), url)
    cursor = image.end
    previousEnd = image.end
  }
  pieces.push(content.slice(cursor))
  return pieces.join('')
}

export function uploadOperationId(baseOperationId, index, image) {
  return `${baseOperationId}-asset-${index}-${image.digest.slice(0, 24)}`.slice(0, 120)
}

export function draftDeckContent(title) {
  const escaped = String(title || 'Document')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return '<div class="hr-deck" data-aspect-ratio="16:9" '
    + 'data-contract-version="html-deck/1">'
    + '<section class="hr-slide" data-slide-id="s01">'
    + `<h1>${escaped}</h1><p>Uploading images...</p>`
    + '</section></div>'
}
