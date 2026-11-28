import { createHash, randomUUID } from 'node:crypto'
import { createOAuthBridge } from './host/oauth.js'
import { readCredential } from './host/credentials.js'
import { draftDeckContent, findEmbeddedImages } from './host/deck-assets.js'
import { isHtmlFormat, resolveDeckFormat } from './host/deck-format.js'
import { reserveDeck, finishDeck } from './host/pending-deck.js'
import { assertPublishBodySize, latestDocument, postDocument, postUpdate,
  preflightCreate, preflightImages, uploadEmbeddedImages } from './host/publish-http.js'
import { markPublished } from './host/generation.js'

export { assertPublishBodySize, publishBodyLimit } from './host/publish-http.js'

/**
 * Host half for reviso-dsh.
 *
 * The model-facing publish tool lives here, not in the client, so the Reviso
 * credential never enters the browser or an agent child process. The tool
 * reads the DSH credential refs (or the Reviso CLI OAuth login), resolves the
 * calling agent session, and posts the document with `source_kind=dsh` plus
 * that session id. Reviso then archives it into the personal workspace's
 * top-level `dsh` folder.
 */
export const name = 'reviso-dsh'
export const inject = ['tools', 'credentials']

const publishParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['content'],
  properties: {
    title: { type: 'string', description: 'Document title.' },
    content: { type: 'string', description: 'Full document content.' },
    document_id: {
      type: 'string',
      description: 'Existing Reviso document id to update. Requires base_version_id.',
    },
    base_version_id: {
      type: 'string',
      description: 'Current version id to update from. Requires document_id.',
    },
    allow_duplicate: {
      type: 'boolean',
      description: 'Allow creating another active document with the same title in this session.',
    },
    upload_images: {
      type: 'boolean',
      description: 'For html_deck content, upload embedded data:image images and rewrite them to hosted asset URLs (default true).',
    },
    source_format: {
      type: 'string',
      description: 'Reviso source format. A standalone HTML slide deck defaults to html. Other content defaults to markdown.',
    },
    description: {
      type: 'string',
      description: 'Version description. Defaults to an agent publish note.',
    },
    document_kind: {
      type: 'string',
      description: 'Optional Reviso document kind.',
    },
    deck_contract_version: {
      type: 'string',
      description: 'Optional deck contract version.',
    },
    parent_id: {
      type: 'string',
      description: 'Optional explicit parent resource id. Omit to use the dsh source folder.',
    },
  },
}

const publishOutput = {
  type: 'object',
  additionalProperties: false,
  required: ['document_id', 'review_url', 'workspace_id', 'updated', 'version_id'],
  properties: {
    document_id: { type: 'string' },
    review_url: { type: 'string' },
    workspace_id: { type: 'string' },
    updated: { type: 'boolean' },
    version_id: { type: 'string' },
  },
}

/**
 * Register the Reviso publish tool on the Host. Fail-soft like the client half:
 * a registration problem must not take down the host boot.
 * @param ctx - Host plugin context.
 */
export function apply(ctx, config = {}) {
  try {
    ctx.tools.register(revisoPublishTool(ctx))
  } catch (err) {
    console.warn('[reviso-dsh] host tool registration failed:', err)
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], webCtx => {
      const register = () => createOAuthBridge(webCtx, { embedOrigin: config.embedOrigin })
      if (typeof webCtx.effect === 'function') {
        webCtx.effect(register, 'reviso-dsh oauth bridge')
      } else {
        register()
      }
    })
  }
}

function revisoPublishTool(ctx) {
  return {
    name: 'reviso_publish',
    description: 'Publish a document to Reviso so a human can review it. '
      + 'The document is always bound to the current DSH session and archived '
      + 'under My Documents/dsh.',
    parameters: publishParameters,
    output: {
      schema: publishOutput,
      render: (_args, value) => [{
        type: 'text',
        text: `${value.updated ? 'Updated in' : 'Published to'} Reviso: ${value.review_url || value.document_id}`,
      }],
    },
    execute: (args, exec) => publish(ctx, args, exec),
  }
}

async function publish(ctx, args, exec) {
  const sessionId = exec?.agent?.session?.header?.id
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('reviso_publish must run inside an agent session')
  }
  const documentId = String(args.document_id || '').trim()
  const base = String(args.base_version_id || '').trim()
  if (Boolean(documentId) !== Boolean(base)) {
    throw new Error('document_id and base_version_id must be provided together')
  }
  if (documentId) {
    if (args.document_kind !== undefined) throw new Error('document_kind can only be supplied when creating a document')
    if (args.parent_id) throw new Error('parent_id can only be supplied when creating a document')
    if (args.allow_duplicate !== undefined) throw new Error('allow_duplicate can only be supplied when creating a document')
  } else if (typeof args.title !== 'string' || !args.title.trim()) {
    throw new Error('title is required when creating a document')
  }
  if (!documentId) args = resolveDeckFormat(args)
  const isNewDeck = !documentId && args.source_format === 'html' && args.document_kind === 'html_deck'
  const images = isNewDeck && args.upload_images !== false ? findEmbeddedImages(args.content) : []
  const id = publishOperationId(exec, args, sessionId, images.length > 0 && args.allow_duplicate)
  const credential = await readCredential(ctx)
  const client = { ctx, credential, signal: exec?.signal }
  const result = documentId
    ? await updateDocument(client, args, documentId, base, id, sessionId)
    : await createDocument(client, args, sessionId, images, id)
  markPublished(credential.server, credential.workspaceId)
  return result
}

