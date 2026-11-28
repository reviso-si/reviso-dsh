import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerTool, credentialProvider } from './host-fixture.mjs'

const documentId = 'doc_abcdef012345'
const root = '<div class="hr-deck" data-aspect-ratio="16:9" data-contract-version="html-deck/1">'
const exec = callId => ({ callId, agent: { session: { header: { id: 'session' } } } })
const tool = () => registerTool(credentialProvider({
  REVISO_DSH_TOKEN: 'test-fixture', REVISO_DSH_CONNECTION_ID: 'con_fixture',
  REVISO_DSH_SERVER: 'https://test.invalid', REVISO_DSH_WORKSPACE_ID: 'wsp_test',
}))

async function isolate(t) {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-deck-recovery-'))
  const before = process.env.REVISO_STATE_DIR
  process.env.REVISO_STATE_DIR = temp
  t.after(async () => {
    if (before === undefined) delete process.env.REVISO_STATE_DIR
    else process.env.REVISO_STATE_DIR = before
    await rm(temp, { recursive: true, force: true })
  })
}

for (const mode of ['create', 'allow_duplicate', 'update']) {
  test(mode + ' resumes the remaining asset in a fresh rate window', async t => {
    await isolate(t)
    const images = Array.from({ length: 81 }, (_, i) =>
      '<img src="data:image/png;base64,' + Buffer.from([i, 1, 2]).toString('base64') + '">').join('')
    const content = root + '<section class="hr-slide" data-slide-id="s1">' + images + '</section></div>'
    const args = mode === 'update' ? { content, source_format: 'html', document_id: documentId,
      base_version_id: 'base' } : { content, title: 'Charts', allow_duplicate: mode === 'allow_duplicate' }
    let attempts = 0, finals = 0
    const drafts = new Set(), assets = new Map()
    t.mock.method(globalThis, 'fetch', async (url, req) => {
      if (req.method === 'GET') return Response.json({ documents: [] })
      const body = JSON.parse(req.body)
      if (url.endsWith('/api/decks/validate')) return Response.json({ status: 'pass' })
      if (url.endsWith('/api/documents')) {
        drafts.add(body.operation_id)
        return Response.json({ document_id: documentId, version_id: 'base' })
      }
      if (url.endsWith('/assets')) {
        if (++attempts > 80) return Response.json({ error: 'rate limited' }, { status: 429 })
        if (!assets.has(body.operation_id)) assets.set(body.operation_id,
          '/api/documents/' + documentId + '/assets/ast_' + assets.size.toString(16).padStart(12, '0'))
        return Response.json({ url: assets.get(body.operation_id) })
      }
      assert.equal(body.content.match(/\/assets\/ast_/g).length, 81)
      finals++
      return Response.json({ version_id: 'published' })
    })
    await assert.rejects(tool().execute(args, exec('first')), /rate limited/)
    assert.equal(assets.size, 80)
    attempts = 0
    const result = await tool().execute(args, exec('retry'))
    assert.equal(result.version_id, 'published')
    assert.equal(drafts.size, mode === 'update' ? 0 : 1)
    assert.equal(attempts, 1)
    assert.equal(finals, 1)
  })
}

test('sends CSS resources once in the manifest and rewrites only their URLs', async t => {
  await isolate(t)
  const uri = 'data:image/png;base64,AQID'
  const assetUrl = '/api/documents/' + documentId + '/assets/ast_abcdef012345'
  const css = `<style>/* url(${uri}) */ .a::before{content:"url(${uri})"} .a{background:URL( '${uri}' )}</style>`
  const content = css + root + `<section class="hr-slide" data-slide-id="s1"><img src="${uri}"></section></div>`
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    if (req.method === 'GET') return Response.json({ documents: [] })
    const body = JSON.parse(req.body)
    calls.push(body)
    if (url.endsWith('/api/decks/validate')) {
      assert.equal(req.headers['X-Reviso-Deck-Manifest'], '1')
      const [digest] = Object.keys(body.embedded_assets)
      assert.equal(body.content.split('reviso-asset:' + digest).length - 1, 2)
      assert.equal(body.content.split(uri).length - 1, 2)
      assert.equal(body.embedded_assets[digest].data_base64, 'AQID')
      return Response.json({ status: 'pass' })
    }
    if (url.endsWith('/api/documents')) return Response.json({ document_id: documentId, version_id: 'base' })
    if (url.endsWith('/assets')) return Response.json({ url: assetUrl })
    return Response.json({ version_id: 'published' })
  })
  await tool().execute({ title: 'CSS report', content }, exec('css'))
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1).content, calls[0].content.replaceAll(/reviso-asset:[0-9a-f]{64}/g, assetUrl))
})

for (const mode of ['', 'unique-uploads']) {
  test('replays the exact old final request for stored mode ' + JSON.stringify(mode), async t => {
    await isolate(t)
    const uri = 'data:image/png;base64,AQID'
    const css = `<style>.chart{background:url(${uri})}</style>`
    const slide = root + `<section class="hr-slide" data-slide-id="s1"><img src="${uri}"><img src="${uri}"></section></div>`
    const content = css + slide
    const identity = ['https://test.invalid', 'wsp_test', 'con_fixture', 'session', 'Report', content, '',
      'Published from DeepSeek Harness', 'html', 'html_deck', 'html-deck/1']
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    const op = 'op_' + '1'.repeat(40)
    const dir = join(process.env.REVISO_STATE_DIR, 'dsh-pending-decks', key)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, op + '.ready'), mode)
    const urls = []
    let final
    t.mock.method(globalThis, 'fetch', async (url, req) => {
      const body = JSON.parse(req.body)
      if (url.endsWith('/api/documents')) {
        assert.equal(body.operation_id, op)
        return Response.json({ document_id: documentId, version_id: 'base' })
      }
      if (url.endsWith('/assets')) {
        const value = '/api/documents/' + documentId + '/assets/ast_' + urls.length.toString(16).padStart(12, '0')
        urls.push(value)
        return Response.json({ url: value })
      }
      assert.ok(url.endsWith('/agent-update'))
      final = body
      return Response.json({ version_id: 'done' })
    })
    await tool().execute({ title: 'Report', content }, exec('retry'))
    assert.equal(urls.length, mode ? 1 : 2)
    assert.equal(final.operation_id, op + '-final')
    assert.equal(final.content, css + slide.replace(uri, urls[0]).replace(uri, urls.at(-1)))
  })
}
