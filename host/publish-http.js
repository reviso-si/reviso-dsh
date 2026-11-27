import { readCredential } from './credentials.js'
import { rewriteEmbeddedImages, uploadOperationId } from './deck-assets.js'
import { errorFromResponse, messageOf } from './errors.js'

const REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_MAX_PUBLISH_JSON_BYTES = 37_748_736

export async function uploadEmbeddedImages(ctx, documentId, content, images, credential, baseOperationId, callerSignal) {
  const uploads = []
  let current = credential
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index]
    const body = {
      content_type: image.mime,
      data_base64: image.encoded,
      file_name: `image-${index + 1}.${image.mime.split('/')[1].replace('jpeg', 'jpg')}`,
      operation_id: uploadOperationId(baseOperationId, index, image),
    }
    const path = `/api/documents/${encodeURIComponent(documentId)}/assets`
    let result = await requestAttempt(current, 'POST', path, body, callerSignal, body.operation_id)
    if (result.status === 401 && current.refreshToken !== '') {
      current = await readCredential(ctx, { forceRefresh: true })
      result = await requestAttempt(current, 'POST', path, body, callerSignal, body.operation_id)
    }
    if (result.status < 200 || result.status >= 300) {
      throw errorFromResponse(result.status, result.text)
    }
    let payload
    try {
      payload = JSON.parse(result.text)
    } catch {
      throw new Error('Reviso image upload returned invalid JSON')
    }
    const url = String(payload?.url || '')
    if (url === '') throw new Error('Reviso image upload returned no asset URL')
    uploads.push(url)
  }
  return rewriteEmbeddedImages(content, uploads)
}

export async function postDocument(ctx, credential, body, callerSignal, operationId) {
  let current = credential
  let result = await publishAttempt(current, body, callerSignal, '/api/documents', operationId)
  if (result.status === 401 && current.refreshToken !== '') {
    current = await readCredential(ctx, { forceRefresh: true })
    result = await publishAttempt(current, body, callerSignal, '/api/documents', operationId)
  }
  return parseSuccessfulPublish(result)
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
      versionNo == null && versionId !== '' ? `version: ${versionId}` : '',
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

export async function postUpdate(ctx, credential, documentId, body, callerSignal, operationId) {
  let current = credential
  const path = `/api/documents/${encodeURIComponent(documentId)}/agent-update`
  let result = await publishAttempt(current, body, callerSignal, path, operationId)
  if (result.status === 401 && current.refreshToken !== '') {
    current = await readCredential(ctx, { forceRefresh: true })
    result = await publishAttempt(current, body, callerSignal, path, operationId)
  }
  return parseSuccessfulPublish(result)
}

async function publishAttempt(credential, body, callerSignal, path = '/api/documents', operationId = '') {
  return requestAttempt(credential, 'POST', path, body, callerSignal, operationId)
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
      `payload ${mb(sizeBytes)}MB exceeds publish limit ${mb(limitBytes)}MB`
      + ' - reduce embedded images (reference uploaded assets instead of base64 data URIs) or split the content',
    )
  }
  return sizeBytes
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1)
}

async function requestAttempt(credential, method, path, body, callerSignal, operationId = '') {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const signal = callerSignal === undefined
    ? controller.signal
    : AbortSignal.any([callerSignal, controller.signal])
  const headers = {
    Accept: 'application/json',
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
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
