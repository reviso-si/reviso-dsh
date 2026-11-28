import { savedUploads, saveUpload } from './pending-deck.js'
import { readCredential } from './credentials.js'
import { compactValidation, rewriteEmbeddedImages, uploadOperationId } from './deck-assets.js'
import { errorFromResponse, messageOf, RevisoApiError } from './errors.js'

const REQUEST_TIMEOUT_MS = 30_000
const DECK_REQUEST_TIMEOUT_MS = 200_000
const DEFAULT_MAX_PUBLISH_JSON_BYTES = 37_748_736
const MANIFEST_ALLOWANCE = 40 * 1024 * 1024 + 64 * 1024

export async function preflightImages(client, args, scope, images) {
  const body = { content: args.content, source_format: 'html', document_kind: 'html_deck',
    deck_contract_version: args.deck_contract_version ?? 'html-deck/1', image_mode: 'upload', ...scope }
  if (images.some(image => image.css) || Buffer.byteLength(JSON.stringify(body)) > publishBodyLimit()) {
    Object.assign(body, compactValidation(args.content, images))
  }
  assertPublishBodySize(body, publishBodyLimit() + (body.embedded_assets ? MANIFEST_ALLOWANCE : 0))
  const result = await postJson(client, '/api/decks/validate', body, '', DECK_REQUEST_TIMEOUT_MS)
  if (result.status !== 'pass') {
    const diagnostics = result.diagnostics || []
    const issues = diagnostics.filter(item => !item.severity || item.severity === 'error')
    const messages = issues.map(item => [item.code, item.slide_id, item.message, item.fix_hint].filter(Boolean).join(' '))
    throw new RevisoApiError(422, messages.join('\n') || 'Deck validation failed', { details: { diagnostics } })
  }
  return result.usage?.reusable_assets || {}
}

export async function uploadEmbeddedImages(client, documentId, content, images, operationId, reusable = {}, pending) {
  const uploads = []
  const known = reusable && new Map(Object.entries(reusable).filter(([, url]) =>
    typeof url === 'string' && /\/ast_[0-9a-f]{12}$/u.test(url) && sameDocumentAsset(url, documentId)))
  const saved = pending ? await savedUploads(pending) : {}
  const path = `/api/documents/${encodeURIComponent(documentId)}/assets`
  for (const [index, image] of images.entries()) {
    const key = pending?.legacy ? index + '-' + image.digest : image.digest
    let url = saved[key] || known?.get(image.digest)
    if (!sameDocumentAsset(url, documentId)) {
      const body = { content_type: image.mime, data_base64: image.encoded,
        file_name: `image-${index + 1}.${image.mime.split('/')[1].replace('jpeg', 'jpg')}`,
        operation_id: uploadOperationId(operationId, index, image) }
      const result = await postJson(client, path, body, body.operation_id)
      url = result.url
      if (!sameDocumentAsset(url, documentId)) throw new Error('Image upload returned an invalid URL for this document')
      known?.set(image.digest, url)
    }
    if (pending && saved[key] !== url) {
      await saveUpload(pending, key, url)
      saved[key] = url
    }
    uploads.push(url)
  }
  return rewriteEmbeddedImages(content, uploads, images)
}

function sameDocumentAsset(url, documentId) {
  const match = typeof url === 'string' && /^\/api\/documents\/([a-z0-9_]+)\/assets\/ast_[0-9a-f]+$/u.exec(url)
  return match && match[1].replace(/^doc_/u, '') === documentId.replace(/^doc_/u, '')
}

export function postDocument(client, body) {
  return postJson(client, '/api/documents', body, body.operation_id, DECK_REQUEST_TIMEOUT_MS)
}

