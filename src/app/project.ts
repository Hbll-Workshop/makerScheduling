import { ConfigError, DEFAULT_CONFIG, fmtHourRange, validateProblem } from '../core/config'
import { dayVerdict, explainImpossibleDay } from '../core/diagnose'
import type { Scenario } from '../core/io'
import { normaliseRuleSettings, type RuleSetting } from '../core/rules/catalog'
import {
  Availability,
  DAY_NAMES,
  DAYS_PER_WEEK,
  HOURS_PER_DAY,
  WEEK_HOURS,
  countBits,
  slotIndex,
  type Employee,
  type OperatingWindow,
  type Schedule,
  type ScheduleConfig,
  type ShiftBlock,
} from '../core/types'

/**
 * The editor's working document: one repeating week, and the schedule chosen for it.
 *
 * Deliberately plain data — number arrays instead of typed arrays, settings instead of rule
 * objects — so it round-trips through `JSON.stringify` for `localStorage` and through
 * `postMessage` to the solver worker without any custom encoding. {@link projectToProblem}
 * converts it to the solver's types at the boundary.
 */
export interface Project {
  version: 1
  name: string
  operatingHours: (OperatingWindow | null)[]
  /** 168 entries, `slotIndex(day, hour)`. */
  minCoverage: number[]
  /**
   * The weekly team meeting: week-hours (`slotIndex(day, hour)`), sorted, empty for none. It recurs
   * every week, and the desk is closed while it runs: nobody is put at the desk then, whatever
   * `minCoverage` says (that is kept, so removing the meeting brings it back; see {@link deskNeed}).
   * Everyone on the schedule attends unless {@link ProjectEmployee.skipsMeeting}; for them the
   * meeting counts toward their weekly hours.
   */
  meetingSlots: number[]
  shiftRules: ShiftRules
  employees: ProjectEmployee[]
  rules: RuleSetting[]
  threshold: number
  search: SearchSettings
  /** The schedule chosen for the week, or `null` before one is chosen. */
  saved: SavedSchedule | null
}

/**
 * The schedule someone chose. Shifts carry names copied in, so it still reads correctly after the
 * team changes.
 */
export interface SavedSchedule {
  /** ISO timestamp. */
  savedAt: string
  /** The solver's score for the desk shifts as generated. */
  score: number
  /** True once desk shifts were changed by hand on the Off-desk step, so `score` no longer applies. */
  edited?: boolean
  /**
   * The desk shifts as generated, kept from the first hand edit on so {@link restoreDeskShifts} can
   * put them back. Absent until desk shifts are edited.
   */
  generated?: SavedShift[]
  /** Everyone on the schedule when it was saved, in roster order — including anyone with no shifts. */
  team: SavedMember[]
  shifts: SavedShift[]
  /**
   * Off-desk shifts: paid hours away from the desk, added by hand on the Off-desk step. They don't
   * count toward coverage, and never overlap the same person's desk shifts or each other.
   */
  offDesk: SavedShift[]
}

export interface SavedMember {
  employeeId: string
  employeeName: string
  targetWeeklyHours: number
}

export interface SavedShift {
  employeeId: string
  employeeName: string
  /** 0 = Monday … 6 = Sunday. */
  day: number
  startHour: number
  endHour: number
}

/**
 * How panels change the project: always via a recipe over the latest state. A paint drag fires
 * many events between renders, and a plain `setProject(next)` built from a stale render would
 * silently drop earlier cells of the stroke.
 */
export type ProjectUpdate = (recipe: (project: Project) => Project) => void

export interface ProjectEmployee {
  id: string
  name: string
  maxWeeklyHours: number
  targetWeeklyHours: number
  /** 168 entries of {@link Availability}. */
  availability: number[]
  /** On the schedule. Off keeps someone on the roster without scheduling them. */
  working: boolean
  /** Can't attend the team meeting, so it doesn't count toward their hours. */
  skipsMeeting: boolean
}

export type ShiftRules = Pick<
  ScheduleConfig,
  | 'minShiftLength'
  | 'maxShiftLength'
  | 'maxDailyHours'
  | 'allowSplitShifts'
  | 'minGapBetweenBlocks'
  | 'maxBlocksPerDay'
  | 'maxConsecutiveDays'
>

export interface SearchSettings {
  maxResults: number
  /** Wall-clock budget. The main stop condition in the UI, since node counts mean little to people. */
  timeLimitSeconds: number
  /** `null` means no node limit — JSON cannot store `Infinity`. */
  maxNodes: number | null
  tightenToBest: boolean
  /**
   * Off: keep the best `maxResults` schedules found, whatever they score — no threshold to pick.
   * On: keep schedules scoring at least `threshold` (the original, exhaustive mode).
   */
  useThreshold: boolean
  /**
   * Stop early once this many seconds pass without a better schedule being found; `null` to always
   * use the whole search time.
   */
  stallSeconds: number | null
}

export const DEFAULT_SEARCH: SearchSettings = {
  maxResults: 10,
  timeLimitSeconds: 15,
  maxNodes: null,
  tightenToBest: false,
  useThreshold: false,
  stallSeconds: 25,
}

export function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function shiftRulesOf(config: ScheduleConfig): ShiftRules {
  return {
    minShiftLength: config.minShiftLength,
    maxShiftLength: config.maxShiftLength,
    maxDailyHours: config.maxDailyHours,
    allowSplitShifts: config.allowSplitShifts,
    minGapBetweenBlocks: config.minGapBetweenBlocks,
    maxBlocksPerDay: config.maxBlocksPerDay,
    maxConsecutiveDays: config.maxConsecutiveDays,
  }
}

export function projectFromScenario(scenario: Scenario, search = DEFAULT_SEARCH): Project {
  return {
    version: 1,
    name: scenario.name,
    operatingHours: scenario.config.operatingHours.map((w) => (w ? { ...w } : null)),
    minCoverage: Array.from(scenario.config.minCoverage),
    meetingSlots: [],
    shiftRules: shiftRulesOf(scenario.config),
    employees: scenario.employees.map((e) => ({
      id: e.id,
      name: e.name,
      maxWeeklyHours: e.maxWeeklyHours,
      targetWeeklyHours: e.targetWeeklyHours,
      availability: Array.from(e.availability),
      working: true,
      skipsMeeting: false,
    })),
    rules: scenario.rules.map((r) => ({ ...r })),
    threshold: scenario.threshold,
    search: { ...search },
    saved: null,
  }
}

/**
 * What the solver sees: the people working. Results are indexed in {@link workingEmployees}' order.
 *
 * The desk is closed during the team meeting: those hours need, and allow, nobody. The solver only
 * places desk hours, so for anyone attending, the meeting's hours come off their weekly target and
 * maximum.
 */
