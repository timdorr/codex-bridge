import type { NodeIncomingMessageLike } from '@modelcontextprotocol/node'

import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { createServer } from 'node:http'

import { connect } from './app-server.ts'
import { port } from './config.ts'
import { checkEvents, registerEvents } from './events.ts'
import { notify, reconnectThreads } from './threads.ts'
import { registerTools } from './tools.ts'

const mcp = createMcpHandler(() => {
  const capabilities = { tools: { listChanged: false }, events: {} }
  const server = new McpServer({ name: 'codex-bridge', version: '0.1.0' }, { capabilities })
  registerTools(server)
  registerEvents(server)
  return server
})

const handle = toNodeHandler(mcp)
const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]

const http = createServer((req, res) => {
  const { host, origin } = req.headers
  if (!host || !hosts.includes(host) || (origin !== undefined && origin !== `http://${host}`)) {
    res.writeHead(403).end()
    return
  }
  if (!req.method || req.url !== '/mcp') {
    res.writeHead(404).end()
    return
  }

  void handle(req as NodeIncomingMessageLike, res)
})

http.listen(port, '127.0.0.1', () => {
  console.info(`Codex Bridge listening on http://127.0.0.1:${port}/mcp`)
})

const poll = setInterval(checkEvents, 10_000)
const disconnect = connect(
  (message) => {
    notify(message)
    if (message.method === 'turn/completed') checkEvents()
  },
  () => {
    void reconnectThreads()
    checkEvents()
  },
)

function shutdown() {
  clearInterval(poll)
  http.close()
  disconnect()
  void mcp.close()
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
