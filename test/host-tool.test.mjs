import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { baseUrl, captured, credentialProvider, execContext, registerTool, state } from './host-fixture.mjs'

test('publishes with credential refs and binds the agent session', async () => {
  captured.length = 0
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: `${baseUrl}/`,
    REVISO_DSH_CONNECTION_ID: 'con_test',
  }))

  const result = await tool.execute({
    title: 'Session plan',
    content: '# Plan\n\nShip the spike.',
  }, execContext('sess_123'))

  assert.deepEqual(result, {
    document_id: 'doc_123',
    review_url: '/documents/doc_123',
    workspace_id: 'wsp_personal',
    updated: false,
    version_id: 'ver_created',
  })
  assert.equal(captured.length, 2)
  assert.equal(captured[0].method, 'GET')
  assert.equal(captured[0].url, '/api/documents?session_key=dsh%3Asess_123')
  assert.equal(captured[1].method, 'POST')
  assert.equal(captured[1].url, '/api/documents')
  assert.equal(captured[1].authorization, 'Bearer rak_test')
  assert.deepEqual(captured[1].body, {
    title: 'Session plan',
    content: '# Plan\n\nShip the spike.',
    source_format: 'markdown',
    description: 'Published from DeepSeek Harness',
    workspace_id: 'wsp_personal',
    source_kind: 'dsh',
    source_session_id: 'sess_123',
    operation_id: captured[1].body.operation_id,
  })
  assert.match(captured[1].body.operation_id, /^op_/);
})

test('refuses to publish outside an agent session', async () => {
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))

  await assert.rejects(
    () => tool.execute({ title: 'T', content: 'C' }, { signal: new AbortController().signal }),
    /must run inside an agent session/,
  )
})

test('refuses to publish without a connected Reviso credential', async () => {
  const saved = {
    REVISO_DSH_TOKEN: process.env.REVISO_DSH_TOKEN,
    REVISO_DSH_WORKSPACE_ID: process.env.REVISO_DSH_WORKSPACE_ID,
    REVISO_DSH_SERVER: process.env.REVISO_DSH_SERVER,
    REVISO_DSH_CLI_CREDENTIALS: process.env.REVISO_DSH_CLI_CREDENTIALS,
  }
  delete process.env.REVISO_DSH_TOKEN
  delete process.env.REVISO_DSH_WORKSPACE_ID
  delete process.env.REVISO_DSH_SERVER
  process.env.REVISO_DSH_CLI_CREDENTIALS = join(tmpdir(), 'missing-reviso-dsh-credential.json')
  try {
    const tool = registerTool(credentialProvider({}))
    await assert.rejects(
      () => tool.execute({ title: 'T', content: 'C' }, execContext()),
      /Reviso is not connected/,
    )
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('rejects a create without a title before making a request', async () => {
  captured.length = 0
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))
  await assert.rejects(
    () => tool.execute({ content: 'Body' }, execContext('sess_123')),
    /title is required when creating a document/,
  )
  assert.equal(captured.length, 0)
})

test('rejects a duplicate exact active title in the same session before create', async () => {
  captured.length = 0
  state.duplicateDocuments = [
    {
      document_id: 'doc_old',
      title: 'Session plan',
      current_version_id: 'ver_1',
      updated_at: '2026-10-21T10:00:00Z',
      archived_at: null,
    },
    { document_id: 'doc_archived', title: 'Session plan', archived_at: '2026-01-01T00:00:00Z' },
  ]
  state.duplicateQueryStatus = 200
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))
  try {
    await assert.rejects(
      () => tool.execute({ title: 'Session plan', content: 'Body' }, execContext('sess_123')),
      /document_id: doc_old.*version: ver_1.*updated_at: 2026-10-21T10:00:00Z.*allow_duplicate=true/,
    )
    assert.equal(captured.length, 2)
    assert.equal(captured[1].method, 'GET')
    assert.equal(captured[1].url, '/api/documents?session_key=dsh%3Asess_123')
  } finally {
    state.duplicateDocuments = []
  }
})

test('allow_duplicate bypasses the duplicate preflight', async () => {
  captured.length = 0
  state.duplicateDocuments = [{ document_id: 'doc_old', title: 'Session plan', archived_at: null }]
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))
  try {
    await tool.execute({
      title: 'Session plan',
      content: 'Body',
      allow_duplicate: true,
    }, execContext('sess_123'))
    assert.deepEqual(captured.map(row => row.url), [
      '/api/agent-connection/self',
      '/api/documents',
    ])
    assert.equal(captured[1].body.title, 'Session plan')
  } finally {
    state.duplicateDocuments = []
  }
})

test('permits create when the duplicate preflight query fails', async () => {
  captured.length = 0
  state.duplicateQueryStatus = 503
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_test',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
  }))
  try {
    await tool.execute({ title: 'Preflight unavailable', content: 'Body' }, execContext('sess_123'))
    assert.deepEqual(captured.map(row => row.url), [
      '/api/agent-connection/self',
      '/api/documents?session_key=dsh%3Asess_123',
      '/api/documents',
    ])
  } finally {
    state.duplicateQueryStatus = 200
  }
})