export function projectToProblem(project: Project): { employees: Employee[]; config: ScheduleConfig } {
  const { employees, config } = projectRoster(project)
  const working = new Map(workingEmployees(project).map((e) => [e.id, e]))
  const minCoverage = config.minCoverage.slice()
  for (const slot of project.meetingSlots) minCoverage[slot] = 0
  return {
    employees: employees
      .filter((e) => working.has(e.id))
      .map((e) => {
        const hours = meetingSlotsFor(project, working.get(e.id)!).length
        if (hours === 0) return e
        return {
          ...e,
          maxWeeklyHours: Math.max(0, e.maxWeeklyHours - hours),
          targetWeeklyHours: Math.max(0, e.targetWeeklyHours - hours),
        }
      }),
    config: { ...config, minCoverage },
  }
}

// ---------------------------------------------------------------------------
// The team meeting.
// ---------------------------------------------------------------------------

/** The meeting hours someone attends: none if they skip it. */
export function meetingSlotsFor(project: Pick<Project, 'meetingSlots'>, employee: Pick<ProjectEmployee, 'skipsMeeting'> | undefined): number[] {
  return employee && !employee.skipsMeeting ? project.meetingSlots : []
}

/** Hours of team meeting each week counted toward `employeeId`'s hours: 0 if they skip it or are gone. */
export function meetingHoursFor(project: Pick<Project, 'meetingSlots' | 'employees'>, employeeId: string): number {
  return meetingSlotsFor(project, project.employees.find((e) => e.id === employeeId)).length
}

/** People the desk needs at week-hour `slot`: what Coverage asks for, or none during the team meeting. */
export function deskNeed(project: Pick<Project, 'minCoverage' | 'meetingSlots'>, slot: number): number {
  return project.meetingSlots.includes(slot) ? 0 : (project.minCoverage[slot] ?? 0)
}

/** Whether `employeeId` is at the team meeting during week-hour `slot`. */
export function inMeeting(project: Pick<Project, 'meetingSlots' | 'employees'>, employeeId: string, slot: number): boolean {
  return meetingSlotsFor(project, project.employees.find((e) => e.id === employeeId)).includes(slot)
}

/** Marks (`on`) or unmarks week-hours as team meeting. */
export function paintMeeting(project: Project, slots: Iterable<number>, on: boolean): Project {
  const next = new Set(project.meetingSlots)
  for (const slot of slots) {
    if (!(Number.isInteger(slot) && slot >= 0 && slot < WEEK_HOURS)) continue
    if (on) next.add(slot)
    else next.delete(slot)
  }
  if (next.size === project.meetingSlots.length && project.meetingSlots.every((s) => next.has(s))) return project
  return { ...project, meetingSlots: [...next].sort((a, b) => a - b) }
}

/**
 * The meeting for drawing once for everyone: its blocks, and who of `people` skips it. `undefined`
 * when there's no meeting.
 */
export function sharedMeeting(
  project: Pick<Project, 'meetingSlots' | 'employees'>,
  people: readonly { id: string; name: string }[],
): { blocks: ShiftBlock[]; absent: string[] } | undefined {
  if (project.meetingSlots.length === 0) return undefined
  const blocks = meetingShifts(project, { employeeId: '', employeeName: '', targetWeeklyHours: 0 }).map(blockOf)
  const absent = people.filter((p) => meetingHoursFor(project, p.id) === 0).map((p) => p.name)
  return { blocks, absent }
}

/** The meeting as `'Tue 2pm–3pm'` runs, one per unbroken stretch each day; empty for none. */
export function meetingText(meetingSlots: readonly number[]): string {
  return meetingShifts({ meetingSlots: [...meetingSlots] }, { employeeId: '', employeeName: '', targetWeeklyHours: 0 })
    .map((s) => `${DAY_NAMES[s.day]} ${fmtHourRange(s.startHour, s.endHour)}`)
    .join(', ')
}

/** The team meeting as one shift per unbroken run of hours each day, for someone who attends. */
export function meetingShifts(project: Pick<Project, 'meetingSlots'>, member: SavedMember): SavedShift[] {
  const masks = new Array<number>(DAYS_PER_WEEK).fill(0)
  for (const slot of project.meetingSlots) masks[Math.floor(slot / HOURS_PER_DAY)] |= 1 << slot % HOURS_PER_DAY
  return shiftsFromMasks(masks, member)
}

/** The employees on the schedule, in roster order. */
export function workingEmployees(project: Project): ProjectEmployee[] {
  return project.employees.filter((e) => e.working)
}

export function setWorking(project: Project, employeeId: string, working: boolean): Project {
  return updateEmployee(project, employeeId, { working })
}

/** Everyone on the roster, working or not. */
function projectRoster(project: Project): { employees: Employee[]; config: ScheduleConfig } {
  return {
    employees: project.employees.map((e) => ({
      id: e.id,
      name: e.name,
      maxWeeklyHours: e.maxWeeklyHours,
      targetWeeklyHours: e.targetWeeklyHours,
      availability: Uint8Array.from(e.availability),
    })),
    config: {
      ...DEFAULT_CONFIG,
      ...project.shiftRules,
      operatingHours: project.operatingHours.map((w) => (w ? { ...w } : null)),
      minCoverage: Uint8Array.from(project.minCoverage),
    },
  }
}

export function projectToScenario(project: Project): Scenario {
  return {
    name: project.name,
    threshold: project.threshold,
    rules: project.rules,
    ...projectRoster(project),
  }
}

/**
 * The parts of a project that change which schedules are valid or how they score. Results built
 * from a project with a different key are out of date.
 */
export function solveKey(p: Project): string {
  return JSON.stringify([
    p.operatingHours, p.minCoverage, p.meetingSlots, p.shiftRules, p.employees, p.rules, p.threshold, p.search.useThreshold,
  ])
}

/**
 * Every reason the solver would refuse this project, or an empty list. Includes days the team
 * meeting makes impossible to staff (see {@link meetingProblems}), since no search could succeed.
 */
export function projectProblems(project: Project): string[] {
  const { employees, config } = projectToProblem(project)
  try {
    validateProblem(employees, config)
  } catch (error) {
    if (error instanceof ConfigError) return error.problems
    throw error
  }
  return meetingProblems(project)
}

/** Recent {@link meetingProblems} answers, by what they depend on: they're asked for on every edit. */
const meetingProblemCache = new Map<string, string[]>()

/**
 * Days the team meeting makes impossible to staff: the day can be staffed without the meeting, but
 * not with the desk closed for it (typically because the hours left either side don't fit the shift
 * lengths). Only days proven impossible are listed; each solve has a small time budget, and a day
 * it can't settle in time is left out rather than guessed at. Empty when there's no meeting, or the
 * project has other problems (those are reported first).
 */