export async function preflightCreate(credential, sessionId, args, callerSignal) {
  if (args.allow_duplicate === true) return
  const query = new URLSearchParams({ session_key: `dsh:${sessionId}` })
  let rows
  try {
    const response = await requestAttempt(credential, 'GET', `/api/documents?${query}`, undefined, callerSignal)
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status}`)
    }
    const payload = JSON.parse(response.text)
    rows = Array.isArray(payload.documents) ? payload.documents : []
  } catch (error) {
    console.warn('[reviso-dsh] duplicate-title preflight failed; allowing create:', messageOf(error))
    return
  }
  const title = typeof args.title === 'string' ? args.title.trim() : ''
  const duplicate = rows.find(row => (
    row
    && row.archived_at == null
    && String(row.title || '').trim() === title
  ))
  if (duplicate) {
    const documentId = String(duplicate.document_id || duplicate.id || 'unknown')
    const versionNo = duplicate.version_no
    const versionId = String(duplicate.current_version_id || duplicate.version_id || '')
    const updatedAt = String(duplicate.updated_at || duplicate.created_at || '')
    const metadata = [
      `document_id: ${documentId}`,
      versionNo == null ? '' : `version_no: ${versionNo}`,
      versionId !== '' ? `version: ${versionId}` : '',
      updatedAt === '' ? '' : `updated_at: ${updatedAt}`,
    ].filter(Boolean).join(', ')
    throw new Error(
      `An active Reviso document titled "${title}" already exists in this session (${metadata}). `
      + 'Update it with document_id and base_version_id, or pass allow_duplicate=true to create another.',
    )
  }
}

export async function latestDocument(credential, documentId, callerSignal) {
  const response = await requestAttempt(
    credential,
    'GET',
    `/api/documents/${encodeURIComponent(documentId)}/latest-content`,
    undefined,
    callerSignal,
  )
  if (response.status < 200 || response.status >= 300) {
    throw errorFromResponse(response.status, response.text)
  }
  let payload
  try {
    payload = JSON.parse(response.text)
  } catch {
    throw new Error('Reviso publish failed: latest document metadata was not valid JSON')
  }
  return payload
}

export function postUpdate(client, documentId, body) {
  const path = `/api/documents/${encodeURIComponent(documentId)}/agent-update`
  return postJson(client, path, body, body.operation_id, DECK_REQUEST_TIMEOUT_MS)
}

async function postJson(client, path, body, operation, timeout) {
  let result = await requestAttempt(client.credential, 'POST', path, body, client.signal, operation, timeout)
  if (result.status === 401 && client.credential.refreshToken !== '') {
    const fresh = await readCredential(client.ctx, { forceRefresh: true })
    if (fresh.server !== client.credential.server || fresh.workspaceId !== client.credential.workspaceId
        || (client.credential.connectionId && fresh.connectionId !== client.credential.connectionId)) {
      throw new Error('The active Reviso connection changed during the operation')
    }
    client.credential = fresh
    result = await requestAttempt(fresh, 'POST', path, body, client.signal, operation, timeout)
  }
  return parseSuccessfulPublish(result)
}

function parseSuccessfulPublish(result) {
  if (result.status < 200 || result.status >= 300) {
    throw errorFromResponse(result.status, result.text)
  }
  try {
    const value = JSON.parse(result.text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    throw new Error('Reviso publish failed: response was not valid JSON')
  }
}

/**
 * Byte ceiling for one publish request, mirroring the server-side
 * REVISO_MAX_PUBLISH_JSON_BYTES limit.
 * @param env - Environment map, injectable for tests.
 * @returns Positive integer byte limit for the serialized request body.
 */
export function publishBodyLimit(env = process.env) {
  const parsed = Number(env.REVISO_MAX_PUBLISH_JSON_BYTES)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PUBLISH_JSON_BYTES
}

/**
 * Reject a publish body that the server would bounce for size, so an
 * oversized deck fails with an actionable message instead of the server's
 * opaque "request body too large".
 * @param body - Request body exactly as it will be sent.
 * @param limitBytes - Byte ceiling; defaults to publishBodyLimit().
 * @returns Serialized UTF-8 body size in bytes.
 */
export function assertPublishBodySize(body, limitBytes = publishBodyLimit()) {
  const sizeBytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
  if (sizeBytes > limitBytes) {
    throw new Error(
      `payload ${sizeBytes} bytes (${mb(sizeBytes)}MB) exceeds publish limit ${limitBytes} bytes (${mb(limitBytes)}MB)`
      + ' - reduce embedded images (reference uploaded assets instead of base64 data URIs) or split the content',
    )
  }
  return sizeBytes
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1)
}

async function requestAttempt(credential, method, path, body, callerSignal, operationId = '', timeout = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const signal = callerSignal === undefined
    ? controller.signal
    : AbortSignal.any([callerSignal, controller.signal])
  const headers = {
    Accept: 'application/json',
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (path === '/api/decks/validate' && body?.embedded_assets) headers['X-Reviso-Deck-Manifest'] = '1'
  if (operationId !== '') headers['Idempotency-Key'] = operationId
  headers.Authorization = `Bearer ${credential.token}`
  try {
    const response = await fetch(`${credential.server}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    })
    return { status: response.status, text: await response.text(), headers: response.headers }
  } finally {
    clearTimeout(timer)
  }
}
