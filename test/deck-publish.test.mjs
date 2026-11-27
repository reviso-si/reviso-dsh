import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

const root = '<DIV data-contract-version="html-deck/1" CLASS = "custom hr-deck" data-aspect-ratio="16:9">'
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