export function meetingProblems(project: Project, maxMillisPerDay = 150): string[] {
  if (project.meetingSlots.length === 0) return []
  const withMeeting = projectToProblem(project)
  const without = projectToProblem({ ...project, meetingSlots: [] })
  if (withMeeting.employees.length === 0) return []
  const key = JSON.stringify([withMeeting.employees.map((e) => [Array.from(e.availability), e.maxWeeklyHours]), project.minCoverage, project.meetingSlots, project.shiftRules, project.operatingHours])
  const cached = meetingProblemCache.get(key)
  if (cached) return cached

  const problems: string[] = []
  try {
    validateProblem(withMeeting.employees, withMeeting.config)
    validateProblem(without.employees, without.config)
  } catch {
    return []
  }
  for (let day = 0; day < DAYS_PER_WEEK; day++) {
    const meetingHours = project.meetingSlots.filter((slot) => Math.floor(slot / HOURS_PER_DAY) === day)
    if (meetingHours.length === 0) continue
    // Closing hours outside opening hours changes nothing: nobody works them anyway.
    if (!meetingHours.some((slot) => isOpen(project, day, slot % HOURS_PER_DAY))) continue
    if (!withMeeting.config.minCoverage.some((n, slot) => n > 0 && Math.floor(slot / HOURS_PER_DAY) === day)) continue
    if (dayVerdict(withMeeting.employees, withMeeting.config, day, maxMillisPerDay) !== 'impossible') continue
    if (dayVerdict(without.employees, without.config, day, maxMillisPerDay) !== 'possible') continue
    const meeting = meetingText(meetingHours)
    const detail = explainImpossibleDay(withMeeting.employees, withMeeting.config, day, maxMillisPerDay)
    problems.push(
      `The team meeting (${meeting}) closes the desk in a way ${DAY_NAMES[day]} can't be staffed around. ${detail} ` +
        `Without the meeting it works: move the meeting to the start or end of the day, or change the shift rules in Settings.`,
    )
  }
  if (meetingProblemCache.size > 50) meetingProblemCache.clear()
  meetingProblemCache.set(key, problems)
  return problems
}

export function isOpen(project: Project, day: number, hour: number): boolean {
  const win = project.operatingHours[day]
  return win !== null && hour >= win.startHour && hour < win.endHour
}

/** Weekdays (0 = Monday) where Coverage asks for someone at some hour. */
export function coveredDays(project: Pick<Project, 'minCoverage'>): number[] {
  return Array.from({ length: DAYS_PER_WEEK }, (_, day) => day).filter((day) =>
    project.minCoverage.slice(day * HOURS_PER_DAY, (day + 1) * HOURS_PER_DAY).some((n) => n > 0),
  )
}

/**
 * Hours worth showing in a week grid: from the earliest opening to the latest closing across
 * the week. Rendering all 24 rows would bury a 9-to-5 shop in empty night hours.
 */
export function visibleHours(project: Project): { from: number; to: number } {
  let from = HOURS_PER_DAY
  let to = 0
  for (const win of project.operatingHours) {
    if (!win) continue
    from = Math.min(from, win.startHour)
    to = Math.max(to, win.endHour)
  }
  return from < to ? { from, to } : { from: 8, to: 18 }
}

// ---------------------------------------------------------------------------
// Edits. Each returns a new project; nothing mutates in place, so React state stays honest.
// ---------------------------------------------------------------------------

/**
 * Changes a day's window and clears coverage that would fall outside it. Leaving that coverage
 * in place would make the project unsolvable (the validator rejects coverage demanded while
 * closed) for a reason the admin can no longer see in the grid.
 */
export function setOperatingWindow(project: Project, day: number, win: OperatingWindow | null): Project {
  const operatingHours = project.operatingHours.slice()
  operatingHours[day] = win
  const minCoverage = project.minCoverage.slice()
  for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
    const open = win !== null && hour >= win.startHour && hour < win.endHour
    if (!open) minCoverage[slotIndex(day, hour)] = 0
  }
  return { ...project, operatingHours, minCoverage }
}

/**
 * Opening hours implied by a coverage grid: each day runs from its first hour needing anyone to
 * its last. A day needing nobody is closed. (An hour needing 0 in the middle of a day stays open,
 * just with no minimum: a day has one opening window.)
 */
export function windowsFromCoverage(minCoverage: readonly number[]): (OperatingWindow | null)[] {
  return Array.from({ length: DAYS_PER_WEEK }, (_, day) => {
    let startHour = -1
    let endHour = -1
    for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
      if (minCoverage[slotIndex(day, hour)] > 0) {
        if (startHour < 0) startHour = hour
        endHour = hour + 1
      }
    }
    return startHour < 0 ? null : { startHour, endHour }
  })
}

/** Paints staff needed onto `slots`; opening hours follow the coverage. */
export function paintCoverage(project: Project, slots: Iterable<number>, value: number): Project {
  const minCoverage = paintGrid(project.minCoverage, slots, value)
  return { ...project, minCoverage, operatingHours: windowsFromCoverage(minCoverage) }
}

/** Copies one day's coverage onto other days. */
export function copyDayCoverage(project: Project, from: number, to: readonly number[]): Project {
  const minCoverage = project.minCoverage.slice()
  for (const day of to) {
    for (let hour = 0; hour < HOURS_PER_DAY; hour++) minCoverage[slotIndex(day, hour)] = project.minCoverage[slotIndex(from, hour)]
  }
  return { ...project, minCoverage, operatingHours: windowsFromCoverage(minCoverage) }
}

/** Sets every listed cell of a 168-entry grid to `value`, returning a new grid. */
export function paintGrid(grid: readonly number[], slots: Iterable<number>, value: number): number[] {
  const next = grid.slice()
  for (const slot of slots) next[slot] = value
  return next
}

/** Every slot inside operating hours — the target of "fill all open hours" actions. */
export function openSlots(project: Project): number[] {
  const slots: number[] = []
  for (let day = 0; day < DAYS_PER_WEEK; day++) {
    for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
      if (isOpen(project, day, hour)) slots.push(slotIndex(day, hour))
    }
  }
  return slots
}

/** Open hours someone hasn't marked yet (still unavailable), set to `value`. Hours already marked keep their level. */
export function fillEmptyOpenHours(project: Project, availability: readonly number[], value: number): number[] {
  return paintGrid(availability, openSlots(project).filter((slot) => availability[slot] === Availability.Unavailable), value)
}