function publishResult(credential, response, updated) {
  const id = String(response.document_id || '')
  return {
    document_id: id,
    review_url: canonicalReviewUrl(credential.server, id, response.review_url),
    workspace_id: String(response.workspace_id || credential.workspaceId),
    updated,
    version_id: String(response.version_id || ''),
  }
}

async function updateDocument(client, args, documentId, base, id, sessionId) {
  const { credential, signal } = client
  const mayUpload = args.upload_images !== false && /<(?:img|style)\b/i.test(args.content) && /data:|&/i.test(args.content)
  const needsFormat = mayUpload && args.source_format === undefined
  const target = needsFormat || args.deck_contract_version !== undefined
    ? await latestDocument(credential, documentId, signal) : undefined
  if (args.deck_contract_version !== undefined && target.document_kind !== 'html_deck') {
    throw new Error('deck_contract_version is only valid for an html_deck document; '
      + `document ${documentId} is ${String(target.document_kind || 'not a deck')}`)
  }
  const format = args.source_format ?? target?.source_format
  const mayHaveImages = mayUpload && isHtmlFormat(format)
  const deck = mayHaveImages ? resolveDeckFormat({ ...args, source_format: format }) : args
  const isDeck = deck.document_kind === 'html_deck' || target?.document_kind === 'html_deck'
  const images = mayHaveImages
    ? findEmbeddedImages(args.content).filter(image => isDeck || !image.css) : []
  let content = args.content
  let pending
  if (images.length) {
    let reusable = {}
    pending = await reserveDeck(credential, sessionId, args, id, async () => {
      if (isDeck) {
        reusable = await preflightImages(client, deck, { document_id: documentId }, images)
      }
    })
    id = pending.operationId
    content = await uploadEmbeddedImages(client, documentId, content, images, id, reusable, pending)
  }
  const body = { content, base_version_id: base,
    description: args.description || 'Published from DeepSeek Harness', operation_id: id }
  if (args.source_format !== undefined) body.source_format = args.source_format
  assertPublishBodySize(body)
  const result = await postUpdate(client, documentId, body)
  const published = publishResult(credential, { ...result, document_id: result.document_id || documentId }, true)
  if (pending) await finishDeck(pending)
  return published
}

async function createDocument(client, args, sessionId, images, id) {
  const { credential, signal } = client
  const preflight = async () => {
    await preflightCreate(credential, sessionId, args, signal)
    if (images.length) await preflightImages(client, args, {
      workspace_id: credential.workspaceId, ...(args.parent_id ? { parent_id: args.parent_id } : {}) }, images)
  }
  const body = {
    title: args.title, source_format: args.source_format || 'markdown',
    description: args.description || 'Published from DeepSeek Harness',
    workspace_id: credential.workspaceId, source_kind: 'dsh', source_session_id: sessionId,
    operation_id: id, content: images.length ? draftDeckContent(args.title) : args.content,
  }
  if (args.document_kind !== undefined) body.document_kind = args.document_kind
  if (args.deck_contract_version !== undefined) body.deck_contract_version = args.deck_contract_version
  if (args.parent_id) body.parent_id = args.parent_id
  assertPublishBodySize(body)
  let pending
  if (images.length) {
    pending = await reserveDeck(credential, sessionId, args, id, preflight)
    body.operation_id = pending.operationId
  } else {
    await preflight()
  }
  let created
  try {
    created = await postDocument(client, body)
  } catch (error) {
    if (pending && [400, 413, 422].includes(error.status)) await finishDeck(pending)
    throw error
  }
  if (images.length) created = await finishUpload(client, args.content, images, created, body, pending)
  const result = publishResult(credential, created, false)
  if (pending) await finishDeck(pending)
  return result
}

async function finishUpload(client, source, images, created, draft, pending) {
  const doc = created.document_id
  if (!doc || !created.version_id) throw new Error('Reviso draft create response had no document/version id')
  if (pending?.htmlOnly) images = findEmbeddedImages(source, { legacy: true })
  const content = await uploadEmbeddedImages(client, doc, source, images, draft.operation_id,
    pending?.legacy ? null : {}, pending)
  const body = { content, base_version_id: created.version_id, description: draft.description,
    source_format: draft.source_format, operation_id: draft.operation_id + '-final',
    document_kind: draft.document_kind, deck_contract_version: draft.deck_contract_version }
  assertPublishBodySize(body)
  const final = await postUpdate(client, doc, body)
  return { ...created, document_id: doc, version_id: final.version_id,
    review_url: final.review_url || created.review_url, workspace_id: final.workspace_id || created.workspace_id }
}

function publishOperationId(exec, args, sessionId, separateCopy) {
  const replay = typeof exec?.callId === 'string' && exec.callId !== ''
    ? exec.callId
    : separateCopy ? randomUUID() : `${sessionId}:${args.document_id || ''}:${args.base_version_id || ''}:${args.title || ''}:${args.content || ''}`
  return `op_${createHash('sha256').update(replay).digest('hex').slice(0, 40)}`
}

function canonicalReviewUrl(server, documentId, explicit) {
  if (documentId === '') throw new Error('Reviso publish response had no document_id')
  if (typeof explicit === 'string' && explicit !== '') {
    try {
      const candidate = new URL(explicit, `${server}/`)
      const expectedOrigin = new URL(server).origin
      if (candidate.origin !== expectedOrigin) throw new Error('origin mismatch')
      return explicit
    } catch {
      throw new Error('Reviso publish response had an invalid review_url')
    }
  }
  const match = /^doc_([0-9a-f]{12})$/u.exec(documentId)
  return new URL(`/documents/${match ? match[1] : encodeURIComponent(documentId)}`, `${server}/`).toString()
}
