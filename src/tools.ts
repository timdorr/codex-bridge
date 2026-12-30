import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'

import { z } from 'zod'

import { BridgeError } from './app-server.ts'
import { projects } from './config.ts'
import {
  getResult,
  getStatus,
  interruptTurn,
  listThreads,
  listTurns,
  sendPrompt,
  startThread,
  steerTurn,
} from './threads.ts'

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }

const project = z.string().min(1).describe('Configured name from list_projects')
const threadId = z.uuid()
const turnId = z.string().min(1).max(128)
const prompt = z.string().regex(/\S/)
const title = z.string().trim().min(1).max(200).optional()
const limit = z.int().min(1).max(50).default(10)
const requestKey = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('Keep identical on retries. Change only to intentionally repeat the same submission within ten minutes.')

/** Hide recognizable credentials that were pasted into a prompt, title or response. */
function redact(_key: string, value: unknown) {
  if (typeof value !== 'string') return value
  return value
    .replace(/\b(?:sk-|whsec_|github_pat_|gh[pousr]_)[A-Za-z0-9_+/=-]{16,}/g, '[redacted]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[redacted]')
    .replace(/^(\s*(?:export\s+)?\w*(?:API_KEY|PASSWORD|SECRET|TOKEN)\s*=\s*).+$/gim, '$1[redacted]')
}

async function respond(run: () => unknown): Promise<CallToolResult> {
  try {
    const value = await run()
    return { content: [{ type: 'text', text: JSON.stringify(value, redact) }] }
  } catch (error) {
    const message = error instanceof BridgeError ? error.message : 'Unexpected bridge error. Check the local terminal.'
    console.warn(message)
    return { isError: true, content: [{ type: 'text', text: message }] }
  }
}

export function registerTools(server: McpServer) {
  server.registerTool(
    'list_projects',
    {
      description: 'List the allowed Codex projects and their Linux paths.',
      inputSchema: z.strictObject({}),
      annotations: read,
    },
    () => respond(() => projects),
  )

  server.registerTool(
    'list_threads',
    {
      description: 'List recent interactive Codex threads, including terminal sessions, newest first.',
      inputSchema: z.strictObject({ project: project.optional(), limit }),
      annotations: read,
    },
    (args) => respond(() => listThreads(args.project, args.limit)),
  )

  server.registerTool(
    'start_thread',
    {
      description: 'Start Codex in a configured project. Returns IDs immediately. Use get_result after completion.',
      inputSchema: z.strictObject({ project, prompt, title, requestKey }),
      annotations: write,
    },
    (args) => respond(() => startThread(args.project, args.prompt, args.title, args.requestKey)),
  )

  server.registerTool(
    'send_prompt',
    {
      description: 'Continue an idle thread with a new turn. Returns immediately. Use steer_turn for active work.',
      inputSchema: z.strictObject({ threadId, prompt, requestKey }),
      annotations: write,
    },
    (args) => respond(() => sendPrompt(args.threadId, args.prompt, args.requestKey)),
  )

  server.registerTool(
    'steer_turn',
    {
      description: 'Add instructions to the specified active turn without starting a new one.',
      inputSchema: z.strictObject({ threadId, turnId, prompt, requestKey }),
      annotations: write,
    },
    (args) => respond(() => steerTurn(args.threadId, args.turnId, args.prompt, args.requestKey)),
  )

  server.registerTool(
    'get_status',
    {
      description: 'Inspect the latest or specified turn and get the terminal command for approvals and user input.',
      inputSchema: z.strictObject({ threadId, turnId: turnId.optional() }),
      annotations: read,
    },
    (args) => respond(() => getStatus(args.threadId, args.turnId)),
  )

  server.registerTool(
    'get_result',
    {
      description: 'Read final Markdown and errors for the specified turn or the most recent completed turn.',
      inputSchema: z.strictObject({ threadId, turnId: turnId.optional() }),
      annotations: read,
    },
    (args) => respond(() => getResult(args.threadId, args.turnId)),
  )

  server.registerTool(
    'interrupt_turn',
    {
      description: 'Interrupt the specified active turn. This can leave partial changes in the project.',
      inputSchema: z.strictObject({ threadId, turnId }),
      annotations: { ...write, openWorldHint: false, idempotentHint: true },
    },
    (args) => respond(() => interruptTurn(args.threadId, args.turnId)),
  )

  server.registerTool(
    'list_turns',
    {
      description: 'Identify recent turns by prompt preview, status and timestamps, newest first.',
      inputSchema: z.strictObject({ threadId, limit }),
      annotations: read,
    },
    (args) => respond(() => listTurns(args.threadId, args.limit)),
  )
}