export function newEmployee(project: Project): ProjectEmployee {
  const availability = new Array<number>(WEEK_HOURS).fill(Availability.Unavailable)
  for (const slot of openSlots(project)) availability[slot] = Availability.Preferred
  return {
    id: newId(),
    name: `Employee ${project.employees.length + 1}`,
    maxWeeklyHours: 40,
    targetWeeklyHours: 20,
    availability,
    working: true,
    skipsMeeting: false,
  }
}

export function updateEmployee(project: Project, id: string, patch: Partial<ProjectEmployee>): Project {
  return {
    ...project,
    employees: project.employees.map((e) => (e.id === id ? { ...e, ...patch } : e)),
  }
}

// ---------------------------------------------------------------------------
// The saved schedule.
// ---------------------------------------------------------------------------

/**
 * Records `schedule` as the project's schedule, replacing any earlier choice. `solved` must be the
 * project the schedule was built from: blocks are indexed by its employee order, which later edits
 * may have changed.
 *
 * Off-desk shifts already entered are kept for anyone still on the team, unless the new desk
 * shifts overlap them, so choosing a different schedule doesn't throw away work done by hand.
 */
export function saveSchedule(project: Project, solved: Project, schedule: Schedule, now = new Date()): Project {
  const working = workingEmployees(solved)
  const shifts = toSavedShifts(working, schedule.blocks)
  const team = working.map((e) => ({ employeeId: e.id, employeeName: e.name, targetWeeklyHours: e.targetWeeklyHours }))
  const next: SavedSchedule = { savedAt: now.toISOString(), score: schedule.score, team, shifts, offDesk: [] }
  const onTeam = new Set(team.map((m) => m.employeeId))
  for (const s of project.saved?.offDesk ?? []) {
    if (onTeam.has(s.employeeId) && offDeskConflict(next, s) === null) next.offDesk.push({ ...s })
  }
  return { ...project, saved: next }
}

/** Blocks per person (in `people` order) as saved shifts, sorted by day then time. */
function toSavedShifts(people: readonly { id: string; name: string }[], blocks: readonly (readonly ShiftBlock[])[]): SavedShift[] {
  const shifts: SavedShift[] = []
  people.forEach((person, i) => {
    for (const block of blocks[i] ?? []) {
      shifts.push({ employeeId: person.id, employeeName: person.name, day: block.day, startHour: block.startHour, endHour: block.endHour })
    }
  })
  return sortShifts(shifts)
}

const sortShifts = (shifts: SavedShift[]) =>
  shifts.sort((a, b) => a.day - b.day || a.startHour - b.startHour || a.employeeName.localeCompare(b.employeeName))

export function removeSavedSchedule(project: Project): Project {
  return { ...project, saved: null }
}

export interface SavedRow extends SavedMember {
  shifts: SavedShift[]
  offDesk: SavedShift[]
  /** The team meeting, if they attend it. */
  meeting: SavedShift[]
  deskHours: number
  offDeskHours: number
  meetingHours: number
  /** Desk, off-desk and team meeting. */
  hours: number
}

export const shiftHours = (shifts: readonly SavedShift[]) => shifts.reduce((sum, s) => sum + s.endHour - s.startHour, 0)

/**
 * One row per team member of a saved schedule, in roster order, with their shifts and hours. The
 * team meeting comes from `project` as it is now, since it recurs every week; without one, nobody
 * has meeting hours.
 */
export function savedRows(saved: SavedSchedule, project?: Pick<Project, 'meetingSlots' | 'employees'>): SavedRow[] {
  return saved.team.map((member) => {
    const shifts = saved.shifts.filter((s) => s.employeeId === member.employeeId)
    const offDesk = saved.offDesk.filter((s) => s.employeeId === member.employeeId)
    const attends = project !== undefined && meetingHoursFor(project, member.employeeId) > 0
    const meeting = attends ? meetingShifts(project, member) : []
    const deskHours = shiftHours(shifts)
    const offDeskHours = shiftHours(offDesk)
    const meetingHours = shiftHours(meeting)
    return { ...member, shifts, offDesk, meeting, deskHours, offDeskHours, meetingHours, hours: deskHours + offDeskHours + meetingHours }
  })
}

export const blockOf = (s: SavedShift): ShiftBlock => ({ day: s.day, startHour: s.startHour, endHour: s.endHour })

/** A team member still below their weekly target, desk and off-desk hours together. */
export interface WantingRow extends SavedRow {
  /** Hours short of their target. */
  wants: number
}

/** Everyone on a saved schedule still below their weekly target, in roster order. */
export function stillWantingHours(saved: SavedSchedule, project?: Pick<Project, 'meetingSlots' | 'employees'>): WantingRow[] {
  return savedRows(saved, project)
    .filter((row) => row.hours < row.targetWeeklyHours)
    .map((row) => ({ ...row, wants: row.targetWeeklyHours - row.hours }))
}

// ---------------------------------------------------------------------------
// Off-desk hours on the saved schedule.
// ---------------------------------------------------------------------------

function withSaved(project: Project, change: (s: SavedSchedule) => SavedSchedule): Project {
  return project.saved ? { ...project, saved: change(project.saved) } : project
}

export function clearOffDesk(project: Project): Project {
  return withSaved(project, (s) => ({ ...s, offDesk: [] }))
}

/** Why an off-desk shift can't be added to the saved schedule, or `null` if it can. */
export function offDeskConflict(saved: SavedSchedule, shift: Omit<SavedShift, 'employeeName'>): string | null {
  if (!(Number.isInteger(shift.day) && shift.day >= 0 && shift.day < DAYS_PER_WEEK)) return 'Choose a day.'
  if (!(shift.startHour >= 0 && shift.startHour < shift.endHour && shift.endHour <= HOURS_PER_DAY)) return 'The end must be after the start.'
  const overlaps = (s: SavedShift) =>
    s.employeeId === shift.employeeId && s.day === shift.day && s.startHour < shift.endHour && shift.startHour < s.endHour
  if (saved.shifts.some(overlaps)) return 'That overlaps one of their desk shifts.'
  if (saved.offDesk.some(overlaps)) return 'That overlaps another of their off-desk shifts.'
  return null
}

/** Adds an off-desk shift; ignored if {@link offDeskConflict} finds a problem. */
export function addOffDeskShift(project: Project, shift: SavedShift): Project {
  if (!project.saved || offDeskConflict(project.saved, shift) !== null) return project
  return withSaved(project, (s) => ({ ...s, offDesk: sortShifts([...s.offDesk, { ...shift }]) }))
}

