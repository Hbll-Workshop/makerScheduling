import { useRef, useState, type ReactNode } from 'react'
import { fmtHour, fmtHourRange } from '../../core/config'
import { Availability, DAY_NAMES, DAYS_PER_WEEK, HOURS_PER_DAY, slotIndex } from '../../core/types'
import { colorSlots, personClass } from '../people'
import {
  assignDesk,
  canPaintOffDesk,
  canRestoreDeskShifts,
  clearOffDesk,
  clearPersonOffDesk,
  coverageGaps,
  eraseDeskHours,
  gapCandidates,
  offDeskLostOnRestore,
  paintOffDesk,
  removeOffDeskShift,
  restoreDeskShifts,
  savedRows,
  shiftHours,
  stillWantingHours,
  visibleHours,
  type Project,
  type ProjectUpdate,
  type CoverageGap,
  type SavedSchedule,
  type SavedShift,
} from '../project'
import type { Route } from '../routes'
import { Callout } from './ui/Callout'
import { Card } from './ui/Card'
import { Icon } from './ui/Icon'
import { Segmented } from './ui/Segmented'
import { WeekGrid } from './WeekGrid'

interface OffDeskPageProps {
  project: Project
  update: ProjectUpdate
  navigate: (route: Route) => void
}

type Brush = 'paint' | 'erase'

const when = (s: SavedShift) => `${DAY_NAMES[s.day]} ${fmtHourRange(s.startHour, s.endHour)}`
const covers = (shifts: readonly SavedShift[], day: number, hour: number) =>
  shifts.some((s) => s.day === day && hour >= s.startHour && hour < s.endHour)

/**
 * The Off-desk step: paid hours away from the desk, painted by hand onto each person's week after a
 * desk schedule is chosen, the same way availability is painted. Lists who is still below their
 * weekly target so the hours go where they're wanted.
 */
