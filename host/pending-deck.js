import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

function pendingPath(credential, sessionId, args) {
  const state = process.env.REVISO_STATE_DIR
    || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'reviso')
  const identity = [credential.server, credential.workspaceId, credential.connectionId, sessionId,
    args.title, args.content, args.parent_id || '', args.description || 'Published from DeepSeek Harness',
    args.source_format, args.document_kind, args.deck_contract_version || 'html-deck/1']
  if (args.allow_duplicate) identity.push('allow_duplicate')
  if (args.document_id) identity.push('update', args.document_id, args.base_version_id)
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

async function openEntry(path) {
  for (;;) {
    const entry = await pendingEntry(path)
    if (!entry) return
    try {
      return { entry, marker: await open(join(path, entry), 'r+') }
    } catch (error) {
      // The marker may have been promoted to .ready between listing and opening.
      if (error.code !== 'ENOENT') throw error
    }
  }
}

// Keep the claimed inode open so a caller can still see its outcome after cleanup.
async function claim(path, id) {
  const existing = await openEntry(path)
  if (existing) return existing
  const parent = dirname(path)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const temp = await mkdtemp(join(parent, '.reserve-'))
  let marker
  try {
    marker = await open(join(temp, id), 'wx+', 0o600)
    await marker.writeFile('html-css')
    for (;;) {
      try {
        await rename(temp, path)
        const claim = { entry: id, marker }
        marker = undefined
        return claim
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
        const winner = await openEntry(path)
        if (winner) return winner
      }
    }
  } finally {
    await marker?.close()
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
  const { entry, marker } = await claim(path, id)
  const operationId = entry.split('.')[0]
  const ready = operationId + '.ready'
  try {
    const bytes = Buffer.alloc(32)
    const { bytesRead } = await marker.read(bytes, 0, bytes.length, 0)
    const mode = bytes.toString('utf8', 0, bytesRead).split('!')[0]
    if (entry !== ready) {
      try {
        await preflight()
      } catch (error) {
        const acknowledged = (await marker.stat()).size > Buffer.byteLength(mode)
        if (!acknowledged && await pendingEntry(path) !== ready) {
          await removeEntry(path, operationId)
          throw error
        }
      }
      // A caller still checking the title can observe this acknowledgement
      // through its open inode after the winning caller removes the path.
      await marker.write('!', Buffer.byteLength(mode), 'utf8')
      try {
        await rename(join(path, operationId), join(path, ready))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    const progress = path + '.' + operationId + '.uploads'
    await mkdir(progress, { recursive: true, mode: 0o700 })
    return { path, operationId, legacy: mode === '', htmlOnly: mode !== 'html-css', progress }
  } finally {
    await marker.close()
  }
}

export async function savedUploads(pending) {
  const values = {}
  for (const name of await readdir(pending.progress).catch(missingDirectory)) {
    const space = name.indexOf(' ')
    if (space !== -1) values[name.slice(0, space)] = decodeURIComponent(name.slice(space + 1))
  }
  return values
}

function missingDirectory(error) {
  if (error.code !== 'ENOENT') throw error
  return []
}

export async function saveUpload(pending, key, url) {
  const name = key + ' ' + encodeURIComponent(url)
  // The filename is the complete record, atomically visible to retries.
  await writeFile(join(pending.progress, name), '', { mode: 0o600 }).catch(missingDirectory)
}

export async function finishDeck({ path, operationId, progress }) {
  await removeEntry(path, operationId + '.ready')
  await rm(progress, { recursive: true, force: true })
}