/**
 * Paints off-desk hours for one person, the way availability is painted: `on` adds the listed
 * week-hours (`slotIndex(day, hour)`), off removes them. Hours at the desk are left alone, and
 * hours are only added where Coverage says someone is needed (see {@link canPaintOffDesk});
 * removing works anywhere, so hours from before that rule can still be erased. Their off-desk hours
 * are then stored as one shift per unbroken run of hours each day.
 */
export function paintOffDesk(project: Project, employeeId: string, slots: Iterable<number>, on: boolean): Project {
  const saved = project.saved
  const member = saved?.team.find((m) => m.employeeId === employeeId)
  if (!saved || !member) return project
  const hours = dayMasks(saved.offDesk, employeeId)
  const desk = dayMasks(saved.shifts, employeeId)
  const before = hours.join()
  for (const slot of slots) {
    const day = Math.floor(slot / HOURS_PER_DAY)
    const bit = 1 << (slot % HOURS_PER_DAY)
    if (day < 0 || day >= DAYS_PER_WEEK || desk[day] & bit) continue
    if (on && (!canPaintOffDesk(project, slot) || inMeeting(project, employeeId, slot))) continue
    hours[day] = on ? hours[day] | bit : hours[day] & ~bit
  }
  if (hours.join() === before) return project
  const mine = shiftsFromMasks(hours, member)
  return withSaved(project, (s) => ({ ...s, offDesk: sortShifts([...s.offDesk.filter((x) => x.employeeId !== employeeId), ...mine]) }))
}

/** One 24-bit mask of worked hours per weekday for one person's shifts. */
function dayMasks(shifts: readonly SavedShift[], employeeId: string): number[] {
  const masks = new Array<number>(DAYS_PER_WEEK).fill(0)
  for (const s of shifts) {
    if (s.employeeId !== employeeId) continue
    for (let h = s.startHour; h < s.endHour; h++) masks[s.day] |= 1 << h
  }
  return masks
}

/** One shift per unbroken run of hours in each day's mask. */
function shiftsFromMasks(masks: readonly number[], member: SavedMember): SavedShift[] {
  const out: SavedShift[] = []
  for (let day = 0; day < DAYS_PER_WEEK; day++) {
    for (let h = 0; h < HOURS_PER_DAY; h++) {
      if (!(masks[day] & (1 << h))) continue
      let end = h
      while (end < HOURS_PER_DAY && masks[day] & (1 << end)) end++
      out.push({ employeeId: member.employeeId, employeeName: member.employeeName, day, startHour: h, endHour: end })
      h = end
    }
  }
  return out
}

/** Replaces one person's desk shifts with `masks`, marking the schedule as edited by hand. */
function withDeskMasks(project: Project, member: SavedMember, masks: readonly number[]): Project {
  const mine = shiftsFromMasks(masks, member)
  return withSaved(project, (s) => ({
    ...s,
    edited: true,
    generated: s.generated ?? (s.edited ? undefined : s.shifts.map((x) => ({ ...x }))),
    shifts: sortShifts([...s.shifts.filter((x) => x.employeeId !== member.employeeId), ...mine]),
  }))
}

/** Whether {@link restoreDeskShifts} has generated desk shifts to put back. */
export function canRestoreDeskShifts(saved: SavedSchedule): boolean {
  return saved.edited === true && saved.generated !== undefined
}

/**
 * Undoes every hand edit to the desk shifts, putting back the shifts as generated. Off-desk hours
 * that would now overlap a desk shift (painted into hours that had been erased) are removed.
 */
export function restoreDeskShifts(project: Project): Project {
  const saved = project.saved
  if (!saved || !canRestoreDeskShifts(saved)) return project
  const { edited: _edited, generated, ...rest } = saved
  const shifts = generated!.map((x) => ({ ...x }))
  const restored: SavedSchedule = { ...rest, shifts, offDesk: [] }
  const offDesk = saved.offDesk.filter((s) => offDeskConflict(restored, s) === null)
  return { ...project, saved: { ...restored, offDesk } }
}

/** Off-desk hours {@link restoreDeskShifts} would remove, because they overlap a desk shift it restores. */
export function offDeskLostOnRestore(saved: SavedSchedule): number {
  if (!canRestoreDeskShifts(saved)) return 0
  const restored: SavedSchedule = { ...saved, shifts: saved.generated!, offDesk: [] }
  return shiftHours(saved.offDesk.filter((s) => offDeskConflict(restored, s) !== null))
}

/**
 * Takes desk hours away from one person (`slotIndex(day, hour)`). If that leaves an hour short of
 * its headcount while someone else is working off desk then, their off-desk hour moves to the desk
 * to cover it (see {@link coverFromOffDesk}). Any hour still short shows up in {@link coverageGaps},
 * to be filled with {@link assignDesk}.
 */
export function eraseDeskHours(project: Project, employeeId: string, slots: Iterable<number>): Project {
  const saved = project.saved
  const member = saved?.team.find((m) => m.employeeId === employeeId)
  if (!saved || !member) return project
  const desk = dayMasks(saved.shifts, employeeId)
  const before = desk.join()
  const erased: number[] = []
  for (const slot of slots) {
    const day = Math.floor(slot / HOURS_PER_DAY)
    const bit = 1 << (slot % HOURS_PER_DAY)
    if (day < 0 || day >= DAYS_PER_WEEK || !(desk[day] & bit)) continue
    desk[day] &= ~bit
    erased.push(slot)
  }
  return desk.join() === before ? project : coverFromOffDesk(withDeskMasks(project, member, desk), erased, employeeId)
}

/**
 * For each listed hour the desk is now short of, moves someone's off-desk hour at that time onto
 * the desk: they're already working then, so their total doesn't change. When several people are
 * off desk then, whoever marked the hour preferred goes first, then roster order. `exclude` (whoever
 * was just taken off the desk) is never moved back on.
 */
export function coverFromOffDesk(project: Project, slots: Iterable<number>, exclude: string): Project {
  const saved = project.saved
  if (!saved) return project
  const staffed = deskHeadcount(saved)
  const moves = new Map<string, number[]>()
  for (const slot of slots) {
    const day = Math.floor(slot / HOURS_PER_DAY)
    const hour = slot % HOURS_PER_DAY
    const pickable = saved.team.filter(
      (m) =>
        m.employeeId !== exclude &&
        !(moves.get(m.employeeId) ?? []).includes(slot) &&
        saved.offDesk.some((s) => s.employeeId === m.employeeId && s.day === day && hour >= s.startHour && hour < s.endHour),
    )
    const prefers = (id: string) => project.employees.find((e) => e.id === id)?.availability[slot] === Availability.Preferred
    pickable.sort((a, b) => Number(prefers(b.employeeId)) - Number(prefers(a.employeeId)))
    for (const m of pickable) {
      if (staffed[slot] >= deskNeed(project, slot)) break
      moves.set(m.employeeId, [...(moves.get(m.employeeId) ?? []), slot])
      staffed[slot]++
    }
  }
  let next = project
  for (const [id, moved] of moves) {
    const member = saved.team.find((m) => m.employeeId === id)!
    const desk = dayMasks(saved.shifts, id)
    const off = dayMasks(saved.offDesk, id)
    for (const slot of moved) {
      const day = Math.floor(slot / HOURS_PER_DAY)
      const bit = 1 << (slot % HOURS_PER_DAY)
      desk[day] |= bit
      off[day] &= ~bit
    }
    next = withDeskMasks(next, member, desk)
    const offDesk = shiftsFromMasks(off, member)
    next = withSaved(next, (s) => ({ ...s, offDesk: sortShifts([...s.offDesk.filter((x) => x.employeeId !== id), ...offDesk]) }))
  }
  return next
}

