import { realpathSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import WebSocket from 'ws'

import { isWindowsMount, socket } from './config.ts'

/** The subset of the installed app-server generate-ts protocol used by the bridge. */
export interface Thread {
  id: string
  name: string | null
  preview: string
  cwd: string
  updatedAt: number
  status: { type: 'notLoaded' | 'idle' | 'systemError' } | { type: 'active'; activeFlags: string[] }
}

export interface Item {
  type: string
  content?: { type: string; text?: string }[]
  phase?: string | null
  text?: string
}

export interface Turn {
  id: string
  status: 'inProgress' | 'completed' | 'failed' | 'interrupted'
  startedAt: number | null
  completedAt: number | null
  error: { message: string } | null
  items: Item[]
}

export interface Page<T> {
  data: T[]
  nextCursor: string | null
}

interface Responses {
  initialize: { userAgent: string }
  'thread/list': Page<Thread>
  'thread/read': { thread: Thread }
  'thread/start': { thread: Thread }
  'thread/resume': { thread: Thread }
  'thread/name/set': unknown
  'thread/turns/list': Page<Turn>
  'thread/items/list': Page<{ item: Item }>
  'turn/start': { turn: Turn }
  'turn/steer': { turnId: string }
  'turn/interrupt': unknown
}

export interface Notification {
  method: string
  params: { threadId: string; turn?: Turn; turnId?: string; item?: Item }
  id?: number | string
}

export class BridgeError extends Error {}

/** A lost acknowledgement must be handled differently from a preflight failure. */
export class UnknownOutcome extends BridgeError {}

interface PendingRequest {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const pending = new Map<number, PendingRequest>()

let nextId = 0
let connection: WebSocket | undefined
let ready = false

/** Only retry connections. An unanswered write might have already reached Codex. */
export function request<M extends keyof Responses>(method: M, params: object): Promise<Responses[M]> {
  const client = connection
  if (!client || (!ready && method !== 'initialize') || client.readyState !== WebSocket.OPEN) {
    throw new BridgeError('Codex is disconnected. Check codex app-server daemon version and retry after reconnect.')
  }

  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new UnknownOutcome(`${method} timed out. Check thread status before retrying.`))
    }, 20_000)

    pending.set(id, { method, resolve: (result) => resolve(result as Responses[M]), reject, timer })
    client.send(JSON.stringify({ method, id, params }))
  })
}

function handleResponse(id: number, result: unknown, error?: { code: number }) {
  const call = pending.get(id)
  if (!call) return
  clearTimeout(call.timer)
  pending.delete(id)

  if (error) {
    // RPC errors can contain paths, command output and configuration details.
    call.reject(new BridgeError(`Codex rejected ${call.method} (${error.code}). Check the thread and turn in the CLI.`))
  } else {
    call.resolve(result)
  }
}

/** Maintain one multiplexed WebSocket over the daemon's private Unix socket. */
export function connect(onNotification: (message: Notification) => void, onReady: () => void) {
  let stopped = false
  let retry: NodeJS.Timeout
  let delay = 1000

  function reconnect() {
    if (stopped) return
    if (delay === 1000) console.warn('Codex unavailable. Retrying the Unix socket...')
    retry = setTimeout(open, delay)
    delay = Math.min(delay * 2, 30_000)
  }

  function open() {
    let client: WebSocket
    try {
      // The control socket is normally a symlink into a per-user directory under /tmp.
      const path = realpathSync(socket)
      const file = statSync(path)
      const parent = statSync(dirname(path))
      if (
        !file.isSocket() ||
        isWindowsMount(path) ||
        file.uid !== process.getuid!() ||
        parent.uid !== file.uid ||
        (parent.mode & 0o077) !== 0
      ) {
        throw new Error('Expected a private Unix socket')
      }

      client = new WebSocket(`ws+unix://${path}:/`, { handshakeTimeout: 5000, perMessageDeflate: false })
    } catch {
      reconnect()
      return
    }

    connection = client
    client.on('error', () => client.terminate())
    client.on('close', () => {
      ready = false
      connection = undefined
      for (const call of pending.values()) {
        clearTimeout(call.timer)
        call.reject(new UnknownOutcome(`Lost connection during ${call.method}. Check thread status before retrying.`))
      }
      pending.clear()
      reconnect()
    })

    client.on('message', (data) => {
      const message = JSON.parse(data.toString())
      if (message.method) onNotification(message)
      else handleResponse(message.id, message.result, message.error)
    })

    client.once('open', async () => {
      try {
        await request('initialize', {
          clientInfo: { name: 'codex_bridge', title: 'Codex Bridge', version: '0.1.0' },
          capabilities: { experimentalApi: false, requestAttestation: false },
        })
        client.send(JSON.stringify({ method: 'initialized' }))
        ready = true
        delay = 1000
        console.info('Connected to Codex App Server')
        onReady()
      } catch {
        client.terminate()
      }
    })
  }

  open()
  return () => {
    stopped = true
    clearTimeout(retry)
    connection?.close()
  }
}
