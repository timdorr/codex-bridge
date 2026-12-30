import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'

const absolutePath = z.string().refine(isAbsolute, 'Expected an absolute Linux path')
const config = z
  .strictObject({
    projects: z.record(z.string().regex(/^[\w.-]+$/), absolutePath),
    socket: absolutePath.optional(),
    port: z.int().min(1).max(65535).default(8787),
  })
  .parse(JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8')))

export const port = config.port

const home = process.env.CODEX_HOME || join(homedir(), '.codex')

export const socket = config.socket ?? join(home, 'app-server-control', 'app-server-control.sock')

export const projects = Object.entries(config.projects).map(([name, directory]) => {
  const path = realpathSync(directory)
  if (!statSync(path).isDirectory() || path === '/' || isWindowsMount(path)) {
    throw new Error(`Invalid project directory for ${name}`)
  }

  return { name, path }
})

if (!projects.length || new Set(projects.map((project) => project.path)).size !== projects.length) {
  throw new Error('Configure at least one project and give each directory a single name.')
}

export function isWindowsMount(path: string) {
  return /^\/mnt\/[a-z](?:\/|$)/i.test(path)
}

/** Recheck the canonical directory in case a project was moved or replaced by a symlink. */
export function projectFor(cwd: string) {
  if (!isAbsolute(cwd)) return

  try {
    const path = realpathSync(cwd)
    return projects.find((project) => project.path === path)
  } catch {
    return
  }
}

export function attachCommand(threadId: string) {
  const address = config.socket ? `'unix://${socket.replaceAll("'", "'\\''")}'` : 'unix://'
  return `codex --remote ${address} resume ${z.uuid().parse(threadId)}`
}
