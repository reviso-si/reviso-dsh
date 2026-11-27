import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

const root = '<DIV data-contract-version="html-deck/1" CLASS = "custom hr-deck" data-aspect-ratio="16:9">'
const content = '<!doctype html><html><head><title>Review</title></head><body>' + root
  + '<section class="hr-slide" data-slide-id="s01"><img src="data:image/png;base64,AAAA">'
  + '<img src="data:image/png;base64,AQID"></section></DIV></body></html>'
const deck = { title: 'Demo', content }
const refs = { REVISO_DSH_TOKEN: 'local-test', REVISO_DSH_CONNECTION_ID: 'con_test',
  REVISO_DSH_SERVER: 'http://127.0.0.1:1234', REVISO_DSH_WORKSPACE_ID: 'wsp_test' }
const exec = callId => ({ callId, agent: { session: { header: { id: 'session' } } } })
const response = (data, status = 200) => Response.json(data, { status })

function tool() {
  let registered
  apply({ tools: { register(value) { registered = value } },
    credentials: { resolve: async key => ({ value: refs[key] }) } })
  return registered
}

async function isolatedJournal(t) {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-deck-'))
  const before = process.env.REVISO_STATE_DIR
  process.env.REVISO_STATE_DIR = temp
  t.after(async () => {
    if (before === undefined) delete process.env.REVISO_STATE_DIR
    else process.env.REVISO_STATE_DIR = before
    await rm(temp, { recursive: true, force: true })
  })
}

function uploadServer(t, failure) {
  const docs = new Map()
  const assets = new Map()
  const finals = new Map()
  const creates = []
  let failOnce = true
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (request.method === 'GET') return response({ documents: Array.from(docs.values()) })
    const body = JSON.parse(request.body)
    const id = body.operation_id
    assert.equal(request.headers['Idempotency-Key'], id)
    if (url.endsWith('/api/documents')) {
      creates.push(body)
      if (!docs.has(id)) docs.set(id, { document_id: 'doc_' + docs.size, title: body.title, version_id: 'v1' })
      if (failOnce && failure === 'create') { failOnce = false; throw Error('connection lost') }
      return response(docs.get(id))
    }
    if (url.endsWith('/assets')) {
      if (failOnce && failure === 'asset' && assets.size === 1) {
        failOnce = false
        return response({ error: 'temporary failure' }, 503)
      }
      if (!assets.has(id)) assets.set(id, '/api/documents/doc_0/assets/ast_' + assets.size)
      return response({ url: assets.get(id) })
    }
    assert.ok(url.endsWith('/doc_0/agent-update'))
    assert.equal(body.source_format, 'html')
    assert.equal(body.base_version_id, 'v1')
    assert.doesNotMatch(body.content, /data:image/)
    finals.set(id, body)
    if (failOnce && failure === 'final') { failOnce = false; throw Error('connection lost') }
    return response({ version_id: 'v2' })
  })
  return { docs, assets, finals, creates }
}

for (const failure of ['create', 'asset', 'final']) {
  test('resumes the same deck after a lost ' + failure + ' response', async t => {
    await isolatedJournal(t)
    const { docs, assets, finals, creates } = uploadServer(t, failure)
    await assert.rejects(tool().execute(deck, exec('first')), /connection lost|temporary failure/)
    const different = { ...deck, content: content.replace('s01', 's02') }
    await assert.rejects(tool().execute(different, exec('other')), /already exists/)
    const result = await tool().execute(deck, exec('retry'))
    assert.equal(result.document_id, 'doc_0')
    assert.equal(result.version_id, 'v2')
    assert.equal(docs.size, 1)
    assert.equal(assets.size, 2)
    assert.equal(finals.size, 1)
    assert.deepEqual(creates[1], creates[0])
    assert.equal(creates[0].document_kind, 'html_deck')
    assert.equal(creates[0].source_format, 'html')
    assert.match(creates[0].content, /<div class="hr-deck"/)
    await assert.rejects(tool().execute(deck, exec('new')), /already exists/)
    assert.equal(creates.length, 2)
  })
}

