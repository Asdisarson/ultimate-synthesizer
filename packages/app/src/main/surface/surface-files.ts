import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type SurfaceFile, surfaceContentType } from './surface-server.js'

/** The surface's page in the built renderer. */
export const SURFACE_INDEX = '/surface.html'

/**
 * The files the surface serves, read once from the built renderer
 * (`out/renderer`): the surface page and the assets, by exact path, with fixed
 * content types. The Mac window's own page is left out, and so is any file
 * whose type is not on the list. Nothing is read from disk per request.
 */
export function loadSurfaceFiles(rendererDir: string): Map<string, SurfaceFile> {
  const files = new Map<string, SurfaceFile>()
  const add = (path: string, file: string) => {
    const type = surfaceContentType(file)
    if (type) files.set(path, { body: readFileSync(file), type })
  }
  add(SURFACE_INDEX, join(rendererDir, 'surface.html'))
  const assets = join(rendererDir, 'assets')
  for (const entry of readdirSync(assets, { withFileTypes: true })) {
    if (entry.isFile()) add(`/assets/${entry.name}`, join(assets, entry.name))
  }
  if (!files.has(SURFACE_INDEX)) throw new Error(`no surface page in ${rendererDir}`)
  return files
}