/**
 * Why `deskId` (at the desk at `slot`) and `offId` (off desk then) can't trade places for that
 * hour, or `null` if they can. Either can be the one dragged.
 */
export function swapBlock(project: Project, deskId: string, offId: string, slot: number): string | null {
  const saved = project.saved
  if (!saved || deskId === offId) return 'nothing to swap'
  const day = Math.floor(slot / HOURS_PER_DAY)
  const bit = 1 << (slot % HOURS_PER_DAY)
  if (!(dayMasks(saved.shifts, deskId)[day] & bit)) return 'not at the desk then'
  if (!(dayMasks(saved.offDesk, offId)[day] & bit)) return 'not off desk then'
  if (project.meetingSlots.includes(slot)) return 'the desk is closed for the team meeting'
  const employee = project.employees.find((e) => e.id === offId)
  if (!employee) return 'no longer on the team'
  if (employee.availability[slot] === Availability.Unavailable) return 'unavailable'
  return null
}

/**
 * Swaps one hour between two people: `deskId` leaves the desk to work off desk, and `offId` takes
 * their place at the desk. Both keep their totals and the desk keeps its headcount. Refused (the
 * project comes back unchanged) when {@link swapBlock} says why.
 */
export function swapDeskAndOffDesk(project: Project, deskId: string, offId: string, slot: number): Project {
  const saved = project.saved
  if (!saved || swapBlock(project, deskId, offId, slot) !== null) return project
  const day = Math.floor(slot / HOURS_PER_DAY)
  const bit = 1 << (slot % HOURS_PER_DAY)
  let next = project
  for (const [id, toDesk] of [[deskId, false], [offId, true]] as const) {
    const member = saved.team.find((m) => m.employeeId === id)
    if (!member) return project
    const desk = dayMasks(saved.shifts, id)
    const off = dayMasks(saved.offDesk, id)
    desk[day] = toDesk ? desk[day] | bit : desk[day] & ~bit
    off[day] = toDesk ? off[day] & ~bit : off[day] | bit
    next = withDeskMasks(next, member, desk)
    const offDesk = shiftsFromMasks(off, member)
    next = withSaved(next, (s) => ({ ...s, offDesk: sortShifts([...s.offDesk.filter((x) => x.employeeId !== id), ...offDesk]) }))
  }
  return next
}

/**
 * Hours that were someone's off-desk hours in `before` and are their desk hours in `after`, as one
 * shift per unbroken run: what {@link coverFromOffDesk} moved, for telling the person editing.
 */
export function offDeskMovedToDesk(before: SavedSchedule, after: SavedSchedule): SavedShift[] {
  const out: SavedShift[] = []
  for (const member of after.team) {
    const was = dayMasks(before.offDesk, member.employeeId)
    const now = dayMasks(after.shifts, member.employeeId)
    const wasDesk = dayMasks(before.shifts, member.employeeId)
    out.push(...shiftsFromMasks(was.map((m, day) => m & now[day] & ~wasDesk[day]), member))
  }
  return sortShifts(out)
}

/** People at the desk in each week-hour (`slotIndex(day, hour)`). */
export function deskHeadcount(saved: SavedSchedule): number[] {
  const staffed = new Array<number>(WEEK_HOURS).fill(0)
  for (const s of saved.shifts) for (let h = s.startHour; h < s.endHour; h++) staffed[slotIndex(s.day, h)]++
  return staffed
}

/**
 * Why `employeeId` can't be painted onto the desk at `slot`, or `null` if they can: the hour must
 * need someone and still be short of its headcount (nobody is ever over-staffed), and they must be
 * on the roster and available. Hours they already work at the desk can't be painted again.
 */
export function deskPaintBlock(project: Project, saved: SavedSchedule, employeeId: string, slot: number, staffed = deskHeadcount(saved)): string | null {
  const day = Math.floor(slot / HOURS_PER_DAY)
  const hour = slot % HOURS_PER_DAY
  if (saved.shifts.some((s) => s.employeeId === employeeId && s.day === day && hour >= s.startHour && hour < s.endHour)) return 'already at the desk'
  if (project.meetingSlots.includes(slot)) return 'the desk is closed for the team meeting'
  const need = deskNeed(project, slot)
  if (need === 0) return 'no coverage needed'
  const employee = project.employees.find((e) => e.id === employeeId)
  if (!employee) return 'no longer on the team'
  if (employee.availability[slot] === Availability.Unavailable) return 'unavailable'
  if (staffed[slot] >= need) return `the desk already has the ${need === 1 ? 'person' : `${need} people`} it needs`
  return null
}

/**
 * Paints desk hours for one person (`slotIndex(day, hour)`), joined onto any desk shift they touch.
 * Hours refused by {@link deskPaintBlock} are skipped. Painting over their own off-desk hours turns
 * those hours into desk hours.
 */
export function paintDesk(project: Project, employeeId: string, slots: Iterable<number>): Project {
  const saved = project.saved
  const member = saved?.team.find((m) => m.employeeId === employeeId)
  if (!saved || !member) return project
  const staffed = deskHeadcount(saved)
  const desk = dayMasks(saved.shifts, employeeId)
  const off = dayMasks(saved.offDesk, employeeId)
  let changed = false
  for (const slot of slots) {
    if (slot < 0 || slot >= WEEK_HOURS || deskPaintBlock(project, saved, employeeId, slot, staffed) !== null) continue
    const day = Math.floor(slot / HOURS_PER_DAY)
    const bit = 1 << (slot % HOURS_PER_DAY)
    desk[day] |= bit
    off[day] &= ~bit
    staffed[slot]++
    changed = true
  }
  if (!changed) return project
  const withDesk = withDeskMasks(project, member, desk)
  const offDesk = shiftsFromMasks(off, member)
  return withSaved(withDesk, (s) => ({ ...s, offDesk: sortShifts([...s.offDesk.filter((x) => x.employeeId !== employeeId), ...offDesk]) }))
}

