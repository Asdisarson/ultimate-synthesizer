export type ToolResult = {
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

export function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
}

export function fail(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err)
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true }
}
