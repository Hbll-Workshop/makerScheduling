import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { loadLibraryProject, removeLibraryProject, saveLibraryProject, touchEntry, uniqueName, type Library } from './library'
import { newId, normaliseProject, type Project } from './project'
import {
  deleteProject,
  emptyMeta,
  getProject,
  listProjects,
  planSync,
  putProject,
  readMeta,
  syncSupported,
  updateMeta,
  type Failure,
  type Fetch,
  type StoredProject,
} from './sync'

/**
 * - `local`: no sync server (the desktop app or `npm run dev`); saved in this browser only.
 * - `syncing`: sending changes.
 * - `synced`: this browser and the server agree.
 * - `offline`: the server couldn't be reached; changes wait here and go up later.
 * - `signedOut`: the Cloudflare Access session expired; a reload signs in again.
 * - `error`: the server answered with an error (see `errorMessage`).
 */
export type SyncStatus = 'local' | 'syncing' | 'synced' | 'offline' | 'signedOut' | 'error'

/** A project changed both here and on another computer since they last agreed. */
export interface SyncConflict {
  id: string
  mine: Project
  /** The server's copy; `null` or `deleted` when another computer deleted it. */
  theirs: StoredProject | null
}

export interface SyncHost {
  storage: () => Storage | undefined
  library: Library
  setLibrary: Dispatch<SetStateAction<Library>>
  /** Write the open project to storage now, so a sync never misses a pending autosave. */
  flushActive: () => void
  /** The open project was replaced by a newer copy from the server. */
  replaceActive: (project: Project) => void
  /** Open another project (without saving the current one over it). */
  openProject: (id: string, project: Project) => void
  /** The open project is gone (deleted on another computer); open something else. */
  activeRemoved: (remaining: Library['entries']) => void
  /** The untouched example a brand new browser opens with; replaced by the shared projects if there are any. */
  freshId: string | null
}

const PUSH_DELAY_MS = 2000
const POLL_MS = 60_000

const sameContent = (a: Project, b: Project) => JSON.stringify(a) === JSON.stringify(b)
const theirProject = (theirs: StoredProject | null) => (theirs && !theirs.deleted ? normaliseProject(theirs.data) : null)

