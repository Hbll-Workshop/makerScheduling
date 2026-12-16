/**
 * Keeps this browser's projects in step with the shared copy on the server (the hosted site only).
 * localStorage stays the instant autosave; this module records, per project, which server version
 * the local copy was based on and whether it has been edited since, and works out what to send or
 * fetch on each sync.
 */
import type { ProjectSummary, StoredProject } from '../server/api'

export type { ProjectSummary, StoredProject }

export const SYNC_KEY = 'scheduleMaker.sync.v1'

export interface ProjectSyncState {
  /** The server version the local copy is based on; 0 if it has never been uploaded. */
  version: number
  /** Edited since that version. */
  dirty: boolean
}

export interface SyncMeta {
  projects: Record<string, ProjectSyncState>
  /** Deleted here, waiting to tell the server. */
  deleted: string[]
}

type ReadStorage = Pick<Storage, 'getItem'>
type WriteStorage = Pick<Storage, 'setItem'>

export const emptyMeta = (): SyncMeta => ({ projects: {}, deleted: [] })

/** Meta as stored, or `null` if this browser has never synced. */
export function readMeta(storage: ReadStorage | undefined): SyncMeta | null {
  try {
    const text = storage?.getItem(SYNC_KEY)
    if (!text) return null
    const raw = JSON.parse(text) as Partial<SyncMeta>
    const projects: Record<string, ProjectSyncState> = {}
    for (const [id, s] of Object.entries(raw.projects ?? {})) {
      if (typeof s?.version === 'number' && typeof s.dirty === 'boolean') projects[id] = { version: s.version, dirty: s.dirty }
    }
    return { projects, deleted: Array.isArray(raw.deleted) ? raw.deleted.filter((d) => typeof d === 'string') : [] }
  } catch {
    return null
  }
}

/** Reads, changes and writes the meta in one step; always re-read so two tabs don't undo each other. */
export function updateMeta(storage: (ReadStorage & WriteStorage) | undefined, change: (meta: SyncMeta) => void): SyncMeta {
  const meta = readMeta(storage) ?? emptyMeta()
  change(meta)
  try {
    storage?.setItem(SYNC_KEY, JSON.stringify(meta))
  } catch {
    // Storage full or blocked: the app already warns that it isn't saving.
  }
  return meta
}

/** What one sync pass should do, project by project. */
export interface SyncPlan {
  /** Server copy is newer and nothing changed here: fetch it. */
  pull: string[]
  /** Changed here and the server hasn't moved on: send it. */
  push: string[]
  /** Changed here and on the server (or deleted there): ask which to keep. */
  conflict: string[]
  /** Deleted on the server, unchanged here: drop it. */
  removeLocal: string[]
  /** Deleted here: tell the server. */
  deleteRemote: string[]
}

/**
 * Compares local projects with the server's list. A local project with no sync state is one from
 * before syncing existed, so it's uploaded. A project marked `{ version: 0, dirty: false }` (the
 * example a new browser opens with) is left alone until someone edits it.
 */
export function planSync(localIds: readonly string[], meta: SyncMeta, remote: readonly ProjectSummary[]): SyncPlan {
  const plan: SyncPlan = { pull: [], push: [], conflict: [], removeLocal: [], deleteRemote: [] }
  const byId = new Map(remote.map((r) => [r.id, r]))
  const local = new Set(localIds)
  const pendingDeletes = new Set(meta.deleted)

  for (const id of pendingDeletes) {
    if (byId.get(id)?.deleted !== true) plan.deleteRemote.push(id)
  }
  for (const id of local) {
    if (pendingDeletes.has(id)) continue
    const r = byId.get(id)
    const m = meta.projects[id] ?? { version: 0, dirty: true }
    if (!r) {
      if (m.version === 0) {
        if (m.dirty) plan.push.push(id)
      } else plan.conflict.push(id) // Was on the server, now gone without a tombstone.
    } else if (r.deleted) {
      if (m.dirty) plan.conflict.push(id)
      else plan.removeLocal.push(id)
    } else if (r.version === m.version) {
      if (m.dirty) plan.push.push(id)
    } else if (r.version > m.version && !m.dirty) {
      plan.pull.push(id)
    } else {
      plan.conflict.push(id)
    }
  }
  for (const r of remote) {
    if (!local.has(r.id) && !r.deleted && !pendingDeletes.has(r.id)) plan.pull.push(r.id)
  }
  return plan
}

