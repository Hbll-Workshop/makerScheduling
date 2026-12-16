/**
 * The shared-projects API, run as a Cloudflare Pages Function (`functions/api/[[path]].ts`).
 *
 *   GET    /api/projects       every project's summary, deleted ones included so clients drop them
 *   GET    /api/projects/:id   one project with its data
 *   PUT    /api/projects/:id   save { name, data, baseVersion }: 409 with the stored copy if
 *                              another computer saved since baseVersion
 *   DELETE /api/projects/:id   delete (kept as a tombstone, so stale clients don't re-upload it)
 */
import { verifyAccessToken, type AccessIdentity, type FetchKeys } from './access'

/** The parts of Cloudflare's D1 binding this uses, so tests can stand in a local SQLite. */
export interface D1Statement {
  bind(...values: unknown[]): D1Statement
  first<T>(): Promise<T | null>
  all<T>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}
export interface D1Like {
  prepare(sql: string): D1Statement
}

export interface Env {
  DB?: D1Like
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  /** `"true"` skips the Access check. Only for `npm run dev:sync` on your own machine. */
  ACCESS_DISABLED?: string
}

export interface ProjectSummary {
  id: string
  name: string
  version: number
  updatedAt: string
  updatedBy: string | null
  deleted: boolean
}

export interface StoredProject extends ProjectSummary {
  /** The project JSON; `null` once deleted. */
  data: unknown
}

interface Row {
  id: string
  name: string
  data?: string
  version: number
  updated_at: string
  updated_by: string | null
  deleted: number
}

export const MAX_PROJECT_BYTES = 1_000_000
const ID = /^[\w-]{1,64}$/

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
const error = (status: number, message: string) => json({ error: message }, status)

const summary = (row: Row): ProjectSummary => ({
  id: row.id,
  name: row.name,
  version: row.version,
  updatedAt: row.updated_at,
  updatedBy: row.updated_by,
  deleted: row.deleted !== 0,
})
const stored = (row: Row): StoredProject => ({ ...summary(row), data: row.deleted ? null : JSON.parse(row.data ?? 'null') })

const cookie = (request: Request, name: string) =>
  request.headers
    .get('cookie')
    ?.split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1)

async function authorise(request: Request, env: Env, fetchKeys?: FetchKeys): Promise<AccessIdentity | Response> {
  if (env.ACCESS_DISABLED === 'true') return { email: request.headers.get('cf-access-authenticated-user-email') ?? '' }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || env.ACCESS_AUD.startsWith('PASTE-')) {
    return error(500, 'The Access check is not set up: set ACCESS_TEAM_DOMAIN and ACCESS_AUD in wrangler.toml.')
  }
  const token = request.headers.get('cf-access-jwt-assertion') ?? cookie(request, 'CF_Authorization')
  if (!token) return error(401, 'Not signed in through Cloudflare Access.')
  const identity = await verifyAccessToken(token, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD }, Date.now(), fetchKeys)
  return identity ?? error(401, 'The Cloudflare Access token is not valid for this site.')
}

const SUMMARY_COLUMNS = 'id, name, version, updated_at, updated_by, deleted'
const ALL_COLUMNS = `${SUMMARY_COLUMNS}, data`

const readRow = (db: D1Like, id: string) => db.prepare(`SELECT ${ALL_COLUMNS} FROM projects WHERE id = ?`).bind(id).first<Row>()

async function put(db: D1Like, id: string, request: Request, who: string, now: string): Promise<Response> {
  let body: { name?: unknown; data?: unknown; baseVersion?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return error(400, 'The body must be JSON.')
  }
  const { name, data, baseVersion } = body
  if (typeof name !== 'string' || name.length > 200) return error(400, 'name must be a string of at most 200 characters.')
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return error(400, 'data must be a project object.')
  if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 0) {
    return error(400, 'baseVersion must be a whole number, 0 for a new project.')
  }
  const text = JSON.stringify(data)
  if (new TextEncoder().encode(text).length > MAX_PROJECT_BYTES) return error(413, 'The project is too large to sync.')

  const result =
    baseVersion === 0
      ? await db
          .prepare(
            `INSERT INTO projects (id, name, data, version, updated_at, updated_by, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)
             ON CONFLICT(id) DO NOTHING`,
          )
          .bind(id, name, text, now, who || null)
          .run()
      : await db
          .prepare(
            `UPDATE projects SET name = ?, data = ?, version = version + 1, updated_at = ?, updated_by = ?
             WHERE id = ? AND version = ? AND deleted = 0`,
          )
          .bind(name, text, now, who || null, id, baseVersion)
          .run()
  if (result.meta.changes === 1) return json({ version: baseVersion + 1, updatedAt: now })

  // Someone else saved (or deleted) first: send back what's stored so the client can choose.
  const row = await readRow(db, id)
  return json({ error: 'Changed on another computer.', project: row ? stored(row) : null }, 409)
}

export async function handleApi(request: Request, env: Env, options: { now?: () => Date; fetchKeys?: FetchKeys } = {}): Promise<Response> {
  const url = new URL(request.url)
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean)
  if (parts[0] !== 'projects' || parts.length > 2) return error(404, 'Not found.')
  const id = parts[1] === undefined ? undefined : decodeURIComponent(parts[1])
  if (id !== undefined && !ID.test(id)) return error(400, 'That project id is not valid.')

  const identity = await authorise(request, env, options.fetchKeys)
  if (identity instanceof Response) return identity
  const db = env.DB
  if (!db) return error(500, 'No D1 database is bound as DB: see wrangler.toml.')
  const now = (options.now?.() ?? new Date()).toISOString()

  try {
    if (id === undefined) {
      if (request.method !== 'GET') return error(405, 'Use GET.')
      const { results } = await db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM projects ORDER BY updated_at DESC`).all<Row>()
      return json({ projects: results.map(summary) })
    }
    switch (request.method) {
      case 'GET': {
        const row = await readRow(db, id)
        return row ? json({ project: stored(row) }) : error(404, 'No such project.')
      }
      case 'PUT':
        return await put(db, id, request, identity.email, now)
      case 'DELETE':
        // An upsert, so a project deleted before it was ever uploaded still leaves a tombstone.
        await db
          .prepare(
            `INSERT INTO projects (id, name, data, version, updated_at, updated_by, deleted) VALUES (?, '', 'null', 1, ?, ?, 1)
             ON CONFLICT(id) DO UPDATE SET deleted = 1, data = 'null', version = version + 1,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by
             WHERE deleted = 0`,
          )
          .bind(id, now, identity.email || null)
          .run()
        return json({ ok: true })
      default:
        return error(405, 'Use GET, PUT or DELETE.')
    }
  } catch (e) {
    return error(500, `Database error: ${e instanceof Error ? e.message : String(e)}`)
  }
}
