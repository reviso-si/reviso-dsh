import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before } from 'node:test'
import { apply } from '../index.js'

let server
export let baseUrl
export const captured = []
export const state = {
  unauthorizedOnce: false, duplicateDocuments: [], duplicateQueryStatus: 200,
  documentKind: 'html_deck', updateStatus: 201,
  updateResponse: { document_id: 'doc_123', version_id: 'ver_updated', workspace_id: 'wsp_personal' },
}

before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      captured.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: raw === ''
          ? null
          : String(req.headers['content-type'] || '').includes('application/json')
            ? JSON.parse(raw)
            : raw,
      })
      const [status, payload] = reply(req.url, raw)
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
})

function reply(path, raw) {
  switch (path) {
    case '/oauth/token':
      return [200, { access_token: 'rak_refreshed', refresh_token: 'rft_refreshed', expires_in: 3600 }]
    case '/api/workspaces':
      return [200, { workspaces: [{ workspace_id: 'wsp_cli', workspace_type: 'personal' }] }]
    case '/api/agent-connection/self':
      return [200, { connection: { id: state.connectionId ?? 'con_cli', workspace_id: 'wsp_cli' } }]
    case '/api/documents?session_key=dsh%3Asess_123':
      return [state.duplicateQueryStatus, state.duplicateQueryStatus === 200
        ? { documents: state.duplicateDocuments } : { error: 'lookup failed' }]
    case '/api/decks/validate':
      return [200, { status: 'pass' }]
    case '/api/documents/doc_123/latest-content':
      return [200, { document_id: 'doc_123', document_kind: state.documentKind, version_id: 'ver_1' }]
    case '/api/documents/doc_123/agent-update':
      return [state.updateStatus, state.updateStatus < 300 ? state.updateResponse
        : { error: { code: 'CAS_CONFLICT', message: 'base_version_changed' } }]
    case '/api/documents/doc_123/assets':
      return [201, { asset_id: 'ast_123', url: '/api/documents/doc_123/assets/ast_123',
        content_type: 'image/png', size_bytes: 68 }]
    case '/api/documents':
      if (state.unauthorizedOnce) {
        state.unauthorizedOnce = false
        return [401, { error: 'expired' }]
      }
      return [201, { document_id: 'doc_123', review_url: '/documents/doc_123',
        version_id: 'ver_created', workspace_id: JSON.parse(raw).workspace_id || 'wsp_personal' }]
    default:
      return [404, { error: 'not found' }]
  }
}

export function registerTool(credentials) {
  let tool
  apply({
    tools: { register(definition) { tool = definition; return () => {} } },
    credentials,
  })
  assert.ok(tool, 'host plugin must register reviso_publish')
  return tool
}

export function execContext(sessionId = 'sess_123') {
  return {
    agent: { session: { header: { id: sessionId } } },
    signal: new AbortController().signal,
  }
}

export function credentialProvider(values) {
  return {
    resolve: async ref => values[ref] === undefined
      ? undefined
      : { value: values[ref], source: 'test' },
    set: async (ref, value) => { values[ref] = value },
    unset: async ref => { delete values[ref] },
  }
}
