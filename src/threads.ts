import type { Item, Notification, Page, Thread, Turn } from './app-server.ts'

import { BridgeError, request } from './app-server.ts'
import { attachCommand, projectFor, projects } from './config.ts'
import { digest, submitOnce } from './state.ts'

const attached = new Set<string>()
const activity = new Map<string, { turnId: string; description: string }>()
const submitting = new Set<string>()

function projectNamed(name: string) {
  const project = projects.find((project) => project.name === name)
  if (!project || projectFor(project.path) !== project) throw new BridgeError('Unknown or unavailable project.')
  return project
}

function checkThread(thread: Thread, path?: string) {
  const project = projectFor(thread.cwd)
  if (!project || (path && project.path !== path)) throw new BridgeError('Thread is outside the configured project.')
  return { thread, project }
}

/** Authorize from current server metadata, including for threads discovered before a reconnect. */
export async function readThread(threadId: string) {
  const { thread } = await request('thread/read', { threadId, includeTurns: false })
  return checkThread(thread)
}

async function resume(threadId: string, path: string) {
  const { thread } = await request('thread/resume', { threadId, excludeTurns: true })
  checkThread(thread, path)
  attached.add(threadId)
  return thread
}

export async function reconnectThreads() {
  activity.clear()
  for (const threadId of attached) {
    try {
      const { thread, project } = await readThread(threadId)
      if (thread.status.type === 'active') await resume(threadId, project.path)
      else attached.delete(threadId)
    } catch {
      console.warn(`Could not reattach to ${threadId}`)
    }
  }
}

export function notify({ method, params, id }: Notification) {
  const threadId = params?.threadId
  if (!attached.has(threadId)) return

  if (method === 'thread/closed') {
    attached.delete(threadId)
    activity.delete(threadId)
  } else if (method === 'turn/started' || method === 'turn/completed') {
    activity.delete(threadId)
    console.info(`${threadId} turn ${params.turn?.id} ${params.turn?.status}`)
  } else if (method === 'item/started' && params.turnId && params.item) {
    activity.set(threadId, { turnId: params.turnId, description: params.item.type })
  } else if (id !== undefined) {
    // Codex fans requests out to attached clients. An error response here would
    // resolve the request for everyone, including the terminal waiting to answer.
    console.warn(`${threadId} needs local input (${method}). Run ${attachCommand(threadId)}`)
  }
}

function timestamp(seconds: number | null) {
  return seconds == null ? null : new Date(seconds * 1000).toISOString()
}

function preview(text: string) {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160)
}

function status(thread: Thread, turn?: Turn) {
  if (turn && turn.status !== 'inProgress') return turn.status
  if (thread.status.type !== 'active') return thread.status.type

  const flags = thread.status.activeFlags
  if (flags.includes('waitingOnApproval')) return 'waitingForApproval'
  if (flags.includes('waitingOnUserInput')) return 'awaitingUserInput'
  return 'running'
}

export async function listThreads(name: string | undefined, limit: number) {
  const selected = name ? [projectNamed(name)] : projects
  const { data } = await request('thread/list', {
    cwd: selected.map((project) => project.path),
    limit,
    sortKey: 'updated_at',
    sourceKinds: ['cli', 'vscode', 'appServer'],
    modelProviders: [],
    useStateDbOnly: true,
  })

  return data.flatMap((thread) => {
    const project = projectFor(thread.cwd)
    if (!project || !selected.includes(project)) return []

    return [
      {
        project: project.name,
        threadId: thread.id,
        title: thread.name || preview(thread.preview),
        status: status(thread),
        updatedAt: timestamp(thread.updatedAt),
      },
    ]
  })
}

/** Call only after checking the thread's project. Turn headers are newest first. */
export async function* turnHistory(threadId: string, limit = 50) {
  let cursor: string | null = null
  do {
    const page: Page<Turn> = await request('thread/turns/list', { threadId, limit, cursor, itemsView: 'notLoaded' })
    yield* page.data
    cursor = page.nextCursor
  } while (cursor)
}

async function findTurn(threadId: string, turnId?: string, completedOnly = false) {
  for await (const turn of turnHistory(threadId, turnId || completedOnly ? 50 : 1)) {
    if (turnId ? turn.id === turnId : !completedOnly || turn.status === 'completed') return turn
  }

  if (turnId) throw new BridgeError('Turn not found in this thread.')
}

export async function listTurns(threadId: string, limit: number) {
  const { thread } = await readThread(threadId)
  const { data } = await request('thread/turns/list', { threadId, limit, itemsView: 'summary' })

  return data.map((turn) => {
    const message = turn.items.find((item) => item.type === 'userMessage')
    const prompt = message?.content
      ?.filter((input) => input.type === 'text')
      .map((input) => input.text)
      .join(' ')
    return {
      turnId: turn.id,
      prompt: preview(prompt ?? ''),
      status: status(thread, turn),
      startedAt: timestamp(turn.startedAt),
      completedAt: timestamp(turn.completedAt),
    }
  })
}

