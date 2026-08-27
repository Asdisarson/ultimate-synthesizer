#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { BackendManager } from './backend-manager.js'
import { registerTools } from './tools.js'

// HARD RULE: stdout is the MCP transport. All logging goes to stderr.

const manager = new BackendManager()
const server = new McpServer({ name: 'ultimate-synthesizer', version: '0.1.0' })
registerTools(server, manager)

async function shutdown(): Promise<void> {
  try {
    await manager.dispose()
  } finally {
    process.exit(0)
  }
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

await server.connect(new StdioServerTransport())
console.error('[usyn-mcp] ready — SuperCollider workstation MCP (stdio)')
