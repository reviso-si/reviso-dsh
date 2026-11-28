import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseUrl, captured, credentialProvider, execContext, registerTool, state } from './host-fixture.mjs'

test('updates an existing document without create-only fields or a default source format', async () => {
  captured.length = 0
  state.documentKind = 'html_deck'
  state.updateStatus = 201
  state.updateResponse = {
    document_id: 'doc_123',
    review_url: `${baseUrl}/documents/doc_123`,
    version_id: 'ver_updated',
    workspace_id: 'wsp_personal',
  }
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))

  const result = await tool.execute({
    title: 'Ignored on update',
    content: '# Revised',
    document_id: 'doc_123',
    base_version_id: 'ver_1',
    deck_contract_version: 'html-deck/1',
  }, execContext('sess_123'))

  assert.deepEqual(result, {
    document_id: 'doc_123',
    review_url: `${baseUrl}/documents/doc_123`,
    workspace_id: 'wsp_personal',
    updated: true,
    version_id: 'ver_updated',
  })
  assert.deepEqual(captured.map(row => row.url), [
    '/api/agent-connection/self',
    '/api/documents/doc_123/latest-content',
    '/api/documents/doc_123/agent-update',
  ])
  assert.deepEqual(captured[2].body, {
    content: '# Revised',
    base_version_id: 'ver_1',
    description: 'Published from DeepSeek Harness',
    operation_id: captured[2].body.operation_id,
  })
  assert.match(captured[2].body.operation_id, /^op_/)
  assert.equal(Object.hasOwn(captured[2].body, 'deck_contract_version'), false)
})

test('update preserves an explicit source format', async () => {
  captured.length = 0
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))
  await tool.execute({
    content: '<p>Revised</p>',
    document_id: 'doc_123',
    base_version_id: 'ver_1',
    source_format: 'html',
    description: 'Fresh HTML',
  }, execContext('sess_123'))
  const update = captured.find(row => row.url === '/api/documents/doc_123/agent-update')
  assert.deepEqual(update.body, {
    content: '<p>Revised</p>',
    base_version_id: 'ver_1',
    description: 'Fresh HTML',
    source_format: 'html',
    operation_id: update.body.operation_id,
  })
  assert.match(update.body.operation_id, /^op_/)
})

test('rejects deck contract updates for a non-deck document before POST', async () => {
  captured.length = 0
  state.documentKind = 'document'
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))
  try {
    await assert.rejects(
      () => tool.execute({
        content: '# Revised',
        document_id: 'doc_123',
        base_version_id: 'ver_1',
        deck_contract_version: 'html-deck/1',
      }, execContext('sess_123')),
      /only valid for an html_deck document/,
    )
    assert.deepEqual(captured.map(row => row.url), [
      '/api/agent-connection/self',
      '/api/documents/doc_123/latest-content',
    ])
  } finally {
    state.documentKind = 'html_deck'
  }
})

test('rejects partial update identity before making a request', async () => {
  captured.length = 0
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))
  await assert.rejects(
    () => tool.execute({ content: 'Body', document_id: 'doc_123' }, execContext('sess_123')),
    /document_id and base_version_id must be provided together/,
  )
  await assert.rejects(
    () => tool.execute({ content: 'Body', base_version_id: 'ver_1' }, execContext('sess_123')),
    /document_id and base_version_id must be provided together/,
  )
  assert.equal(captured.length, 0)
})

test('does not retry a 409 update conflict and preserves the response text', async () => {
  captured.length = 0
  state.documentKind = 'html_deck'
  state.updateStatus = 409
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_conflict',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
    REVISO_DSH_REFRESH_TOKEN: 'rft_conflict',
  }))
  try {
    await assert.rejects(
      () => tool.execute({
        content: '# Revised',
        document_id: 'doc_123',
        base_version_id: 'ver_stale',
        deck_contract_version: 'html-deck/1',
      }, execContext('sess_123')),
      error => {
        assert.match(error.message, /HTTP 409/)
        assert.match(error.message, /CAS_CONFLICT/)
        assert.match(error.message, /base_version_changed/)
        return true
      },
    )
    assert.deepEqual(captured.map(row => row.url), [
      '/api/agent-connection/self',
      '/api/documents/doc_123/latest-content',
      '/api/documents/doc_123/agent-update',
    ])
    assert.ok(!captured.some(row => row.url === '/oauth/token'))
  } finally {
    state.updateStatus = 201
  }
})
