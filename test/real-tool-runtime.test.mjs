import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import http from 'node:http'
import { test } from 'node:test'
import { apply } from '../index.js'

const REQUIRED_MODULES = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-credentials-local',
]

async function findDshResolvers() {
  const candidates = [
    process.env.DSH_BIN,
    ...(process.env.PATH || '').split(delimiter).map(dir => join(dir, 'dsh')),
    join(process.env.DSH_INSTALL_ROOT || join(homedir(), '.local', 'share', 'dsh'), 'package.json'),
  ]
  const found = []
  for (const candidate of candidates) {
    if (candidate === undefined || !existsSync(candidate)) continue
    try {
      await access(candidate)
      found.push(candidate)
    } catch {}
  }
  return found
}

async function loadDshModules() {
  for (const resolverPath of await findDshResolvers()) {
    const requireFromDsh = createRequire(resolverPath)
    let resolved
    try {
      resolved = REQUIRED_MODULES.map(spec => requireFromDsh.resolve(spec))
    } catch {
      continue
    }
    const [{ Context }, systemPrompt, tools, credentialsLocal] = await Promise.all(
      resolved.map(path => import(pathToFileURL(path).href)),
    )
    return {
      Context,
      SystemPrompt: systemPrompt.default,
      ToolRuntime: tools.default,
      LocalCredentialProvider: credentialsLocal.LocalCredentialProvider,
    }
  }
  return null
}

test('executes through the real ToolRuntime and credentials provider', async t => {
  const dsh = await loadDshModules()
  if (dsh === null) {
    t.skip('DSH_BIN/dsh is not installed; real Host integration is optional')
    return
  }

  const captured = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      captured.push({
        url: req.url,
        authorization: req.headers.authorization,
        body: raw === '' ? null : JSON.parse(raw),
      })
      if (req.url === '/api/documents?session_key=dsh%3Asess_real') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ documents: [] }))
        return
      }
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        document_id: 'doc_real',
        review_url: `${baseUrl}/documents/doc_real`,
        version_id: 'ver_real',
        workspace_id: 'wsp_personal',
      }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const home = await mkdtemp(join(tmpdir(), 'reviso-dsh-cred-'))
  const credentialsPath = join(home, '.credentials.yaml')

  try {
    await writeFile(credentialsPath, [
      'REVISO_DSH_TOKEN: rak_real',
      'REVISO_DSH_WORKSPACE_ID: wsp_personal',
      `REVISO_DSH_SERVER: ${baseUrl}`,
      'REVISO_DSH_CONNECTION_ID: con_real',
      '',
    ].join('\n'), { mode: 0o600 })

    const ctx = new dsh.Context()
    await ctx.plugin(dsh.SystemPrompt)
    await ctx.plugin(dsh.ToolRuntime)
    await ctx.plugin(dsh.LocalCredentialProvider, { path: credentialsPath, watch: false })

    assert.deepEqual(await ctx.credentials.resolve('REVISO_DSH_TOKEN'), {
      value: 'rak_real',
      source: 'file',
    })

    apply({ tools: ctx.tools, credentials: ctx.credentials })
    assert.deepEqual(ctx.tools.schemas().map(schema => schema.name), ['reviso_publish'])

    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: 'call_1',
      name: 'reviso_publish',
      arguments: { title: 'Real runtime', content: '# Body' },
      agent: {
        id: 'sess_real',
        session: { header: { id: 'sess_real' } },
        ctx,
      },
    })

    assert.equal(result.isError, false)
    assert.deepEqual(result.value, {
      document_id: 'doc_real',
      review_url: `${baseUrl}/documents/doc_real`,
      workspace_id: 'wsp_personal',
      updated: false,
      version_id: 'ver_real',
    })
    assert.equal(captured.length, 2)
    assert.equal(captured[0].url, '/api/documents?session_key=dsh%3Asess_real')
    assert.equal(captured[1].url, '/api/documents')
    assert.equal(captured[1].authorization, 'Bearer rak_real')
    assert.equal(captured[1].body.source_kind, 'dsh')
    assert.equal(captured[1].body.source_session_id, 'sess_real')
    assert.equal(captured[1].body.workspace_id, 'wsp_personal')
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(home, { recursive: true, force: true })
  }
})