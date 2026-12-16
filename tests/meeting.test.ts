import { describe, expect, it } from 'vitest'
import {
  coverageGaps,
  deskPaintBlock,
  meetingProblems,
  projectProblems,
  meetingText,
  normaliseProject,
  paintMeeting,
  paintOffDesk,
  projectFromScenario,
  projectToProblem,
  saveSchedule,
  savedRows,
  solveKey,
  stillWantingHours,
  updateEmployee,
  type Project,
} from '../src/app/project'
import { shiftListCsv, weekGridCsv } from '../src/app/scheduleCsv'
import { Availability, slotIndex, type Schedule } from '../src/core/types'
import { solve } from '../src/core/search/solver'
import { loadFixture } from './helpers'

const cafe = (): Project => projectFromScenario({ ...loadFixture('small-cafe.json'), name: 'Small Cafe' })

/** Wednesday 2pm–4pm. */
const WED_2 = slotIndex(2, 14)
const WED_3 = slotIndex(2, 15)
const withMeeting = (p = cafe()) => paintMeeting(p, [WED_2, WED_3], true)

/** ana Mon 9–1, ben Tue 11–3, cleo nothing. */
const schedule = (): Schedule => ({
  patternIndices: new Int32Array(0),
  blocks: [[{ day: 0, startHour: 9, endHour: 13 }], [{ day: 1, startHour: 11, endHour: 15 }], []],
  hoursPerEmployee: [4, 4, 0],
  score: 80,
  penalties: {},
})