/** Gives one person desk hours over `block`, joined onto any desk shift it touches. */
export function assignDesk(project: Project, employeeId: string, block: ShiftBlock): Project {
  const saved = project.saved
  const member = saved?.team.find((m) => m.employeeId === employeeId)
  if (!saved || !member || !isHours(block.startHour, block.endHour)) return project
  const desk = dayMasks(saved.shifts, employeeId)
  for (let h = block.startHour; h < block.endHour; h++) desk[block.day] |= 1 << h
  return withDeskMasks(project, member, desk)
}

/** A stretch of one day where the desk has fewer people than Coverage asks for. */
export interface CoverageGap extends ShiftBlock {
  /** Most people missing in any hour of the stretch. */
  short: number
}

/** Hours whose desk headcount is below what Coverage asks for, as unbroken stretches per day. */
export function coverageGaps(project: Project, saved: SavedSchedule): CoverageGap[] {
  const staffed = deskHeadcount(saved)
  const missing = (day: number, hour: number) => Math.max(0, deskNeed(project, slotIndex(day, hour)) - staffed[slotIndex(day, hour)])
  const gaps: CoverageGap[] = []
  for (let day = 0; day < DAYS_PER_WEEK; day++) {
    for (let h = 0; h < HOURS_PER_DAY; h++) {
      if (missing(day, h) === 0) continue
      let end = h
      let short = 0
      while (end < HOURS_PER_DAY && missing(day, end) > 0) short = Math.max(short, missing(day, end++))
      gaps.push({ day, startHour: h, endHour: end, short })
      h = end
    }
  }
  return gaps
}

/** Someone who could take desk hours in a coverage gap. */
export interface GapCandidate {
  employeeId: string
  employeeName: string
  /** The hours they'd take: the longest stretch of the gap they're free for, within their limits. */
  block: ShiftBlock
  /** How many of those hours they marked preferred. */
  preferredHours: number
  /** Desk and off-desk hours now. */
  hours: number
  targetWeeklyHours: number
  /** Below their weekly target now. */
  wantsHours: boolean
}

/**
 * Who could cover `gap`, best first: people still below their weekly target, then those whose hours
 * there are all preferred, then whoever covers the most of the gap, then whoever wants the most
 * hours. A candidate is on the team and the roster, available and not already working (desk or
 * off desk) for the hours they'd take, and stays within their weekly maximum and the daily-hours
 * limit. `exclude` leaves people out, e.g. whoever was just taken off those hours.
 */
export function gapCandidates(project: Project, saved: SavedSchedule, gap: ShiftBlock, exclude: ReadonlySet<string> = new Set()): GapCandidate[] {
  const out: GapCandidate[] = []
  for (const row of savedRows(saved, project)) {
    if (exclude.has(row.employeeId)) continue
    const employee = project.employees.find((e) => e.id === row.employeeId)
    if (!employee) continue
    const working = dayMasks([...row.shifts, ...row.offDesk], row.employeeId)[gap.day]
    // The meeting keeps them busy, but like the solver, the daily limit counts only desk and off-desk hours.
    const busy = working | dayMasks(row.meeting, row.employeeId)[gap.day]
    const free = (h: number) => !(busy & (1 << h)) && employee.availability[slotIndex(gap.day, h)] !== Availability.Unavailable
    const room = Math.min(employee.maxWeeklyHours - row.hours, project.shiftRules.maxDailyHours - countBits(working))
    if (room <= 0) continue

    // Longest free stretch inside the gap, preferring more preferred hours on a tie.
    let best: { start: number; end: number; preferred: number } | null = null
    for (let start = gap.startHour; start < gap.endHour; start++) {
      if (!free(start)) continue
      let end = start
      let preferred = 0
      while (end < gap.endHour && end - start < room && free(end)) {
        if (employee.availability[slotIndex(gap.day, end)] === Availability.Preferred) preferred++
        end++
      }
      if (!best || end - start > best.end - best.start || (end - start === best.end - best.start && preferred > best.preferred)) {
        best = { start, end, preferred }
      }
    }
    if (!best) continue
    out.push({
      employeeId: row.employeeId,
      employeeName: row.employeeName,
      block: { day: gap.day, startHour: best.start, endHour: best.end },
      preferredHours: best.preferred,
      hours: row.hours,
      targetWeeklyHours: row.targetWeeklyHours,
      wantsHours: row.hours < row.targetWeeklyHours,
    })
  }
  const length = (c: GapCandidate) => c.block.endHour - c.block.startHour
  const allPreferred = (c: GapCandidate) => (c.preferredHours === length(c) ? 1 : 0)
  return out.sort(
    (a, b) =>
      Number(b.wantsHours) - Number(a.wantsHours) ||
      allPreferred(b) - allPreferred(a) ||
      length(b) - length(a) ||
      b.preferredHours - a.preferredHours ||
      (b.targetWeeklyHours - b.hours) - (a.targetWeeklyHours - a.hours) ||
      a.employeeName.localeCompare(b.employeeName),
  )
}

/** Off-desk hours go only in hours the desk needs someone, so never during the team meeting. */
export function canPaintOffDesk(project: Project, slot: number): boolean {
  return deskNeed(project, slot) > 0
}

/** Removes every off-desk shift of one person. */
export function clearPersonOffDesk(project: Project, employeeId: string): Project {
  return withSaved(project, (s) => ({ ...s, offDesk: s.offDesk.filter((x) => x.employeeId !== employeeId) }))
}

/** Removes the off-desk shift starting at `startHour` on `day` for that person. */
export function removeOffDeskShift(project: Project, employeeId: string, day: number, startHour: number): Project {
  return withSaved(project, (s) => ({
    ...s,
    offDesk: s.offDesk.filter((x) => !(x.employeeId === employeeId && x.day === day && x.startHour === startHour)),
  }))
}

// ---------------------------------------------------------------------------
// Persistence.
// ---------------------------------------------------------------------------

export const STORAGE_KEY = 'scheduleMaker.project.v1'

const isHours = (startHour: unknown, endHour: unknown) =>
  Number.isInteger(startHour) && Number.isInteger(endHour) &&
  (startHour as number) >= 0 && (startHour as number) < (endHour as number) && (endHour as number) <= HOURS_PER_DAY

const isMember = (value: unknown): value is SavedMember => {
  const v = value as Partial<SavedMember> | null
  return typeof v === 'object' && v !== null && typeof v.employeeId === 'string' && typeof v.employeeName === 'string' && Number.isFinite(v.targetWeeklyHours)
}