export async function getStatus(threadId: string, turnId?: string) {
  const { thread, project } = await readThread(threadId)
  const turn = await findTurn(threadId, turnId)
  const recent = activity.get(threadId)
  const live = !turnId && thread.status.type === 'active'

  return {
    project: project.name,
    threadId,
    turnId: live && turn?.status !== 'inProgress' ? recent?.turnId : turn?.id,
    status: live ? status(thread) : status(thread, turn),
    activity: recent && recent.turnId === turn?.id ? recent.description : undefined,
    startedAt: timestamp(turn?.startedAt ?? null),
    completedAt: timestamp(turn?.completedAt ?? null),
    attach: attachCommand(threadId),
  }
}

/** Read the original item, not a possibly abbreviated summary or streamed text delta. */
async function finalAnswer(threadId: string, turnId: string) {
  let cursor: string | null = null
  do {
    const page: Page<{ item: Item }> = await request('thread/items/list', {
      threadId,
      turnId,
      cursor,
      limit: 10,
      sortDirection: 'desc',
    })
    for (const { item } of page.data) {
      if (item.type === 'agentMessage' && (item.phase === 'final_answer' || item.phase == null)) return item.text
    }
    cursor = page.nextCursor
  } while (cursor)

  return null
}

export async function getResult(threadId: string, turnId?: string) {
  const { thread, project } = await readThread(threadId)
  const turn = await findTurn(threadId, turnId, true)
  if (!turn) throw new BridgeError('No completed turn yet. Check get_status or list_turns.')

  return {
    project: project.name,
    threadId,
    turnId: turn.id,
    status: status(thread, turn),
    error: turn.error?.message ?? null,
    response: turn.status === 'completed' ? await finalAnswer(threadId, turn.id) : null,
  }
}

function input(prompt: string) {
  return [{ type: 'text', text: prompt, text_elements: [] }]
}

async function startTurn(project: string, threadId: string, prompt: string) {
  const { turn } = await request('turn/start', { threadId, input: input(prompt) })
  return { project, threadId, turnId: turn.id, status: turn.status, attach: attachCommand(threadId) }
}

export function startThread(name: string, prompt: string, title?: string, requestKey?: string) {
  const project = projectNamed(name)
  return submitOnce(digest(['start', project.path, prompt, title, requestKey]), async () => {
    const { thread } = await request('thread/start', { cwd: project.path })
    checkThread(thread, project.path)
    attached.add(thread.id)
    console.info(`${name} created ${thread.id}`)

    const receipt = await startTurn(name, thread.id, prompt)
    if (title) {
      try {
        await request('thread/name/set', { threadId: thread.id, name: title })
      } catch {
        return { ...receipt, warning: 'Turn started, but the title could not be confirmed.' }
      }
    }

    return receipt
  })
}

export async function sendPrompt(threadId: string, prompt: string, requestKey?: string) {
  if (submitting.has(threadId)) throw new BridgeError('A submission is in progress. Check get_status.')
  submitting.add(threadId)

  try {
    const { thread, project } = await readThread(threadId)
    const current = thread.status.type === 'active' ? thread : await resume(threadId, project.path)
    if (current.status.type === 'active') {
      return {
        ...(await getStatus(threadId)),
        message: 'Prompt not sent. Use steer_turn to add instructions, queue in the CLI, or wait and resend.',
      }
    }

    return await submitOnce(digest(['send', project.path, threadId, prompt, requestKey]), () =>
      startTurn(project.name, threadId, prompt),
    )
  } finally {
    submitting.delete(threadId)
  }
}

export async function steerTurn(threadId: string, turnId: string, prompt: string, requestKey?: string) {
  const { thread, project } = await readThread(threadId)
  if (thread.status.type !== 'active') throw new BridgeError('Thread is not active on this App Server.')

  return submitOnce(digest(['steer', project.path, threadId, turnId, prompt, requestKey]), async () => {
    const result = await request('turn/steer', { threadId, expectedTurnId: turnId, input: input(prompt) })
    return { threadId, turnId: result.turnId, status: 'steered' }
  })
}

export async function interruptTurn(threadId: string, turnId: string) {
  const { thread } = await readThread(threadId)
  if (thread.status.type !== 'active') throw new BridgeError('Thread is not active on this App Server.')

  await request('turn/interrupt', { threadId, turnId })
  return { threadId, turnId, status: 'interruptRequested' }
}