test('publishes notes and HTML articles containing deck examples unchanged', async t => {
  const bodies = []
  t.mock.method(globalThis, 'fetch', async (_url, req) => {
    if (req.method === 'GET') return response({ documents: [] })
    bodies.push(JSON.parse(req.body))
    return response({ document_id: 'doc_note', version_id: 'v1' })
  })
  const sample = root + '<img src="data:image/png;base64,invalid!"></DIV>'
  for (const [text, format] of [
    ['# Notes\n\n```html\n' + sample + '\n```', undefined], [sample, 'markdown'],
    ['<article><pre><code>' + sample + '</code></pre></article>', 'html'],
    ['<!-- ' + sample + ' --><p>Notes</p>', 'html'], ['<div class="hr-deck-example">Guide</div>', 'html'],
  ]) {
    await tool().execute({ title: 'Notes', content: text, source_format: format }, exec('example'))
    const body = bodies.at(-1)
    assert.equal(body.content, text)
    assert.equal(body.source_format, format || 'markdown')
    assert.equal(body.document_kind, undefined)
    assert.equal(body.deck_contract_version, undefined)
  }
  assert.equal(bodies.length, 5)
})

test('keeps the original base when someone edits the unfinished draft', async t => {
  await isolatedJournal(t)
  const bases = []
  let first = true
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    if (req.method === 'GET') return response({ documents: [] })
    if (url.endsWith('/api/documents')) return response({ document_id: 'doc_draft', version_id: 'v1' })
    if (url.endsWith('/assets')) return response({ url: '/api/documents/doc_draft/assets/ast_1' })
    bases.push(JSON.parse(req.body).base_version_id)
    if (first) { first = false; return response({ error: 'offline' }, 503) }
    return response({ error: 'base_version_changed' }, 409)
  })
  await assert.rejects(tool().execute(deck, exec('initial')), /offline/)
  await assert.rejects(tool().execute(deck, exec('try-again')), /base_version_changed/)
  assert.deepEqual(bases, ['v1', 'v1'])
})

test('uses the stored format when updating content without an explicit format', async t => {
  let format = 'markdown'
  const updates = []
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    if (url.endsWith('/latest-content')) return response({ source_format: format })
    if (url.endsWith('/assets')) return response({ url: '/api/documents/doc_1/assets/ast_1' })
    updates.push(JSON.parse(req.body))
    return response({ version_id: 'v2' })
  })
  const args = { document_id: 'doc_1', base_version_id: 'v1',
    content: '<p>Photo</p><img src="data:image/png;base64,AAAA">' }
  await tool().execute(args, exec('md'))
  format = 'html'
  await tool().execute(args, exec('html'))
  assert.equal(updates[0].content, args.content)
  assert.match(updates[1].content, /\/assets\/ast_1/)
})

test('concurrent retries share a draft even across a delayed title check', async t => {
  await isolatedJournal(t)
  const starts = Promise.withResolvers()
  const release = Promise.withResolvers()
  const operations = new Set()
  let firstLookup = true
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    if (req.method === 'GET') {
      if (firstLookup) {
        firstLookup = false
        starts.resolve()
        await release.promise
      }
      return response({ documents: [] })
    }
    if (url.endsWith('/api/documents')) {
      operations.add(JSON.parse(req.body).operation_id)
      return response({ document_id: 'doc_0', version_id: 'v1' })
    }
    if (url.endsWith('/assets')) return response({ url: '/api/documents/doc_0/assets/ast_1' })
    return response({ version_id: 'v2' })
  })
  const first = tool().execute(deck, exec('slow'))
  await starts.promise
  try {
    await tool().execute(deck, exec('fast'))
  } finally {
    release.resolve()
  }
  await first
  assert.equal(operations.size, 1)
})

test('infers HTML and its contract from a wrapped deck without format flags', async t => {
  let sent
  t.mock.method(globalThis, 'fetch', async (_url, req) => {
    if (req.method === 'GET') return response({ documents: [] })
    sent = JSON.parse(req.body)
    return response({ document_id: 'doc_deck', version_id: 'v1' })
  })
  const content = '<main>' + root + '<section class="hr-slide">Review</section></DIV></main>'
  for (const source_format of [undefined, ' HTML ', 'htm']) {
    await tool().execute({ title: 'Slides', content, source_format }, exec('deck'))
    assert.equal(sent.source_format, 'html')
    assert.equal(sent.document_kind, 'html_deck')
    assert.equal(sent.deck_contract_version, 'html-deck/1')
    assert.equal(sent.content, content)
  }
})