export function useSync(host: SyncHost, fetchFn: Fetch = (input, init) => fetch(input, init)) {
  const enabled = syncSupported(window.location)
  const [status, setStatus] = useState<SyncStatus>(enabled ? 'synced' : 'local')
  const [errorMessage, setErrorMessage] = useState('')
  const [conflicts, setConflicts] = useState<SyncConflict[]>([])

  const hostRef = useRef(host)
  hostRef.current = host
  /** The library as of this render plus any change the sync has made since. */
  const libraryRef = useRef(host.library)
  libraryRef.current = host.library
  const conflictIds = useRef(new Set<string>())
  const disabled = useRef(!enabled)
  const everConnected = useRef(false)
  const running = useRef(false)
  const again = useRef(false)
  const pushTimer = useRef<number | undefined>(undefined)
  /** Only the first successful sync may swap the example out. */
  const freshPending = useRef(true)

  const changeLibrary = (change: (lib: Library) => Library) => {
    libraryRef.current = change(libraryRef.current)
    hostRef.current.setLibrary(change)
  }

  const fail = (failure: Failure) => {
    if (failure.kind === 'unavailable' && !everConnected.current) {
      disabled.current = true
      setStatus('local')
      return
    }
    setStatus(failure.kind === 'unavailable' ? 'offline' : failure.kind)
    setErrorMessage(failure.kind === 'error' ? failure.message : '')
  }

  /** Stores the server's copy as this browser's copy, or drops the project if the server's is deleted. */
  const adopt = (id: string, theirs: StoredProject | null) => {
    const storage = hostRef.current.storage()
    const library = libraryRef.current
    const project = theirProject(theirs)
    if (project && theirs) {
      saveLibraryProject(storage, id, project)
      updateMeta(storage, (m) => void (m.projects[id] = { version: theirs.version, dirty: false }))
      changeLibrary((lib) => touchEntry(lib, id, project.name, new Date(theirs.updatedAt)))
      if (id === library.activeId) hostRef.current.replaceActive(project)
    } else {
      removeLibraryProject(storage, id)
      updateMeta(storage, (m) => void delete m.projects[id])
      changeLibrary((lib) => ({ ...lib, entries: lib.entries.filter((e) => e.id !== id) }))
      if (id === library.activeId) hostRef.current.activeRemoved(libraryRef.current.entries)
    }
  }

  /** Settles a clash automatically when both sides hold the same thing; otherwise asks. */
  const clash = (id: string, theirs: StoredProject | null) => {
    const storage = hostRef.current.storage()
    const mine = loadLibraryProject(storage, id)
    const project = theirProject(theirs)
    if (!mine) return adopt(id, theirs)
    if (project && theirs && sameContent(project, mine)) {
      updateMeta(storage, (m) => void (m.projects[id] = { version: theirs.version, dirty: false }))
      return
    }
    if (conflictIds.current.has(id)) return
    conflictIds.current.add(id)
    setConflicts((list) => [...list, { id, mine, theirs }])
  }

  const pass = async (): Promise<boolean> => {
    const h = hostRef.current
    h.flushActive()
    const list = await listProjects(fetchFn)
    if (!list.ok) return fail(list), false
    everConnected.current = true
    const storage = h.storage()
    const meta = readMeta(storage) ?? emptyMeta()
    const plan = planSync(
      libraryRef.current.entries.map((e) => e.id).filter((id) => !conflictIds.current.has(id)),
      meta,
      list.projects,
    )

    for (const id of plan.deleteRemote) {
      const r = await deleteProject(fetchFn, id)
      if (!r.ok) return fail(r), false
      updateMeta(storage, (m) => {
        m.deleted = m.deleted.filter((d) => d !== id)
        delete m.projects[id]
      })
    }

    const pulled: { id: string; project: Project; updatedAt: string }[] = []
    for (const id of plan.pull) {
      const r = await getProject(fetchFn, id)
      if (!r.ok) return fail(r), false
      // An edit made while the request was out wins: the next pass sees the clash.
      hostRef.current.flushActive()
      if (readMeta(storage)?.projects[id]?.dirty) continue
      const project = theirProject(r.project)
      if (!project || !r.project) continue
      adopt(id, r.project)
      pulled.push({ id, project, updatedAt: r.project.updatedAt })
    }

    // A new browser opened on the example; if the team already has projects, show those instead.
    const fresh = freshPending.current ? h.freshId : null
    freshPending.current = false
    if (fresh !== null) {
      const state = readMeta(storage)?.projects[fresh]
      const live = list.projects.some((p) => !p.deleted)
      if (live && state && state.version === 0 && !state.dirty && libraryRef.current.activeId === fresh) {
        const newest = [...pulled].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
        if (newest) {
          hostRef.current.openProject(newest.id, newest.project)
          removeLibraryProject(storage, fresh)
          updateMeta(storage, (m) => void delete m.projects[fresh])
          changeLibrary((lib) => ({ activeId: newest.id, entries: lib.entries.filter((e) => e.id !== fresh) }))
        }
      }
    }

    for (const id of plan.push) {
      const project = loadLibraryProject(storage, id)
      if (!project) continue
      const sent = JSON.stringify(project)
      const base = readMeta(storage)?.projects[id]?.version ?? 0
      setStatus('syncing')
      const r = await putProject(fetchFn, id, project.name, project, base)
      if (!r.ok) return fail(r), false
      if (r.outcome.saved) {
        const { version } = r.outcome
        const now = loadLibraryProject(storage, id)
        updateMeta(storage, (m) => void (m.projects[id] = { version, dirty: now !== null && JSON.stringify(now) !== sent }))
      } else {
        clash(id, r.outcome.theirs)
      }
    }

    for (const id of plan.conflict) {
      const r = await getProject(fetchFn, id)
      if (!r.ok) return fail(r), false
      clash(id, r.project)
    }

    for (const id of plan.removeLocal) adopt(id, null)

    setStatus('synced')
    setErrorMessage('')
    return true
  }

  const run = useCallback(async () => {
    if (disabled.current) return
    if (running.current) {
      again.current = true
      return
    }
    running.current = true
    try {
      do {
        again.current = false
        if (!(await pass())) break
      } while (again.current)
    } finally {
      running.current = false
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    void run()
    const wake = () => {
      if (document.visibilityState === 'visible') void run()
    }
    window.addEventListener('focus', wake)
    window.addEventListener('online', wake)
    document.addEventListener('visibilitychange', wake)
    const poll = window.setInterval(wake, POLL_MS)
    return () => {
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', wake)
      document.removeEventListener('visibilitychange', wake)
      window.clearInterval(poll)
      window.clearTimeout(pushTimer.current)
    }
  }, [enabled, run])

  /** A project was edited here: mark it and send it shortly. */
  const markEdited = useCallback(
    (id: string) => {
      if (!enabled) return
      updateMeta(hostRef.current.storage(), (m) => void (m.projects[id] = { version: m.projects[id]?.version ?? 0, dirty: true }))
      window.clearTimeout(pushTimer.current)
      pushTimer.current = window.setTimeout(() => void run(), PUSH_DELAY_MS)
    },
    [enabled, run],
  )

  /** A project was deleted here: tell the server. */
  const markDeleted = useCallback(
    (id: string) => {
      if (!enabled) return
      updateMeta(hostRef.current.storage(), (m) => {
        delete m.projects[id]
        if (!m.deleted.includes(id)) m.deleted.push(id)
      })
      void run()
    },
    [enabled, run],
  )

  /** The example a new browser opens with: not uploaded unless someone edits it. */
  const markUntouched = useCallback(
    (id: string) => {
      if (!enabled) return
      updateMeta(hostRef.current.storage(), (m) => void (m.projects[id] ??= { version: 0, dirty: false }))
    },
    [enabled],
  )

  /**
   * Settles the first open conflict. `theirs`: take the other computer's version (or its delete).
   * `copy`: keep this computer's version as a new project, and take theirs under the old one.
   */
  const resolveConflict = (choice: 'theirs' | 'copy') => {
    const conflict = conflicts[0]
    if (!conflict) return
    setConflicts((list) => list.slice(1))
    conflictIds.current.delete(conflict.id)
    const storage = hostRef.current.storage()
    const wasActive = libraryRef.current.activeId === conflict.id
    if (choice === 'copy') {
      const id = newId()
      const copy = { ...conflict.mine, name: uniqueName(`${conflict.mine.name} (copy)`, libraryRef.current.entries) }
      saveLibraryProject(storage, id, copy)
      updateMeta(storage, (m) => void (m.projects[id] = { version: 0, dirty: true }))
      changeLibrary((lib) => touchEntry(lib, id, copy.name))
      if (wasActive) {
        // Move to the copy first, so taking theirs below doesn't swap the work out from under you.
        hostRef.current.openProject(id, copy)
        changeLibrary((lib) => ({ ...lib, activeId: id }))
      }
    }
    adopt(conflict.id, conflict.theirs)
    void run()
  }

  return { enabled, status, errorMessage, conflict: conflicts[0] ?? null, markEdited, markDeleted, markUntouched, resolveConflict, syncNow: run }
}
