import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it } from 'vitest'
import { clearAccessKeyCache, teamOrigin, verifyAccessToken } from '../src/server/access'
import { handleApi, type D1Like, type D1Statement, type Env } from '../src/server/api'
import { listProjects, planSync, putProject, readMeta, updateMeta, type ProjectSummary, type SyncMeta } from '../src/app/sync'

// Loaded at run time: this Vitest's bundler doesn't know node:sqlite is built in.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

/** Cloudflare D1's statement API over Node's built-in SQLite, with the real migration applied. */
function localD1(): D1Like {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../migrations/0001_projects.sql', import.meta.url), 'utf8'))
  const statement = (sql: string, values: unknown[] = []): D1Statement => {
    const s = () => db.prepare(sql)
    const args = values as (string | number | null)[]
    return {
      bind: (...more) => statement(sql, [...values, ...more]),
      first: async <T,>() => (s().get(...args) as T | undefined) ?? null,
      all: async <T,>() => ({ results: s().all(...args) as T[] }),
      run: async () => ({ meta: { changes: Number(s().run(...args).changes) } }),
    }
  }
  return { prepare: (sql) => statement(sql) }
}

const project = (name: string, extra: Record<string, unknown> = {}) => ({ version: 1, name, ...extra })

describe('shared projects API', () => {
  let env: Env
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await handleApi(
      new Request(`https://schedule.example${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers }),
      env,
    )
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  beforeEach(() => {
    env = { DB: localD1(), ACCESS_DISABLED: 'true' }
  })

  it('creates, lists and reads a project', async () => {
    expect((await call('PUT', '/api/projects/a', { name: 'Cafe', data: project('Cafe'), baseVersion: 0 })).body).toMatchObject({ version: 1 })
    const list = await call('GET', '/api/projects')
    expect(list.body.projects).toEqual([expect.objectContaining({ id: 'a', name: 'Cafe', version: 1, deleted: false })])
    expect((await call('GET', '/api/projects/a')).body.project.data).toEqual(project('Cafe'))
    expect((await call('GET', '/api/projects/missing')).status).toBe(404)
  })

  it('refuses a save based on an old version and returns the stored copy', async () => {
    await call('PUT', '/api/projects/a', { name: 'Cafe', data: project('Cafe'), baseVersion: 0 })
    expect((await call('PUT', '/api/projects/a', { name: 'Cafe', data: project('Cafe', { n: 1 }), baseVersion: 1 })).body.version).toBe(2)
    const stale = await call('PUT', '/api/projects/a', { name: 'Cafe', data: project('Cafe', { n: 'other' }), baseVersion: 1 })
    expect(stale.status).toBe(409)
    expect(stale.body.project).toMatchObject({ version: 2, data: project('Cafe', { n: 1 }) })
  })

  it('refuses to create over an existing id', async () => {
    await call('PUT', '/api/projects/a', { name: 'One', data: project('One'), baseVersion: 0 })
    const again = await call('PUT', '/api/projects/a', { name: 'Two', data: project('Two'), baseVersion: 0 })
    expect(again.status).toBe(409)
    expect(again.body.project.name).toBe('One')
  })

  it('keeps a tombstone on delete, so stale saves are refused', async () => {
    await call('PUT', '/api/projects/a', { name: 'Cafe', data: project('Cafe'), baseVersion: 0 })
    await call('DELETE', '/api/projects/a')
    const list = await call('GET', '/api/projects')
    expect(list.body.projects[0]).toMatchObject({ id: 'a', deleted: true, version: 2 })
    const stale = await call('PUT', '/api/projects/a', { name: 'Cafe', data: project('Cafe'), baseVersion: 1 })
    expect(stale.status).toBe(409)
    expect(stale.body.project).toMatchObject({ deleted: true, data: null })
    // Deleting something never uploaded still leaves a tombstone; deleting twice changes nothing.
    await call('DELETE', '/api/projects/b')
    await call('DELETE', '/api/projects/b')
    expect((await call('GET', '/api/projects/b')).body.project).toMatchObject({ deleted: true, version: 1 })
  })

  it('records who saved, from the Access email header', async () => {
    await call('PUT', '/api/projects/a', { name: 'Cafe', data: project('Cafe'), baseVersion: 0 }, { 'cf-access-authenticated-user-email': 'sam@example.org' })
    expect((await call('GET', '/api/projects')).body.projects[0].updatedBy).toBe('sam@example.org')
  })

  it('rejects bad input', async () => {
    expect((await call('PUT', '/api/projects/a', { name: 'x', data: [], baseVersion: 0 })).status).toBe(400)
    expect((await call('PUT', '/api/projects/a', { name: 'x', data: {}, baseVersion: -1 })).status).toBe(400)
    expect((await call('PUT', '/api/projects/a%2Fb', { name: 'x', data: {}, baseVersion: 0 })).status).toBe(400)
    expect((await call('GET', '/api/other')).status).toBe(404)
    expect((await call('POST', '/api/projects')).status).toBe(405)
  })

  it('refuses requests when the Access check is not configured or the token is missing', async () => {
    env = { DB: localD1() }
    expect((await call('GET', '/api/projects')).status).toBe(500)
    env = { DB: localD1(), ACCESS_TEAM_DOMAIN: 'team', ACCESS_AUD: 'aud' }
    expect((await call('GET', '/api/projects')).status).toBe(401)
    expect((await call('GET', '/api/projects', undefined, { 'cf-access-jwt-assertion': 'not.a.token' })).status).toBe(401)
  })
})

describe('Access token check', () => {
  const encode = (value: object | Uint8Array) =>
    Buffer.from(value instanceof Uint8Array ? value : JSON.stringify(value)).toString('base64url')
  const config = { teamDomain: 'team', aud: 'app-aud' }
  const now = Date.UTC(2026, 11, 7)

  async function signer() {
    const pair = (await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
    const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' }
    const sign = async (payload: object, kid = 'k1') => {
      const head = `${encode({ alg: 'RS256', kid })}.${encode(payload)}`
      const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(head)))
      return `${head}.${encode(sig)}`
    }
    return { sign, fetchKeys: async () => [jwk] }
  }
  const good = { aud: ['app-aud'], iss: 'https://team.cloudflareaccess.com', exp: now / 1000 + 600, email: 'sam@example.org' }

  beforeEach(clearAccessKeyCache)

  it('accepts a current token for this application', async () => {
    const { sign, fetchKeys } = await signer()
    expect(await verifyAccessToken(await sign(good), config, now, fetchKeys)).toEqual({ email: 'sam@example.org' })
  })

  it('rejects expired tokens, other applications, other teams and unknown keys', async () => {
    const { sign, fetchKeys } = await signer()
    expect(await verifyAccessToken(await sign({ ...good, exp: now / 1000 - 1 }), config, now, fetchKeys)).toBeNull()
    expect(await verifyAccessToken(await sign({ ...good, aud: ['other'] }), config, now, fetchKeys)).toBeNull()
    expect(await verifyAccessToken(await sign({ ...good, iss: 'https://evil.cloudflareaccess.com' }), config, now, fetchKeys)).toBeNull()
    expect(await verifyAccessToken(await sign(good, 'k2'), config, now, fetchKeys)).toBeNull()
  })

  it('rejects a token signed by a different key', async () => {
    const real = await signer()
    const forger = await signer()
    expect(await verifyAccessToken(await forger.sign(good), config, now, real.fetchKeys)).toBeNull()
  })

  it('accepts the team name in any usual spelling', () => {
    for (const spelling of ['team', 'team.cloudflareaccess.com', 'https://team.cloudflareaccess.com/']) {
      expect(teamOrigin(spelling)).toBe('https://team.cloudflareaccess.com')
    }
  })
})

describe('sync plan', () => {
  const remote = (id: string, version: number, deleted = false): ProjectSummary => ({
    id, name: id, version, updatedAt: '2026-12-07T00:00:00.000Z', updatedBy: null, deleted,
  })
  const meta = (projects: SyncMeta['projects'] = {}, deleted: string[] = []): SyncMeta => ({ projects, deleted })

  it('uploads projects from before syncing existed, and fetches ones this browser lacks', () => {
    expect(planSync(['old'], meta(), [remote('theirs', 3)])).toMatchObject({ push: ['old'], pull: ['theirs'] })
  })

  it('leaves the untouched example alone', () => {
    expect(planSync(['example'], meta({ example: { version: 0, dirty: false } }), [])).toEqual({
      pull: [], push: [], conflict: [], removeLocal: [], deleteRemote: [],
    })
  })

  it('pushes local edits, pulls remote ones, and flags edits on both sides', () => {
    const m = meta({ mine: { version: 2, dirty: true }, theirs: { version: 2, dirty: false }, both: { version: 2, dirty: true }, same: { version: 2, dirty: false } })
    const plan = planSync(['mine', 'theirs', 'both', 'same'], m, [remote('mine', 2), remote('theirs', 3), remote('both', 3), remote('same', 2)])
    expect(plan).toMatchObject({ push: ['mine'], pull: ['theirs'], conflict: ['both'] })
  })

  it('follows deletes in both directions', () => {
    const m = meta({ clean: { version: 1, dirty: false }, edited: { version: 1, dirty: true } }, ['gone'])
    const plan = planSync(['clean', 'edited'], m, [remote('clean', 2, true), remote('edited', 2, true), remote('gone', 4)])
    expect(plan).toMatchObject({ removeLocal: ['clean'], conflict: ['edited'], deleteRemote: ['gone'], pull: [] })
  })

  it('treats a synced project missing from the server as a conflict, not a silent loss', () => {
    expect(planSync(['lost'], meta({ lost: { version: 3, dirty: false } }), []).conflict).toEqual(['lost'])
  })

  it('keeps its state in storage', () => {
    const store = new Map<string, string>()
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
    expect(readMeta(storage)).toBeNull()
    updateMeta(storage, (m) => void (m.projects.a = { version: 1, dirty: true }))
    expect(readMeta(storage)).toEqual({ projects: { a: { version: 1, dirty: true } }, deleted: [] })
  })
})

describe('sync client', () => {
  const reply = (body: string, init: ResponseInit & { headers?: Record<string, string> } = {}) => async () => new Response(body, init)

  it('reports no server when the site answers with its HTML page', async () => {
    expect(await listProjects(reply('<!doctype html>', { headers: { 'content-type': 'text/html' } }))).toEqual({ ok: false, kind: 'unavailable' })
  })

  it('reports an expired sign-in when Access redirects', async () => {
    const redirect = async () => Response.redirect('https://team.cloudflareaccess.com/login', 302)
    expect(await listProjects(redirect)).toEqual({ ok: false, kind: 'signedOut' })
  })

  it('reports offline when the request fails', async () => {
    expect(await listProjects(async () => { throw new TypeError('network') })).toEqual({ ok: false, kind: 'offline' })
  })

  it('turns a 409 into the other computer\'s copy', async () => {
    const theirs = { id: 'a', name: 'A', version: 2, updatedAt: 'x', updatedBy: null, deleted: false, data: {} }
    const r = await putProject(reply(JSON.stringify({ project: theirs }), { status: 409, headers: { 'content-type': 'application/json' } }), 'a', 'A', {}, 1)
    expect(r).toEqual({ ok: true, outcome: { saved: false, theirs } })
  })
})