/** Earlier versions kept a week's Monday and shift dates; days since that Monday give the weekday. */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
function daysBetween(from: string, to: string): number | null {
  const ms = (date: string) => {
    const m = ISO_DATE.exec(date)
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN
  }
  const days = (ms(to) - ms(from)) / 86_400_000
  return Number.isInteger(days) ? days : null
}

/**
 * A shift from storage, or `null` if malformed. Earlier versions stored a `date`; with the week's
 * Monday in `weekStart`, it becomes that week's weekday.
 */
function normaliseShift(raw: unknown, weekStart: string | null): SavedShift | null {
  const v = raw as Partial<SavedShift> & { date?: unknown } | null
  if (typeof v !== 'object' || v === null || typeof v.employeeId !== 'string' || typeof v.employeeName !== 'string') return null
  if (!isHours(v.startHour, v.endHour)) return null
  let day = v.day
  if (day === undefined && typeof v.date === 'string' && weekStart) day = daysBetween(weekStart, v.date) ?? undefined
  if (!(Number.isInteger(day) && day! >= 0 && day! < DAYS_PER_WEEK)) return null
  return { employeeId: v.employeeId, employeeName: v.employeeName, day: day!, startHour: v.startHour!, endHour: v.endHour! }
}

/**
 * The saved schedule from storage: `null` for none, `undefined` if malformed. Earlier versions kept
 * a list with one schedule per dated week; the most recent becomes the schedule.
 */
function normaliseSaved(raw: unknown): SavedSchedule | null | undefined {
  if (raw === undefined || raw === null) return null
  let entry = raw as Partial<SavedSchedule> & { weekStart?: unknown }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null
    entry = [...raw].sort((a, b) => String(b?.weekStart).localeCompare(String(a?.weekStart)))[0]
  }
  if (typeof entry !== 'object' || entry === null) return undefined
  if (typeof entry.savedAt !== 'string' || !Number.isFinite(entry.score)) return undefined
  if (!Array.isArray(entry.team) || !entry.team.every(isMember)) return undefined
  const weekStart = typeof entry.weekStart === 'string' ? entry.weekStart : null
  const shifts = (entry.shifts ?? []).map((s: unknown) => normaliseShift(s, weekStart))
  const offDesk = (entry.offDesk ?? []).map((s: unknown) => normaliseShift(s, weekStart))
  if (!Array.isArray(entry.shifts) || shifts.includes(null) || offDesk.includes(null)) return undefined
  // A damaged copy of the generated shifts only costs the restore button, not the schedule.
  const generated = Array.isArray(entry.generated) ? entry.generated.map((s: unknown) => normaliseShift(s, weekStart)) : null
  return {
    savedAt: entry.savedAt,
    score: entry.score!,
    ...(entry.edited === true ? { edited: true } : {}),
    ...(entry.edited === true && generated && !generated.includes(null) ? { generated: generated as SavedShift[] } : {}),
    team: entry.team.map(({ employeeId, employeeName, targetWeeklyHours }) => ({ employeeId, employeeName, targetWeeklyHours })),
    shifts: shifts as SavedShift[],
    offDesk: offDesk as SavedShift[],
  }
}

/**
 * Who was left out, from an earlier version's per-week record: the entry for its last-viewed week,
 * else the closest earlier one.
 */
function legacyExcluded(raw: unknown, weekStart: unknown): Set<string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return new Set()
  const weeks = Object.keys(raw).sort()
  const at = typeof weekStart === 'string' ? weeks.filter((w) => w <= weekStart).pop() : weeks.pop()
  const ids = at === undefined ? [] : (raw as Record<string, unknown>)[at]
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [])
}

/** Meeting hours from storage: valid, distinct week-hours, sorted. Older saves have none. */
const normaliseMeeting = (raw: unknown): number[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((s): s is number => Number.isInteger(s) && s >= 0 && s < WEEK_HOURS))].sort((a, b) => a - b) : []

const isGrid = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length === WEEK_HOURS && value.every((v) => Number.isInteger(v) && v >= 0)

/**
 * Accepts anything that came out of storage or a file and returns a well-formed project, or
 * `null`. Structural problems reject the whole document; merely-missing optional sections
 * (rules, search settings) fall back to defaults so older saves keep loading. Dated time off,
 * pins and the off-desk budget from earlier versions are dropped.
 */
export function normaliseProject(raw: unknown): Project | null {
  if (typeof raw !== 'object' || raw === null) return null
  const p = raw as Partial<Project> & { excluded?: unknown; weekStart?: unknown }
  if (p.version !== 1 || typeof p.name !== 'string') return null
  if (!Array.isArray(p.operatingHours) || p.operatingHours.length !== DAYS_PER_WEEK) return null
  if (!isGrid(p.minCoverage) || !Array.isArray(p.employees) || typeof p.shiftRules !== 'object') return null

  const out = legacyExcluded(p.excluded, p.weekStart)
  const employees: ProjectEmployee[] = []
  for (const e of p.employees) {
    if (typeof e?.id !== 'string' || typeof e.name !== 'string' || !isGrid(e.availability)) return null
    employees.push({
      id: e.id,
      name: e.name,
      maxWeeklyHours: e.maxWeeklyHours,
      targetWeeklyHours: e.targetWeeklyHours,
      availability: e.availability,
      working: typeof e.working === 'boolean' ? e.working : !out.has(e.id),
      skipsMeeting: e.skipsMeeting === true,
    })
  }
  const saved = normaliseSaved(p.saved)
  if (saved === undefined) return null
  return {
    version: 1,
    name: p.name,
    // Opening hours follow coverage now; older saves could hold hours that needed nobody.
    operatingHours: windowsFromCoverage(p.minCoverage),
    minCoverage: p.minCoverage,
    meetingSlots: normaliseMeeting(p.meetingSlots),
    shiftRules: { ...shiftRulesOf(DEFAULT_CONFIG), ...p.shiftRules },
    employees,
    rules: normaliseRuleSettings(p.rules),
    threshold: Number.isFinite(p.threshold) ? p.threshold! : 0,
    search: { ...DEFAULT_SEARCH, ...p.search },
    saved,
  }
}

/** Storage can be missing or throw (private windows, blocked site data) — treat that as empty. */
export function loadProject(storage: Pick<Storage, 'getItem'> | undefined): Project | null {
  try {
    const text = storage?.getItem(STORAGE_KEY)
    return text ? normaliseProject(JSON.parse(text)) : null
  } catch {
    return null
  }
}

export function saveProject(storage: Pick<Storage, 'setItem'> | undefined, project: Project): boolean {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(project))
    return storage !== undefined
  } catch {
    return false
  }
}
