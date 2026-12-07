import { describe, expect, it } from 'vitest'
import {
  addOffDeskShift,
  clearOffDesk,
  freeTimes,
  normaliseProject,
  offDeskConflict,
  projectFromScenario,
  removeOffDeskShift,
  saveSchedule,
  stillWantingHours,
  type Project,
} from '../src/app/project'
import { stepStates } from '../src/app/steps'
import type { Schedule } from '../src/core/types'
import { loadFixture } from './helpers'

// ---------------------------------------------------------------------------
// On a project's saved schedules.
// ---------------------------------------------------------------------------

const cafe = (): Project => projectFromScenario({ ...loadFixture('small-cafe.json'), name: 'Small Cafe' })

/** ana Mon 9–1, ben Tue 11–3, cleo nothing: everyone below target. */
const schedule = (): Schedule => ({
  patternIndices: new Int32Array(0),
  blocks: [[{ day: 0, startHour: 9, endHour: 13 }], [{ day: 1, startHour: 11, endHour: 15 }], []],
  hoursPerEmployee: [4, 4, 0],
  score: 80,
  penalties: {},
})

describe('off-desk hours on the saved schedule', () => {
  it('starts with none: off-desk hours are added by hand', () => {
    const p = cafe()
    expect(saveSchedule(p, p, schedule()).saved!.offDesk).toEqual([])
  })

  it('lists who still wants hours, with how many, until they reach their target', () => {
    let p = cafe()
    p = saveSchedule(p, p, schedule())
    // Targets: ana 8, ben 8, cleo 6.
    expect(stillWantingHours(p.saved!).map((r) => [r.employeeId, r.wants])).toEqual([['ana', 4], ['ben', 4], ['cleo', 6]])
    expect(stepStates(p, false)['off-desk']).toBe('todo')

    p = addOffDeskShift(p, { employeeId: 'ana', employeeName: 'Ana', day: 1, startHour: 9, endHour: 13 })
    expect(stillWantingHours(p.saved!).map((r) => r.employeeId)).toEqual(['ben', 'cleo'])
    p = addOffDeskShift(p, { employeeId: 'ben', employeeName: 'Ben', day: 0, startHour: 11, endHour: 15 })
    p = addOffDeskShift(p, { employeeId: 'cleo', employeeName: 'Cleo', day: 1, startHour: 10, endHour: 15 })
    p = addOffDeskShift(p, { employeeId: 'cleo', employeeName: 'Cleo', day: 0, startHour: 9, endHour: 10 })
    expect(stillWantingHours(p.saved!)).toEqual([])
    expect(stepStates(p, false)['off-desk']).toBe('done')
  })

  it('offers free times: available and not already working', () => {
    let p = cafe()
    p = saveSchedule(p, p, schedule())
    // Ana is available Mon 9–3 and Tue 9–1, and at the desk Mon 9–1.
    expect(freeTimes(p, p.saved!, 'ana')).toEqual([
      { day: 0, startHour: 13, endHour: 15 },
      { day: 1, startHour: 9, endHour: 13 },
    ])
    p = addOffDeskShift(p, { employeeId: 'ana', employeeName: 'Ana', day: 1, startHour: 10, endHour: 12 })
    expect(freeTimes(p, p.saved!, 'ana')).toEqual([
      { day: 0, startHour: 13, endHour: 15 },
      { day: 1, startHour: 9, endHour: 10 },
      { day: 1, startHour: 12, endHour: 13 },
    ])
    expect(freeTimes(p, p.saved!, 'nobody')).toEqual([])
  })

  it('adds, refuses overlaps, removes and clears', () => {
    let p = cafe()
    p = saveSchedule(p, p, schedule())
    const add = { employeeId: 'ana', employeeName: 'Ana', day: 1, startHour: 9, endHour: 12 }
    p = addOffDeskShift(p, add)
    expect(p.saved!.offDesk).toEqual([add])

    const clash = { ...add, day: 0, startHour: 12, endHour: 14 }
    expect(offDeskConflict(p.saved!, clash)).toMatch(/desk shift/)
    expect(addOffDeskShift(p, clash)).toBe(p)
    expect(offDeskConflict(p.saved!, { ...add, startHour: 11, endHour: 13 })).toMatch(/off-desk/)

    expect(removeOffDeskShift(p, 'ana', 1, 9).saved!.offDesk).toEqual([])
    expect(clearOffDesk(p).saved!.offDesk).toEqual([])
  })

  it('keeps hand-entered hours when a different schedule is chosen, unless the new desk shifts overlap them', () => {
    let p = cafe()
    p = saveSchedule(p, p, schedule())
    const keep = { employeeId: 'ana', employeeName: 'Ana', day: 1, startHour: 9, endHour: 11 }
    const lose = { employeeId: 'cleo', employeeName: 'Cleo', day: 0, startHour: 9, endHour: 12 }
    p = addOffDeskShift(addOffDeskShift(p, keep), lose)
    const other: Schedule = { ...schedule(), blocks: [[{ day: 0, startHour: 12, endHour: 15 }], [], [{ day: 0, startHour: 9, endHour: 12 }]] }
    expect(saveSchedule(p, p, other).saved!.offDesk).toEqual([keep])
  })

  it('survives a storage round trip; an older save\'s budget is dropped and missing hours load as none', () => {
    const p = cafe()
    const withSaved = addOffDeskShift(saveSchedule(p, p, schedule()), { employeeId: 'ana', employeeName: 'Ana', day: 1, startHour: 9, endHour: 11 })
    const back = normaliseProject(JSON.parse(JSON.stringify(withSaved)))!
    expect(back.saved).toEqual(withSaved.saved)

    const older = JSON.parse(JSON.stringify(withSaved))
    older.offDesk = { weeklyBudget: 6 }
    delete older.saved.offDesk
    const loaded = normaliseProject(older)!
    expect('offDesk' in loaded).toBe(false)
    expect(loaded.saved!.offDesk).toEqual([])
  })
})
