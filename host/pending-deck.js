import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

function pendingPath(credential, sessionId, args) {
  const state = process.env.REVISO_STATE_DIR
    || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'reviso')
  const identity = [credential.server, credential.workspaceId, credential.connectionId, sessionId,
    args.title, args.content, args.parent_id || '', args.description || 'Published from DeepSeek Harness',
    args.source_format, args.document_kind, args.deck_contract_version || 'html-deck/1']
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  return join(state, 'dsh-pending-decks', key)
}

async function pendingEntry(path) {
  try {
    const ids = await readdir(path)
    if (!ids.length) return undefined
    if (ids.length !== 1 || !/^op_[0-9a-f]{40}(?:\.ready)?$/u.test(ids[0])) {
      throw new Error('Invalid pending Reviso deck operation')
    }
    return ids[0]
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

// Rename a populated directory so concurrent callers select exactly one ID,
// including when the host exits before its first HTTP request.
async function claim(path, id) {
  const entry = await pendingEntry(path)
  if (entry) return entry
  const parent = dirname(path)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const temp = await mkdtemp(join(parent, '.reserve-'))
  try {
    await writeFile(join(temp, id), 'unique-uploads', { mode: 0o600 })
    for (;;) {
      try {
        await rename(temp, path)
        return id
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
        const winner = await pendingEntry(path)
        if (winner) return winner
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

async function removeEntry(path, entry) {
  try {
    await unlink(join(path, entry))
    await rmdir(path)
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
  }
}

export async function reserveDeck(credential, sessionId, args, id, preflight) {
  const path = pendingPath(credential, sessionId, args)
  const entry = await claim(path, id)
  const operationId = entry.split('.')[0]
  const ready = operationId + '.ready'
  let legacy = false
  try {
    legacy = (await readFile(join(path, entry), 'utf8')) === ''
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (entry !== ready) {
    try {
      await preflight()
    } catch (error) {
      // A concurrent attempt may already have created our own draft.
      if (await pendingEntry(path) !== ready) {
        await removeEntry(path, operationId)
        throw error
      }
    }
    try {
      await rename(join(path, operationId), join(path, ready))
    } catch (error) {
      // A concurrent caller can finish while this caller checks the title.
      if (error.code !== 'ENOENT') throw error
    }
  }
  return { path, operationId, legacy }
}

export function finishDeck({ path, operationId }) {
  return removeEntry(path, operationId + '.ready')
}