test('falls back to the Reviso CLI OAuth login and resolves the workspace', async () => {
  captured.length = 0
  const home = await mkdtemp(join(tmpdir(), 'reviso-dsh-cli-'))
  const credentialsPath = join(home, 'credentials.json')
  await writeFile(credentialsPath, JSON.stringify({
    server: baseUrl,
    servers: { [baseUrl]: { access_token: 'rak_cli', connection_id: 'con_cli' } },
  }), { mode: 0o600 })
  const saved = process.env.REVISO_DSH_CLI_CREDENTIALS
  process.env.REVISO_DSH_CLI_CREDENTIALS = credentialsPath
  try {
    const tool = registerTool(credentialProvider({}))
    const result = await tool.execute({ title: 'CLI fallback', content: 'Body' }, execContext('sess_cli'))

    assert.equal(result.workspace_id, 'wsp_cli')
    assert.equal(captured[0].url, '/api/workspaces')
    assert.equal(captured[0].authorization, 'Bearer rak_cli')
    const publish = captured.find(row => row.url === '/api/documents')
    assert.equal(publish.authorization, 'Bearer rak_cli')
    assert.equal(publish.body.workspace_id, 'wsp_cli')
    assert.equal(publish.body.source_session_id, 'sess_cli')
  } finally {
    if (saved === undefined) delete process.env.REVISO_DSH_CLI_CREDENTIALS
    else process.env.REVISO_DSH_CLI_CREDENTIALS = saved
    await rm(home, { recursive: true, force: true })
  }
})

test('treats the CLI expires_at as epoch seconds and refreshes first', async () => {
  captured.length = 0
  const home = await mkdtemp(join(tmpdir(), 'reviso-dsh-cli-expired-'))
  const credentialsPath = join(home, 'credentials.json')
  await writeFile(credentialsPath, JSON.stringify({
    server: baseUrl,
    servers: {
      [baseUrl]: {
        access_token: 'rak_cli_old',
        refresh_token: 'rft_cli_old',
        client_id: 'client_cli',
        expires_at: Math.floor(Date.now() / 1000) - 10,
      },
    },
  }), { mode: 0o600 })
  const saved = process.env.REVISO_DSH_CLI_CREDENTIALS
  process.env.REVISO_DSH_CLI_CREDENTIALS = credentialsPath
  try {
    const tool = registerTool(credentialProvider({}))
    await tool.execute({ title: 'CLI refresh', content: 'Body' }, execContext('sess_cli_refresh'))
    assert.ok(captured.some(row => row.url === '/oauth/token'))
    const publish = captured.find(row => row.url === '/api/documents')
    assert.equal(publish.authorization, 'Bearer rak_refreshed')
  } finally {
    if (saved === undefined) delete process.env.REVISO_DSH_CLI_CREDENTIALS
    else process.env.REVISO_DSH_CLI_CREDENTIALS = saved
    await rm(home, { recursive: true, force: true })
  }
})

test('refreshes once after a 401 and retries the publish', async () => {
  captured.length = 0
  state.unauthorizedOnce = true
  state.connectionId = 'con_retry'
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_old',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
    REVISO_DSH_CONNECTION_ID: 'con_retry',
    REVISO_DSH_REFRESH_TOKEN: 'rft_old',
    REVISO_DSH_EXPIRES_AT: String(Date.now() + 3_600_000),
    REVISO_DSH_CLIENT_ID: 'client_1',
  }))
  try {
    const result = await tool.execute({ title: 'Retry', content: 'Body' }, execContext('sess_retry'))
    assert.equal(result.document_id, 'doc_123')
    const publishes = captured.filter(row => row.url === '/api/documents')
    assert.equal(publishes.length, 2)
    assert.equal(publishes[0].authorization, 'Bearer rak_old')
    assert.equal(publishes[1].authorization, 'Bearer rak_refreshed')
    assert.ok(captured.some(row => row.url === '/oauth/token'))
  } finally {
    state.unauthorizedOnce = false
    delete state.connectionId
  }
})

test('surfaces a bounded HTTP failure without echoing the token', async () => {
  const tool = registerTool(credentialProvider({
    REVISO_DSH_TOKEN: 'rak_secret',
    REVISO_DSH_WORKSPACE_ID: 'wsp_personal',
    REVISO_DSH_SERVER: baseUrl,
    REVISO_DSH_CONNECTION_ID: 'con_secret',
  }))

  const saved = globalThis.fetch
  globalThis.fetch = async () => new Response('nope', { status: 503 })
  try {
    await assert.rejects(
      () => tool.execute({ title: 'T', content: 'C' }, execContext()),
      error => {
        assert.match(error.message, /HTTP 503/)
        assert.doesNotMatch(error.message, /rak_secret/)
        return true
      },
    )
  } finally {
    globalThis.fetch = saved
  }
})