describe('the team meeting', () => {
  it('is painted on and off, kept sorted and distinct', () => {
    let p = paintMeeting(cafe(), [WED_3, WED_2, WED_3], true)
    expect(p.meetingSlots).toEqual([WED_2, WED_3])
    expect(meetingText(p.meetingSlots)).toBe('Wed 2pm–4pm')
    p = paintMeeting(p, [WED_2], false)
    expect(p.meetingSlots).toEqual([WED_3])
    expect(paintMeeting(p, [WED_3], true)).toBe(p)
  })

  it('closes the desk for the solver, and takes its hours off attendees’ target and maximum', () => {
    let p = updateEmployee(withMeeting(), 'ben', { skipsMeeting: true })
    p = { ...p, minCoverage: p.minCoverage.map((n, slot) => (slot === WED_2 ? 2 : n)) }
    const { employees, config } = projectToProblem(p)
    expect(config.minCoverage[WED_2]).toBe(0)
    expect(config.minCoverage[WED_3]).toBe(0)
    // The headcount under the meeting is kept, for when it's removed.
    expect(p.minCoverage[WED_2]).toBe(2)
    const ana = employees.find((e) => e.id === 'ana')!
    const ben = employees.find((e) => e.id === 'ben')!
    const anaBefore = p.employees.find((e) => e.id === 'ana')!
    const benBefore = p.employees.find((e) => e.id === 'ben')!
    expect(ana.targetWeeklyHours).toBe(anaBefore.targetWeeklyHours - 2)
    expect(ana.maxWeeklyHours).toBe(anaBefore.maxWeeklyHours - 2)
    expect(ben.targetWeeklyHours).toBe(benBefore.targetWeeklyHours)
  })

  it('gets schedules with nobody at the desk during it, from the real solver', () => {
    // Monday is open 9–3 needing one person; a 9–11 meeting leaves 11–3, one 4h shift.
    const p = paintMeeting(cafe(), [slotIndex(0, 9), slotIndex(0, 10)], true)
    const { employees, config } = projectToProblem(p)
    const results = solve(employees, config, { threshold: -Infinity, maxResults: 20, maxMillis: 5_000, maxNodes: Infinity })
    expect(results.schedules.length).toBeGreaterThan(0)
    for (const schedule of results.schedules) {
      const monday = schedule.blocks.flat().filter((b) => b.day === 0)
      expect(monday.every((b) => b.startHour >= 11)).toBe(true)
      expect(monday.reduce((sum, b) => sum + b.endHour - b.startHour, 0)).toBe(4)
    }
  })

  it('is reported as a problem when the desk can’t be staffed around it', () => {
    // Monday is open 9–3 with 3–4h shifts: a 2pm meeting leaves 9–2, 5h, which no mix of shifts fills exactly.
    const p = paintMeeting(cafe(), [slotIndex(0, 14)], true)
    const problems = meetingProblems(p)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('Mon 2pm–3pm')
    expect(problems[0]).toContain("Mon 9am–2pm can't be covered")
    expect(projectProblems(p)).toEqual(problems)
  })

  it('is not reported when the day still works around it, or the day is closed', () => {
    expect(meetingProblems(paintMeeting(cafe(), [slotIndex(0, 9), slotIndex(0, 10)], true))).toEqual([])
    expect(meetingProblems(paintMeeting(cafe(), [slotIndex(4, 14)], true))).toEqual([])
    expect(meetingProblems(cafe())).toEqual([])
  })

  it('makes results out of date when it moves', () => {
    expect(solveKey(withMeeting())).not.toBe(solveKey(cafe()))
  })

  it('counts toward attendees’ hours on the saved schedule', () => {
    let p = withMeeting()
    p = updateEmployee(p, 'cleo', { skipsMeeting: true })
    p = saveSchedule(p, p, schedule())
    const rows = savedRows(p.saved!, p)
    expect(rows.map((r) => [r.employeeId, r.meetingHours, r.hours])).toEqual([['ana', 2, 6], ['ben', 2, 6], ['cleo', 0, 0]])
    // Without the project, as before: desk and off-desk only.
    expect(savedRows(p.saved!).map((r) => r.hours)).toEqual([4, 4, 0])
    // Targets: ana 8, ben 8, cleo 6.
    expect(stillWantingHours(p.saved!, p).map((r) => [r.employeeId, r.wants])).toEqual([['ana', 2], ['ben', 2], ['cleo', 6]])
  })

  it('keeps everyone, attending or not, off the desk and off desk during it', () => {
    // Everyone free and the desk needing one person during the first meeting hour.
    let p = withMeeting()
    p = {
      ...p,
      minCoverage: p.minCoverage.map((n, slot) => (slot === WED_2 ? 1 : n)),
      employees: p.employees.map((e) => ({ ...e, availability: e.availability.map((a, slot) => (slot === WED_2 ? Availability.Preferred : a)) })),
    }
    p = saveSchedule(p, p, schedule())
    const skipper = updateEmployee(p, 'ana', { skipsMeeting: true })
    for (const q of [p, skipper]) {
      expect(deskPaintBlock(q, q.saved!, 'ana', WED_2)).toBe('the desk is closed for the team meeting')
      expect(paintOffDesk(q, 'ana', [WED_2], true)).toBe(q)
      // No gap is reported during the meeting, though Coverage asks for someone.
      expect(coverageGaps(q, q.saved!).some((g) => g.day === 2 && g.startHour <= 14 && 14 < g.endHour)).toBe(false)
    }
    // Without the meeting, the same hour is a gap anyone free could cover.
    const open = paintMeeting(p, [WED_2, WED_3], false)
    expect(deskPaintBlock(open, open.saved!, 'ana', WED_2)).toBeNull()
  })

  it('shows in the CSV exports', () => {
    const p = withMeeting()
    const saved = saveSchedule(p, p, schedule()).saved!
    const grid = weekGridCsv(saved, p).split('\r\n')
    expect(grid[0]).toContain('Meeting hours')
    expect(grid[1]).toContain('2pm-4pm (team meeting)')
    expect(shiftListCsv(saved, p)).toContain('Team meeting')
    expect(weekGridCsv(saved)).not.toContain('Meeting')
  })

  it('round-trips through storage, and older saves have none', () => {
    const p = updateEmployee(withMeeting(), 'ben', { skipsMeeting: true })
    const back = normaliseProject(JSON.parse(JSON.stringify(p)))!
    expect(back.meetingSlots).toEqual([WED_2, WED_3])
    expect(back.employees.map((e) => e.skipsMeeting)).toEqual([false, true, false])

    const { meetingSlots: _m, ...older } = JSON.parse(JSON.stringify(cafe()))
    for (const e of older.employees) delete e.skipsMeeting
    const loaded = normaliseProject(older)!
    expect(loaded.meetingSlots).toEqual([])
    expect(loaded.employees.every((e) => e.skipsMeeting === false)).toBe(true)
  })
})
