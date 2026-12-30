import type { McpServer } from '@modelcontextprotocol/server'

import type { Turn } from './app-server.ts'
import type { Destination } from './webhook.ts'

import { ProtocolError } from '@modelcontextprotocol/server'
import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { z } from 'zod'

import { db, digest } from './state.ts'
import { readThread, turnHistory } from './threads.ts'
import { callback, post, signingSecret, verify } from './webhook.ts'

const names = ['turn.completed', 'turn.failed', 'turn.interrupted'] as const
const filters = z.strictObject({ threadId: z.uuid(), turnId: z.string().min(1).max(128).optional() })
const delivery = z.object({ mode: z.literal('webhook'), url: callback })
const subscription = z.object({ name: z.enum(names), arguments: filters, delivery })
const subscribe = subscription.extend({
  delivery: delivery.extend({ secret: signingSecret }),
  ttlMs: z.int().positive().nullish(),
  cursor: z.null().optional(),
})

const events = names.map((name) => ({
  name,
  description: `A Codex turn ${name.slice(5)}. Specify turnId to include an already finished turn.`,
  delivery: ['webhook'],
  inputSchema: z.toJSONSchema(filters),
  payloadSchema: z.toJSONSchema(
    z.strictObject({
      project: z.string(),
      threadId: z.uuid(),
      turnId: z.string(),
      status: z.literal(name.slice(5)),
    }),
  ),
}))

interface Subscription extends Destination {
  name: (typeof names)[number]
  threadId: string
  turnId?: string | undefined
  since: number
  expires: number
  instance?: string
  revision?: number
  last?: string
  skipped?: string
  paused?: boolean
  attempts?: number
  retryAt?: number
}

const principal = String(userInfo().uid)
const lifetime = 24 * 60 * 60 * 1000

db.exec(`
  CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    record TEXT NOT NULL
  )
`)

function identity(params: z.infer<typeof subscription>) {
  const { threadId, turnId } = params.arguments
  return 'sub_' + digest([principal, params.delivery.url, params.name, threadId, turnId])
}

function remove(id: string) {
  db.prepare('DELETE FROM subscriptions WHERE id = ?').run(id)
}

function load(id: string): Subscription | undefined {
  const row = db.prepare('SELECT record FROM subscriptions WHERE id = ?').get(id)
  if (!row) return

  const record: Subscription = JSON.parse(String(row.record))
  if (record.expires > Date.now()) return record
  remove(id)
}

function save(record: Subscription) {
  db.prepare('INSERT OR REPLACE INTO subscriptions VALUES (?, ?)').run(record.id, JSON.stringify(record))
}

/** A replacement can reuse the same subscription ID and start in the same second. */
function loadInstance(record: Subscription) {
  const current = load(record.id)
  if (current && current.instance === record.instance) return current
}

/** OpenAI also uses events on initialize-based connections. SDK EventsExtension requires MCP 2026-07-28. */
export function registerEvents({ server }: McpServer) {
  server.setRequestHandler('events/list', { params: z.object({}).optional() }, () => ({ events }))

  server.setRequestHandler('events/subscribe', { params: subscribe }, async (params) => {
    const { name, delivery, ttlMs } = params
    const { threadId, turnId } = params.arguments
    const id = identity(params)
    const since = Math.floor(Date.now() / 1000)

    try {
      await readThread(threadId)
    } catch {
      throw new ProtocolError(-32602, 'Thread unavailable or outside configured projects')
    }

    const target = { id, url: delivery.url, secret: delivery.secret }
    await verify(target)

    const current = load(id)
    const expires = Date.now() + Math.min(ttlMs ?? lifetime, lifetime)
    const record: Subscription = {
      ...(current ?? { since, instance: randomUUID() }),
      ...target,
      name,
      threadId,
      turnId,
      expires,
      revision: (current?.revision ?? 0) + 1,
      paused: false,
      attempts: 0,
      retryAt: 0,
    }
    if (current && current.secret !== target.secret) {
      record.previous = { secret: current.secret, expires: Date.now() + 300_000 }
    }

    save(record)
    console.info(`Subscribed to ${name} on ${threadId}`)
    setImmediate(checkEvents)
    return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false }
  })

  server.setRequestHandler('events/unsubscribe', { params: subscription }, (params) => {
    remove(identity(params))
    return {}
  })
}

/**
 * Scan headers back to the last delivery or nonmatching turn. An exact
 * turn subscription has no lower time bound.
 */
async function pending(record: Subscription) {
  const turns: Turn[] = []
  for await (const turn of turnHistory(record.threadId)) {
    if (turn.id === record.last || turn.id === record.skipped) break
    if (record.turnId) {
      if (record.turnId === turn.id) return turn.status === 'inProgress' ? [] : [turn]
      continue
    }
    if (turn.status === 'inProgress') continue
    if ((turn.completedAt ?? turn.startedAt ?? 0) < record.since) break
    turns.push(turn)
  }

  return turns.reverse()
}

async function deliver(record: Subscription) {
  if (record.paused || (record.turnId && (record.last || record.skipped))) return
  if (record.retryAt && record.retryAt > Date.now()) return

  const { project } = await readThread(record.threadId)
  for (const turn of await pending(record)) {
    const current = loadInstance(record)
    if (!current) return

    if (current.name !== `turn.${turn.status}`) {
      save({ ...current, skipped: turn.id })
      continue
    }

    const eventId = 'evt_' + digest([current.id, turn.id])
    const timestamp = new Date((turn.completedAt ?? turn.startedAt ?? current.since) * 1000).toISOString()
    const data = { project: project.name, threadId: current.threadId, turnId: turn.id, status: turn.status }
    const payload = { eventId, name: current.name, timestamp, data, cursor: null }
    const result = await post(current, eventId, payload).catch(() => null)
    const code = result && 'status' in result ? result.status : 0

    const latest = loadInstance(current)
    if (!latest) return

    // A renewal keeps successful deliveries but starts a fresh retry budget.
    if (code >= 200 && code < 300) {
      save({ ...latest, last: turn.id, attempts: 0, retryAt: 0 })
      continue
    }
    if (latest.revision !== current.revision) return
    if (code === 410) return remove(current.id)

    const attempts = (current.attempts ?? 0) + 1
    if (attempts < 6 && (code === 0 || code === 408 || code === 429 || code >= 500)) {
      return save({ ...latest, attempts, retryAt: Date.now() + 5000 * 2 ** attempts })
    }

    console.warn(`Delivery of ${current.name} paused (${code}) for ${turn.id} until renewal`)
    return save({ ...latest, paused: true })
  }
}

const checking = new Set<string>()

/** Notifications reduce latency. Periodic reconciliation also covers CLI-only turns and bridge downtime. */
export function checkEvents() {
  for (const row of db.prepare('SELECT id FROM subscriptions').all()) {
    const id = String(row.id)
    const record = load(id)
    if (!record || checking.has(id)) continue

    checking.add(id)
    void deliver(record)
      .catch(() => {
        console.warn(`Unable to check ${record.name} for ${record.threadId}`)
      })
      .finally(() => checking.delete(id))
  }
}
