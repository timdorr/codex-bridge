import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { BridgeError, UnknownOutcome } from './app-server.ts'
import { isWindowsMount, socket } from './config.ts'

const directory = join(homedir(), '.local/state/codex-bridge')
mkdirSync(directory, { recursive: true, mode: 0o700 })

const info = statSync(directory)
if (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0 || isWindowsMount(realpathSync(directory))) {
  throw new Error('Expected a private Linux directory at ~/.local/state/codex-bridge')
}

export function digest(values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

const filename = join(directory, `${digest([socket]).slice(0, 16)}.sqlite`)

export const db = new DatabaseSync(filename)

chmodSync(filename, 0o600)

db.exec(`
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS submissions (
    key TEXT PRIMARY KEY,
    created INTEGER NOT NULL,
    receipt TEXT
  )
`)

/**
 * Reserve before sending. If Codex accepted a write and the response was lost,
 * even a bridge restart must not turn a transport retry into another prompt.
 * Only the fingerprint and the receipt survive, never the prompt.
 */
export async function submitOnce(key: string, submit: () => Promise<object>) {
  db.prepare('DELETE FROM submissions WHERE created < ?').run(Date.now() - 600_000)
  const reservation = db.prepare('INSERT OR IGNORE INTO submissions (key, created) VALUES (?, ?)').run(key, Date.now())
  if (!reservation.changes) {
    const previous = db.prepare('SELECT receipt FROM submissions WHERE key = ?').get(key)
    if (!previous?.receipt) {
      throw new BridgeError(
        'Submission pending or outcome unknown. Check list_threads and list_turns before resending.',
      )
    }

    return { ...JSON.parse(String(previous.receipt)), duplicate: true }
  }

  const receipt = await submit().catch((error: unknown) => {
    if (error instanceof BridgeError && !(error instanceof UnknownOutcome)) {
      db.prepare('DELETE FROM submissions WHERE key = ?').run(key)
    }
    throw error
  })

  db.prepare('UPDATE submissions SET receipt = ? WHERE key = ?').run(JSON.stringify(receipt), key)
  return receipt
}
