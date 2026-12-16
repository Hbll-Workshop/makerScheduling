import { describe, expect, it } from 'vitest'
import {
  savedRows,
  addOffDeskShift,
  assignDesk,
  offDeskMovedToDesk,
  deskPaintBlock,
  paintDesk,
  canRestoreDeskShifts,
  offDeskLostOnRestore,
  restoreDeskShifts,
  coverageGaps,
  eraseDeskHours,
  gapCandidates,
  clearOffDesk,
  clearPersonOffDesk,
  normaliseProject,
  offDeskConflict,
  paintOffDesk,
  projectFromScenario,
  removeOffDeskShift,
  saveSchedule,
  stillWantingHours,
  swapBlock,
  swapDeskAndOffDesk,
  type Project,
} from '../src/app/project'
import { stepStates } from '../src/app/steps'
import { slotIndex, type Schedule } from '../src/core/types'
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
    // Coverage matching the desk shifts exactly (Mon 9–1, Tue 11–3), so no hours are left uncovered.
    let p = cafe()
    const minCoverage = p.minCoverage.map((_, slot) => {
      const day = Math.floor(slot / 24)
      const hour = slot % 24
      return (day === 0 && hour >= 9 && hour < 13) || (day === 1 && hour >= 11 && hour < 15) ? 1 : 0
    })
    p = saveSchedule({ ...p, minCoverage }, p, schedule())
    // Targets: ana 8, ben 8, cleo 6.
    expect(stillWantingHours(p.saved!).map((r) => [r.employeeId, r.wants])).toEqual([['ana', 4], ['ben', 4], ['cleo', 6]])
    expect(stepStates(p, false)['edit']).toBe('todo')

    p = addOffDeskShift(p, { employeeId: 'ana', employeeName: 'Ana', day: 1, startHour: 9, endHour: 13 })
    expect(stillWantingHours(p.saved!).map((r) => r.employeeId)).toEqual(['ben', 'cleo'])
    p = addOffDeskShift(p, { employeeId: 'ben', employeeName: 'Ben', day: 0, startHour: 11, endHour: 15 })
    p = addOffDeskShift(p, { employeeId: 'cleo', employeeName: 'Cleo', day: 1, startHour: 10, endHour: 15 })
    p = addOffDeskShift(p, { employeeId: 'cleo', employeeName: 'Cleo', day: 0, startHour: 9, endHour: 10 })
    expect(stillWantingHours(p.saved!)).toEqual([])
    expect(stepStates(p, false)['edit']).toBe('done')
  })

  it('paints hours on and off, joining touching hours into one shift and skipping desk hours', () => {
    let p = cafe()
    p = saveSchedule(p, p, schedule())
    const hours = (day: number, from: number, to: number) => Array.from({ length: to - from }, (_, i) => slotIndex(day, from + i))

    // Ana is at the desk Mon 9–1; painting Mon 11am–3pm only takes the free 1–3pm.
    p = paintOffDesk(p, 'ana', hours(0, 11, 15), true)
    expect(p.saved!.offDesk).toEqual([{ employeeId: 'ana', employeeName: 'Ana', day: 0, startHour: 13, endHour: 15 }])

    // Separate strokes that touch become one shift; erasing the middle splits it.
    p = paintOffDesk(p, 'ana', hours(1, 9, 10), true)
    p = paintOffDesk(p, 'ana', hours(1, 10, 12), true)
    expect(p.saved!.offDesk.filter((s) => s.day === 1)).toEqual([{ employeeId: 'ana', employeeName: 'Ana', day: 1, startHour: 9, endHour: 12 }])
    p = paintOffDesk(p, 'ana', hours(1, 10, 11), false)
    expect(p.saved!.offDesk.filter((s) => s.day === 1).map((s) => [s.startHour, s.endHour])).toEqual([[9, 10], [11, 12]])

    // Other people are untouched, and painting what's already there changes nothing.
    p = paintOffDesk(p, 'cleo', hours(1, 10, 12), true)
    expect(paintOffDesk(p, 'ana', hours(0, 13, 15), true)).toBe(p)
    expect(paintOffDesk(p, 'nobody', hours(2, 9, 12), true)).toBe(p)
    expect(clearPersonOffDesk(p, 'ana').saved!.offDesk.map((s) => s.employeeId)).toEqual(['cleo'])
  })

  it('paints only in hours that need coverage, but erases anywhere', () => {
    let p = cafe()
    p = saveSchedule(p, p, schedule())
    // The cafe needs people Mon and Tue 9am–3pm only.
    const before = p
    p = paintOffDesk(p, 'ben', [slotIndex(2, 10), slotIndex(0, 8), slotIndex(0, 15)], true)
    expect(p).toBe(before)
    p = paintOffDesk(p, 'ben', [slotIndex(0, 8), slotIndex(0, 9)], true)
    expect(p.saved!.offDesk).toEqual([{ employeeId: 'ben', employeeName: 'Ben', day: 0, startHour: 9, endHour: 10 }])

    // A shift from before the rule, on a day needing nobody, can still be erased.
    p = addOffDeskShift(p, { employeeId: 'ben', employeeName: 'Ben', day: 2, startHour: 10, endHour: 12 })
    p = paintOffDesk(p, 'ben', [slotIndex(2, 10), slotIndex(2, 11)], false)
    expect(p.saved!.offDesk.map((s) => s.day)).toEqual([0])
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

describe('erasing desk hours and filling the gap', () => {
  /** Covers the cafe exactly: Mon ana 9–12, ben 12–3; Tue ana 9–12, cleo 12–3. */
  const covered = (): Project => {
    const p = cafe()
    const full: Schedule = {
      ...schedule(),
      blocks: [
        [{ day: 0, startHour: 9, endHour: 12 }, { day: 1, startHour: 9, endHour: 12 }],
        [{ day: 0, startHour: 12, endHour: 15 }],
        [{ day: 1, startHour: 12, endHour: 15 }],
      ],
    }
    return saveSchedule(p, p, full)
  }
  const hours = (day: number, from: number, to: number) => Array.from({ length: to - from }, (_, i) => slotIndex(day, from + i))

  it('has no gaps while the desk matches coverage', () => {
    const p = covered()
    expect(coverageGaps(p, p.saved!)).toEqual([])
    expect(stepStates(p, false)['edit']).not.toBe('attention')
  })

  it('erasing desk hours opens a gap and marks the schedule edited', () => {
    const p = eraseDeskHours(covered(), 'ben', hours(0, 12, 15))
    expect(p.saved!.shifts.some((s) => s.employeeId === 'ben')).toBe(false)
    expect(p.saved!.edited).toBe(true)
    expect(coverageGaps(p, p.saved!)).toEqual([{ day: 0, startHour: 12, endHour: 15, short: 1 }])
    expect(stepStates(p, false)['edit']).toBe('attention')
    expect(normaliseProject(JSON.parse(JSON.stringify(p)))!.saved!.edited).toBe(true)
  })

  it('suggests people still wanting hours, preferring those who prefer the hours, within their limits', () => {
    const p = eraseDeskHours(covered(), 'ben', hours(0, 12, 15))
    const gap = coverageGaps(p, p.saved!)[0]

    // Ben is free and prefers all three hours, so he comes first unless he's the one just taken off.
    expect(gapCandidates(p, p.saved!, gap)[0]).toMatchObject({ employeeId: 'ben', block: { day: 0, startHour: 12, endHour: 15 }, preferredHours: 3 })

    // Ana prefers Mon afternoons but the 4h daily limit leaves her one hour; Cleo is free 12–1 but
    // marked it not preferred. Both want hours, so the preferred one ranks first.
    const others = gapCandidates(p, p.saved!, gap, new Set(['ben']))
    expect(others.map((c) => [c.employeeId, c.block.startHour, c.block.endHour, c.preferredHours])).toEqual([
      ['ana', 12, 13, 1],
      ['cleo', 12, 13, 0],
    ])
  })

  it('assigning joins the hours onto their desk shift and shrinks the gap', () => {
    let p = eraseDeskHours(covered(), 'ben', hours(0, 12, 15))
    p = assignDesk(p, 'ana', { day: 0, startHour: 12, endHour: 13 })
    expect(p.saved!.shifts.filter((s) => s.employeeId === 'ana' && s.day === 0)).toEqual([
      { employeeId: 'ana', employeeName: 'Ana', day: 0, startHour: 9, endHour: 13 },
    ])
    expect(coverageGaps(p, p.saved!)).toEqual([{ day: 0, startHour: 13, endHour: 15, short: 1 }])
  })

  it('undoes every desk change at once, dropping only off-desk hours that now clash', () => {
    const original = covered()
    expect(canRestoreDeskShifts(original.saved!)).toBe(false)

    let p = eraseDeskHours(original, 'ben', hours(0, 12, 15))
    p = assignDesk(p, 'ana', { day: 0, startHour: 12, endHour: 13 })
    p = paintOffDesk(p, 'ben', hours(0, 13, 15), true) // into hours Ben had at the desk
    p = paintOffDesk(p, 'cleo', hours(1, 10, 12), true) // clear of every desk shift
    expect(canRestoreDeskShifts(p.saved!)).toBe(true)
    expect(offDeskLostOnRestore(p.saved!)).toBe(2)

    // Survives a reload.
    p = normaliseProject(JSON.parse(JSON.stringify(p)))!
    const back = restoreDeskShifts(p)
    expect(back.saved!.shifts).toEqual(original.saved!.shifts)
    expect(back.saved!.edited).toBeUndefined()
    expect(back.saved!.generated).toBeUndefined()
    expect(back.saved!.offDesk).toEqual([{ employeeId: 'cleo', employeeName: 'Cleo', day: 1, startHour: 10, endHour: 12 }])
    expect(canRestoreDeskShifts(back.saved!)).toBe(false)
    expect(restoreDeskShifts(original)).toBe(original)
  })

  it('paints desk hours only where the desk is short, and never over-staffs', () => {
    const full = covered()
    // Every Mon/Tue hour already has its one person, so nothing can be painted.
    expect(paintDesk(full, 'cleo', hours(0, 9, 12))).toBe(full)
    expect(deskPaintBlock(full, full.saved!, 'cleo', slotIndex(0, 9))).toMatch(/already has the person it needs/)
    expect(deskPaintBlock(full, full.saved!, 'cleo', slotIndex(2, 9))).toBe('no coverage needed')

    // Take Ben off Mon 12–3; Cleo is available Mon until 1pm only, so she can take 12–1.
    let p = eraseDeskHours(full, 'ben', hours(0, 12, 15))
    expect(deskPaintBlock(p, p.saved!, 'cleo', slotIndex(0, 13))).toBe('unavailable')
    p = paintDesk(p, 'cleo', hours(0, 11, 15))
    expect(p.saved!.shifts.filter((s) => s.employeeId === 'cleo' && s.day === 0)).toEqual([
      { employeeId: 'cleo', employeeName: 'Cleo', day: 0, startHour: 12, endHour: 13 },
    ])
    expect(coverageGaps(p, p.saved!)).toEqual([{ day: 0, startHour: 13, endHour: 15, short: 1 }])

    // Ben's own off-desk hours turn into desk hours when painted with the desk brush.
    p = paintOffDesk(p, 'ben', hours(0, 13, 15), true)
    p = paintDesk(p, 'ben', hours(0, 13, 15))
    expect(p.saved!.offDesk.filter((s) => s.employeeId === 'ben')).toEqual([])
    expect(coverageGaps(p, p.saved!)).toEqual([])

    // And it all undoes back to the generated shifts.
    expect(restoreDeskShifts(p).saved!.shifts).toEqual(full.saved!.shifts)
  })

  it('moves someone off desk onto the desk to cover an erased hour, keeping their total', () => {
    let p = covered()
    p = paintOffDesk(p, 'cleo', hours(0, 12, 13), true) // Cleo is off desk Mon 12–1
    const before = p.saved!
    p = eraseDeskHours(p, 'ben', hours(0, 12, 15))
    expect(p.saved!.offDesk.filter((s) => s.employeeId === 'cleo')).toEqual([])
    expect(p.saved!.shifts.filter((s) => s.employeeId === 'cleo' && s.day === 0)).toEqual([
      { employeeId: 'cleo', employeeName: 'Cleo', day: 0, startHour: 12, endHour: 13 },
    ])
    expect(savedRows(p.saved!).find((r) => r.employeeId === 'cleo')!.hours).toBe(savedRows(before).find((r) => r.employeeId === 'cleo')!.hours)
    expect(coverageGaps(p, p.saved!)).toEqual([{ day: 0, startHour: 13, endHour: 15, short: 1 }])
    expect(offDeskMovedToDesk(before, p.saved!)).toEqual([{ employeeId: 'cleo', employeeName: 'Cleo', day: 0, startHour: 12, endHour: 13 }])
  })

  it('picks whoever prefers the hour when several are off desk, and moves nobody when the desk is still covered', () => {
    let p = covered()
    // Ana prefers Mon 12pm, Cleo marked it not preferred; both are off desk then.
    p = paintOffDesk(p, 'ana', hours(0, 12, 13), true)
    p = paintOffDesk(p, 'cleo', hours(0, 12, 13), true)
    const moved = eraseDeskHours(p, 'ben', hours(0, 12, 13))
    expect(offDeskMovedToDesk(p.saved!, moved.saved!).map((s) => s.employeeId)).toEqual(['ana'])
    expect(moved.saved!.offDesk.filter((s) => s.day === 0).map((s) => s.employeeId)).toEqual(['cleo'])

    // If the erased hour no longer needs anyone (Coverage changed since), nobody is moved.
    const notNeeded = { ...p, minCoverage: p.minCoverage.map((n, slot) => (slot === slotIndex(0, 12) ? 0 : n)) }
    const after = eraseDeskHours(notNeeded, 'ben', hours(0, 12, 13))
    expect(offDeskMovedToDesk(notNeeded.saved!, after.saved!)).toEqual([])
    expect(after.saved!.offDesk.filter((s) => s.day === 0).map((s) => s.employeeId)).toEqual(['ana', 'cleo'])
  })

  it('swaps one hour between someone at the desk and someone off desk, keeping totals and coverage', () => {
    let p = covered()
    p = paintOffDesk(p, 'cleo', hours(0, 12, 14), true) // Cleo off desk Mon 12–2, Ben at the desk then
    const before = p.saved!
    const totals = (s: typeof before) => savedRows(s).map((r) => r.hours)
    p = swapDeskAndOffDesk(p, 'ben', 'cleo', slotIndex(0, 12))
    const mine = (shifts: typeof before.shifts, id: string) => shifts.filter((s) => s.employeeId === id && s.day === 0).map((s) => [s.startHour, s.endHour])
    expect(mine(p.saved!.shifts, 'ben')).toEqual([[13, 15]])
    expect(mine(p.saved!.offDesk, 'ben')).toEqual([[12, 13]])
    expect(mine(p.saved!.shifts, 'cleo')).toEqual([[12, 13]])
    expect(mine(p.saved!.offDesk, 'cleo')).toEqual([[13, 14]])
    expect(totals(p.saved!)).toEqual(totals(before))
    expect(coverageGaps(p, p.saved!)).toEqual([])
    expect(p.saved!.edited).toBe(true)
  })

  it('refuses a swap that does not match who is where, or puts someone unavailable on the desk', () => {
    let p = paintOffDesk(covered(), 'cleo', hours(0, 12, 13), true)
    const slot = slotIndex(0, 12)
    expect(swapBlock(p, 'cleo', 'ben', slot)).toBe('not at the desk then')
    expect(swapBlock(p, 'ana', 'cleo', slot)).toBe('not at the desk then')
    expect(swapBlock(p, 'ben', 'ana', slot)).toBe('not off desk then')
    expect(swapDeskAndOffDesk(p, 'ben', 'ana', slot)).toBe(p)
    p = { ...p, employees: p.employees.map((e) => (e.id === 'cleo' ? { ...e, availability: e.availability.map((a, i) => (i === slot ? 0 : a)) } : e)) }
    expect(swapBlock(p, 'ben', 'cleo', slot)).toBe('unavailable')
  })

  it('never suggests someone already working those hours or over their weekly maximum', () => {
    let p = eraseDeskHours(covered(), 'ben', hours(0, 12, 15))
    p = paintOffDesk(p, 'cleo', hours(0, 12, 13), true)
    p = { ...p, employees: p.employees.map((e) => (e.id === 'ana' ? { ...e, maxWeeklyHours: 6 } : e)) }
    const gap = coverageGaps(p, p.saved!)[0]
    expect(gapCandidates(p, p.saved!, gap, new Set(['ben']))).toEqual([])
  })
})