export function OffDeskPage({ project, update, navigate }: OffDeskPageProps) {
  const saved = project.saved
  const rows = saved ? savedRows(saved) : []
  const wanting = saved ? stillWantingHours(saved) : []
  const [chosen, setChosen] = useState(() => wanting[0]?.employeeId ?? rows[0]?.employeeId ?? '')
  const [brush, setBrush] = useState<Brush>('paint')
  /** `employeeId@slot` for desk hours erased on this visit, so nobody is suggested straight back into them. */
  const [takenOff, setTakenOff] = useState<ReadonlySet<string>>(new Set())
  const painter = useRef<HTMLDivElement>(null)

  if (!saved) {
    return (
      <Card title="Choose a desk schedule first" description="Off-desk hours go around the desk shifts, so generate schedules and choose “Use this schedule” on one.">
        <div className="row">
          <button type="button" className="btn btn--primary" onClick={() => navigate({ page: 'generate' })}>
            <Icon name="play" size={14} /> Go to Generate
          </button>
        </div>
      </Card>
    )
  }

  const slots = colorSlots(project, saved.team.map((m) => m.employeeId))
  const rowIndex = Math.max(0, rows.findIndex((r) => r.employeeId === chosen))
  const row = rows[rowIndex]
  const employee = row ? project.employees.find((e) => e.id === row.employeeId) : undefined
  const used = shiftHours(saved.offDesk)
  const gaps = coverageGaps(project, saved)
  const restore = () => {
    setTakenOff(new Set())
    update(restoreDeskShifts)
  }
  const restoreButton = canRestoreDeskShifts(saved) && <RestoreDeskButton saved={saved} onRestore={restore} />

  const erase = (slot: number) => {
    if (!row) return
    const day = Math.floor(slot / HOURS_PER_DAY)
    if (covers(row.shifts, day, slot % HOURS_PER_DAY)) {
      setTakenOff((prev) => new Set(prev).add(`${row.employeeId}@${slot}`))
      update((p) => eraseDeskHours(p, row.employeeId, [slot]))
    } else {
      update((p) => paintOffDesk(p, row.employeeId, [slot], false))
    }
  }

  const choose = (id: string) => {
    setChosen(id)
    painter.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // Opening hours, widened only to show off-desk hours entered outside them, so they can be erased.
  const shown = (() => {
    let { from, to } = visibleHours(project)
    for (let day = 0; day < DAYS_PER_WEEK; day++) {
      for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
        if (row && covers(row.offDesk, day, hour)) {
          from = Math.min(from, hour)
          to = Math.max(to, hour + 1)
        }
      }
    }
    return { from, to }
  })()

  return (
    <div className="stack">
      <Card
        title="Still want hours"
        description="People whose desk and off-desk hours are below their weekly target. Choose someone to paint their off-desk hours."
      >
        {wanting.length === 0 ? (
          <p className="hint">Everyone has reached their weekly target.</p>
        ) : (
          <div className="schedule-scroll">
            <table className="schedule-table">
              <thead>
                <tr>
                  <th scope="col">Employee</th>
                  <th scope="col" className="num">Has</th>
                  <th scope="col" className="num">Target</th>
                  <th scope="col" className="num">Wants</th>
                  <th scope="col"><span className="visually-hidden">Paint</span></th>
                </tr>
              </thead>
              <tbody>
                {wanting.map((w) => (
                  <tr key={w.employeeId}>
                    <th scope="row">{w.employeeName}</th>
                    <td className="num">{w.hours}h</td>
                    <td className="num">{w.targetWeeklyHours}h</td>
                    <td className="num">{w.wants}h more</td>
                    <td className="num">
                      <button
                        type="button"
                        className={`btn btn--sm${w.employeeId === row?.employeeId ? ' is-active' : ''}`}
                        aria-pressed={w.employeeId === row?.employeeId}
                        onClick={() => choose(w.employeeId)}
                      >
                        <Icon name="brush" size={14} /> Paint hours
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {row && (
        <div ref={painter}>
          <Card
            title="Paint off-desk hours"
            description="Choose someone, pick a brush, then click or drag across their week."
            info="Off-desk hours go only in hours Coverage marks as needing someone, and never over desk shifts or hours they're unavailable. Erase also takes away desk hours; any left uncovered are listed below the grid with who could take them. Off-desk hours don't count toward coverage."
          >
            <div className="toolbar">
              <div className="toolbar-group">
                <span className="section-label">Employee</span>
                <select aria-label="Employee" value={row.employeeId} onChange={(e) => setChosen(e.target.value)}>
                  {rows.map((r) => (
                    <option key={r.employeeId} value={r.employeeId}>{r.employeeName}</option>
                  ))}
                </select>
              </div>
              <div className="toolbar-group">
                <span className="section-label">Brush</span>
                <Segmented
                  label="Off-desk brush"
                  value={brush}
                  onChange={setBrush}
                  options={[
                    { value: 'paint', label: <><span className={`swatch od-off ${personClass(slots[rowIndex])}`} /> Off-desk</> },
                    { value: 'erase', label: <><Icon name="x" size={12} /> Erase</>, title: 'Erase off-desk or desk hours' },
                  ]}
                />
              </div>
              <div className="toolbar-actions">
                {restoreButton}
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={row.offDesk.length === 0}
                  onClick={() => update((p) => clearPersonOffDesk(p, row.employeeId))}
                >
                  Clear {row.employeeName}'s off-desk
                </button>
              </div>
            </div>

            <p className="hint">
              {row.employeeName}: {row.deskHours}h at the desk + {row.offDeskHours}h off desk = <strong>{row.hours}h</strong> of a{' '}
              {row.targetWeeklyHours}h target
              {row.hours < row.targetWeeklyHours
                ? ` (${row.targetWeeklyHours - row.hours}h more wanted).`
                : row.hours > row.targetWeeklyHours
                  ? ` (${row.hours - row.targetWeeklyHours}h over).`
                  : '.'}
              {!employee && ' They are no longer on the team, so their availability is unknown.'}
            </p>

            <WeekGrid
              label={`${row.employeeName} off-desk hours`}
              hours={shown}
              onPaint={(slot) => (brush === 'paint' ? update((p) => paintOffDesk(p, row.employeeId, [slot], true)) : erase(slot))}
              describe={(slot, day, hour) => {
                const at = `${DAY_NAMES[day]} ${fmtHour(hour)}`
                const person = personClass(slots[rowIndex])
                if (covers(row.shifts, day, hour)) {
                  return { className: `od-desk ${person}`, text: 'Desk', title: `${at}: at the desk${brush === 'erase' ? ' (erase to take them off)' : ''}`, disabled: brush === 'paint' }
                }
                if (covers(row.offDesk, day, hour)) return { className: `od-off ${person}`, text: 'Off desk', title: `${at}: off desk` }
                if (!canPaintOffDesk(project, slot)) return { className: 'od-closed', title: `${at}: no coverage needed`, disabled: true }
                const level = employee ? employee.availability[slotIndex(day, hour)] : Availability.Preferred
                if (level === Availability.Unavailable) return { className: 'od-unavailable', title: `${at}: unavailable`, disabled: true }
                return level === Availability.NotPreferred
                  ? { className: 'od-free od-free-np', title: `${at}: free (not preferred)` }
                  : { className: 'od-free', title: `${at}: free` }
              }}
            />

            <div className="legend">
              <span className="legend-item"><span className={`swatch od-desk ${personClass(slots[rowIndex])}`} /> At the desk</span>
              <span className="legend-item"><span className={`swatch od-off ${personClass(slots[rowIndex])}`} /> Off desk</span>
              <span className="legend-item"><span className="swatch od-free" /> Free</span>
              <span className="legend-item"><span className="swatch od-free od-free-np" /> Free, not preferred</span>
              <span className="legend-item"><span className="swatch od-unavailable" /> Unavailable</span>
              <span className="legend-item"><span className="swatch od-closed" /> No coverage needed</span>
            </div>
          </Card>
        </div>
      )}

      {/* Below the painter, never above it: appearing mid-stroke must not shift the grid under the pointer. */}
      {gaps.length > 0 && <GapsCard project={project} update={update} saved={saved} gaps={gaps} takenOff={takenOff} restoreButton={restoreButton} />}

      <Card
        title="Everyone's off-desk hours"
        description={`${used}h of off-desk work this week.`}
        actions={
          <button type="button" className="btn btn--ghost btn--sm" disabled={used === 0} onClick={() => update(clearOffDesk)}>
            Clear all
          </button>
        }
      >
        <div className="schedule-scroll">
          <table className="schedule-table">
            <thead>
              <tr>
                <th scope="col">Employee</th>
                <th scope="col" className="num">Desk</th>
                <th scope="col">Off-desk shifts</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const gap = r.targetWeeklyHours - r.hours
                return (
                  <tr key={r.employeeId}>
                    <th scope="row">
                      <button type="button" className="link-button" onClick={() => choose(r.employeeId)}>{r.employeeName}</button>
                    </th>
                    <td className="num">{r.deskHours}h</td>
                    <td>
                      {r.offDesk.length === 0 ? (
                        <span className="hint">None</span>
                      ) : (
                        <div className="off-desk-chips">
                          {r.offDesk.map((s) => {
                            const label = when(s)
                            return (
                              <span key={`${s.day}-${s.startHour}`} className="shift-chip is-off-desk">
                                {label}
                                <button
                                  type="button"
                                  className="off-desk-remove"
                                  aria-label={`Remove ${r.employeeName}'s off-desk shift ${label}`}
                                  title="Remove"
                                  onClick={() => update((p) => removeOffDeskShift(p, r.employeeId, s.day, s.startHour))}
                                >
                                  <Icon name="x" size={12} />
                                </button>
                              </span>
                            )
                          })}
                        </div>
                      )}
                    </td>
                    <td className="num">
                      <div>{r.hours}h</div>
                      <div className="hours-target">
                        target {r.targetWeeklyHours}
                        {gap !== 0 && ` (${gap > 0 ? '−' : '+'}${Math.abs(gap)})`}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  )
}

interface GapsCardProps {
  project: Project
  update: ProjectUpdate
  saved: SavedSchedule
  gaps: CoverageGap[]
  takenOff: ReadonlySet<string>
  restoreButton: ReactNode
}

/** Desk hours left short of their headcount, each with the best people to take them. */
function GapsCard({ project, update, saved, gaps, takenOff, restoreButton }: GapsCardProps) {
  return (
    <Callout tone="warning" title={`${gaps.length === 1 ? 'A stretch' : `${gaps.length} stretches`} of desk hours not covered`} actions={restoreButton || undefined}>
      <p className="hint">
        Erasing desk hours left these short of what Coverage asks for. Suggestions put people still below their target first,
        then those who prefer the hours.
      </p>
      <div className="stack-sm">
        {gaps.map((gap) => {
          const excluded = new Set<string>()
          for (const key of takenOff) {
            const [id, slot] = key.split('@')
            const day = Math.floor(Number(slot) / HOURS_PER_DAY)
            const hour = Number(slot) % HOURS_PER_DAY
            if (day === gap.day && hour >= gap.startHour && hour < gap.endHour) excluded.add(id)
          }
          const candidates = gapCandidates(project, saved, gap, excluded).slice(0, 3)
          const need = gap.short === 1 ? '1 more person' : `up to ${gap.short} more people`
          return (
            <div key={`${gap.day}-${gap.startHour}`} className="gap">
              <div className="gap-head">
                <strong>{DAY_NAMES[gap.day]} {fmtHourRange(gap.startHour, gap.endHour)}</strong>
                <span className="hint"> needs {need} at the desk</span>
              </div>
              {candidates.length === 0 ? (
                <p className="hint">Nobody else on the team is free then. Paint the hours back, or change Coverage.</p>
              ) : (
                <ul className="gap-candidates">
                  {candidates.map((c) => {
                    const length = c.block.endHour - c.block.startHour
                    const partial = c.block.startHour !== gap.startHour || c.block.endHour !== gap.endHour
                    const preference = c.preferredHours === length ? 'all preferred' : c.preferredHours === 0 ? 'not preferred' : `${c.preferredHours} of ${length}h preferred`
                    const after = c.hours + length
                    return (
                      <li key={c.employeeId} className="gap-candidate">
                        <span className="gap-name">{c.employeeName}</span>
                        <span className="hint">
                          {partial ? `can take ${fmtHourRange(c.block.startHour, c.block.endHour)} · ` : ''}
                          {preference} · {c.hours}h → {after}h of {c.targetWeeklyHours}h
                          {c.wantsHours ? '' : ' (already at target)'}
                          {after > c.targetWeeklyHours && c.wantsHours ? ` (${after - c.targetWeeklyHours}h over target)` : ''}
                        </span>
                        <button type="button" className="btn btn--sm" onClick={() => update((p) => assignDesk(p, c.employeeId, c.block))}>
                          <Icon name="plus" size={14} /> Assign
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )
        })}
      </div>
    </Callout>
  )
}

/** Puts the desk shifts back as generated, saying what happens to off-desk hours painted over them. */
export function RestoreDeskButton({ saved, onRestore }: { saved: SavedSchedule; onRestore: () => void }) {
  const lost = offDeskLostOnRestore(saved)
  return (
    <button
      type="button"
      className="btn btn--sm"
      title={`Put every desk shift back as generated${lost ? `. Removes ${lost}h of off-desk hours painted over them.` : '.'}`}
      onClick={onRestore}
    >
      <Icon name="undo" size={14} /> Undo desk changes
    </button>
  )
}