/* ---- Talking to /api ---- */

/**
 * - `unavailable`: there's no sync server here (the desktop app, `npm run dev`); stay local.
 * - `offline`: the network failed; try again later.
 * - `signedOut`: the Cloudflare Access session expired; a reload signs in again.
 * - `error`: the server answered with an error.
 */
export type Failure =
  | { kind: 'unavailable' }
  | { kind: 'offline' }
  | { kind: 'signedOut' }
  | { kind: 'error'; message: string; status?: number }

export type Result<T> = ({ ok: true } & T) | ({ ok: false } & Failure)

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export function syncSupported(location: Pick<Location, 'protocol'>): boolean {
  return location.protocol === 'https:' || location.protocol === 'http:'
}

async function call<T>(fetchFn: Fetch, path: string, init: RequestInit = {}, conflictOk = false): Promise<Result<{ status: number; body: T }>> {
  let response: Response
  try {
    // Access answers an expired session with a redirect to its sign-in page; don't follow it.
    response = await fetchFn(path, { ...init, redirect: 'manual', credentials: 'same-origin', headers: { 'content-type': 'application/json', ...init.headers } })
  } catch {
    return { ok: false, kind: 'offline' }
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400) || response.status === 401) {
    return { ok: false, kind: 'signedOut' }
  }
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
    // A static host answering with index.html, or no Functions deployed: there's no API here.
    return response.ok || response.status === 404 || response.status === 405 ? { ok: false, kind: 'unavailable' } : { ok: false, kind: 'offline' }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { ok: false, kind: 'error', message: 'The server sent a reply that could not be read.' }
  }
  if (response.ok || (conflictOk && response.status === 409)) return { ok: true, status: response.status, body: body as T }
  const message = (body as { error?: unknown })?.error
  return { ok: false, kind: 'error', status: response.status, message: typeof message === 'string' ? message : `The server answered ${response.status}.` }
}

const projectPath = (id: string) => `/api/projects/${encodeURIComponent(id)}`

export async function listProjects(fetchFn: Fetch): Promise<Result<{ projects: ProjectSummary[] }>> {
  const r = await call<{ projects: ProjectSummary[] }>(fetchFn, '/api/projects')
  return r.ok ? { ok: true, projects: r.body.projects } : r
}

export async function getProject(fetchFn: Fetch, id: string): Promise<Result<{ project: StoredProject | null }>> {
  const r = await call<{ project: StoredProject }>(fetchFn, projectPath(id))
  if (r.ok) return { ok: true, project: r.body.project }
  if (r.kind === 'error' && r.status === 404) return { ok: true, project: null }
  return r
}

export type PutOutcome = { saved: true; version: number; updatedAt: string } | { saved: false; theirs: StoredProject | null }

export async function putProject(fetchFn: Fetch, id: string, name: string, data: unknown, baseVersion: number): Promise<Result<{ outcome: PutOutcome }>> {
  const r = await call<{ version: number; updatedAt: string; project?: StoredProject | null }>(
    fetchFn,
    projectPath(id),
    { method: 'PUT', body: JSON.stringify({ name, data, baseVersion }) },
    true,
  )
  if (!r.ok) return r
  return {
    ok: true,
    outcome: r.status === 409 ? { saved: false, theirs: r.body.project ?? null } : { saved: true, version: r.body.version, updatedAt: r.body.updatedAt },
  }
}

export async function deleteProject(fetchFn: Fetch, id: string): Promise<Result<object>> {
  const r = await call<object>(fetchFn, projectPath(id), { method: 'DELETE' })
  return r.ok ? { ok: true } : r
}
