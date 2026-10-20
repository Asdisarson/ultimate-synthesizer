#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { BackendManager } from './backend-manager.js'
import { installExitHandlers } from './process-exit.js'
import { reapDeadHeadlessRunDirs } from './run-dirs.js'
import { registerTools } from './tools.js'

// HARD RULE: stdout is the MCP transport. All logging goes to stderr.

const manager = new BackendManager()
// MCP servers that died left their headless run dirs (and maybe their SC) behind (#40).
reapDeadHeadlessRunDirs(manager.paths.supportDir).then(
  (reaped) => {
    for (const dir of reaped) console.error(`[usyn-mcp] removed ${dir}: its MCP server is gone`)
  },
  (err: unknown) => console.error(`[usyn-mcp] could not reap old headless run dirs: ${err}`),
)
const server = new McpServer({ name: 'ultimate-synthesizer', version: '0.1.0' })
registerTools(server, manager)

// A closed pipe, a signal or a crash: flush the store, stop SC, then exit (#25).
installExitHandlers({
  proc: process,
  stdin: process.stdin,
  stdout: process.stdout,
  dispose: () => manager.dispose(),
  exit: (code) => process.exit(code),
  log: (line) => console.error(line),
})

await server.connect(new StdioServerTransport())
console.error('[usyn-mcp] ready — SuperCollider workstation MCP (stdio)')
