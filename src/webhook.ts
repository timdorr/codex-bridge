import { ProtocolError } from '@modelcontextprotocol/server'
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

const send = nodeWebhookSender()
const verified = new Map<string, number>()

export const callback = z
  .url({ protocol: /^https$/ })
  .max(4096)
  .refine((value) => {
    const url = new URL(value)
    return !url.username && !url.password && !value.includes('#')
  })

export const signingSecret = z
  .string()
  .regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/)
  .refine((value) => {
    const encoded = value.slice(6)
    const bytes = Buffer.from(encoded, 'base64')
    return bytes.length >= 24 && bytes.length <= 64 && bytes.toString('base64') === encoded
  })

export interface Destination {
  id: string
  url: string
  secret: string
  previous?: { secret: string; expires: number }
}

/** Standard Webhooks signs the exact body bytes. Only the timestamp and signatures change on retry. */
export async function post(target: Destination, id: string, payload: object) {
  const body = JSON.stringify(payload)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const secrets = [target.secret]
  if (target.previous && target.previous.expires > Date.now()) secrets.push(target.previous.secret)

  const signatures = secrets.map((secret) => {
    const key = Buffer.from(secret.slice(6), 'base64')
    const mac = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
    return `v1,${mac}`
  })

  // The SDK checks every resolved address, pins the connection and refuses redirects.
  return send({
    url: target.url,
    trusted: false,
    signal: AbortSignal.timeout(10_000),
    body,
    headers: {
      'Content-Type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signatures.join(' '),
      'X-MCP-Subscription-Id': target.id,
    },
  })
}

function verificationFailure(reason: string): never {
  throw new ProtocolError(-32015, 'Webhook verification failed', { reason })
}

/** This private server has one local principal. Never cache an unverified callback. */
export async function verify(target: Destination) {
  for (const [url, expires] of verified) {
    if (expires <= Date.now()) verified.delete(url)
  }
  if (verified.has(target.url)) return

  const challenge = randomBytes(32).toString('base64url')
  const id = `msg_verification_${randomBytes(16).toString('hex')}`
  const reply = await post(target, id, { type: 'verification', challenge })
  if ('error' in reply) verificationFailure(reply.error)
  if (reply.status < 200 || reply.status >= 300) verificationFailure('challenge_failed')

  let echo: unknown
  try {
    echo = JSON.parse(reply.body)?.challenge
  } catch {
    verificationFailure('challenge_failed')
  }
  if (
    typeof echo !== 'string' ||
    Buffer.byteLength(echo) !== challenge.length ||
    !timingSafeEqual(Buffer.from(echo), Buffer.from(challenge))
  ) {
    verificationFailure('challenge_failed')
  }

  verified.set(target.url, Date.now() + 300_000)
}
