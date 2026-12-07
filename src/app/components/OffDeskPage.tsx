import { useRef, useState } from 'react'
import { fmtHour, fmtHourRange } from '../../core/config'
import { DAY_NAMES, HOURS_PER_DAY, type ShiftBlock } from '../../core/types'
import {
  addOffDeskShift,
  clearOffDesk,
  freeTimes,
  offDeskConflict,
  removeOffDeskShift,
  savedRows,
  shiftHours,
  stillWantingHours,
  visibleHours,
  type Project,
  type ProjectUpdate,
} from '../project'
import type { Route } from '../routes'
import { Card } from './ui/Card'
import { Icon } from './ui/Icon'

interface OffDeskPageProps {
  project: Project
  update: ProjectUpdate
  navigate: (route: Route) => void
}

const when = (b: ShiftBlock) => `${DAY_NAMES[b.day]} ${fmtHourRange(b.startHour, b.endHour)}`

/** The start of a free stretch, no longer than the hours still wanted or the longest shift. */
const fitted = (wants: number, b: ShiftBlock, maxShiftLength: number): ShiftBlock => ({
  day: b.day,
  startHour: b.startHour,
  endHour: Math.min(b.endHour, b.startHour + Math.max(1, Math.min(wants, maxShiftLength))),
})

/**
 * The Off-desk step: paid hours away from the desk, added by hand after a desk schedule is chosen.
 * Shows who is still below their weekly target and when they're free, so the hours go where wanted.
 */
export function OffDeskPage({ project, update, navigate }: OffDeskPageProps) {
  const saved = project.saved
  const rows = saved ? savedRows(saved) : []
  const wanting = saved ? stillWantingHours(saved) : []

  // The form opens on the first free time of the first person still wanting hours, if there is one.
  const [initial] = useState(() => {
    const { from } = visibleHours(project)
    const first = wanting[0]
    const free = first && saved ? freeTimes(project, saved, first.employeeId)[0] : undefined
    if (first && free) return { employeeId: first.employeeId, ...fitted(first.wants, free, project.shiftRules.maxShiftLength) }
    return { employeeId: rows[0]?.employeeId ?? '', day: 0, startHour: from, endHour: Math.min(from + 3, HOURS_PER_DAY) }
  })
  const [employeeId, setEmployeeId] = useState(initial.employeeId)
  const [day, setDay] = useState(initial.day)
  const [startHour, setStartHour] = useState(initial.startHour)
  const [endHour, setEndHour] = useState(initial.endHour)
  const form = useRef<HTMLDivElement>(null)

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

  const member = rows.find((r) => r.employeeId === employeeId)
  const draft = { employeeId, day, startHour, endHour }
  const conflict = member ? offDeskConflict(saved, draft) : 'Choose someone.'
  const length = endHour - startHour
  const overTarget = member && conflict === null ? member.hours + length - member.targetWeeklyHours : 0
  const used = shiftHours(saved.offDesk)

  /** Fills the form with a free stretch. */
  const pick = (id: string, wants: number, b: ShiftBlock) => {
    const shift = fitted(wants, b, project.shiftRules.maxShiftLength)
    setEmployeeId(id)
    setDay(shift.day)
    setStartHour(shift.startHour)
    setEndHour(shift.endHour)
    form.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  return (
    <div className="stack">
      <Card
        title="Still want hours"
        description="People whose desk and off-desk hours are below their weekly target. Pick a free time to fill in the form below."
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
                  <th scope="col" className="num">Wants</th>
                  <th scope="col">Free (available, not working)</th>
                </tr>
              </thead>
              <tbody>
                {wanting.map((row) => {
                  const free = freeTimes(project, saved, row.employeeId)
                  return (
                    <tr key={row.employeeId}>
                      <th scope="row">{row.employeeName}</th>
                      <td className="num">
                        <div>{row.hours}h</div>
                        <div className="hours-target">target {row.targetWeeklyHours}</div>
                      </td>
                      <td className="num">{row.wants}h more</td>
                      <td>
                        {free.length === 0 ? (
                          <span className="hint">No free available hours</span>
                        ) : (
                          <div className="off-desk-chips">
                            {free.map((b) => (
                              <button
                                key={`${b.day}-${b.startHour}`}
                                type="button"
                                className="shift-chip free-chip"
                                title={`Fill in an off-desk shift for ${row.employeeName} starting ${DAY_NAMES[b.day]} ${fmtHour(b.startHour)}`}
                                onClick={() => pick(row.employeeId, row.wants, b)}
                              >
                                {when(b)}
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        title="Off-desk shifts"
        description={`${used}h of off-desk work this week. Off-desk hours don't count toward coverage.`}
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
              {rows.map((row) => {
                const gap = row.targetWeeklyHours - row.hours
                return (
                  <tr key={row.employeeId}>
                    <th scope="row">{row.employeeName}</th>
                    <td className="num">{row.deskHours}h</td>
                    <td>
                      {row.offDesk.length === 0 ? (
                        <span className="hint">None</span>
                      ) : (
                        <div className="off-desk-chips">
                          {row.offDesk.map((s) => {
                            const label = when(s)
                            return (
                              <span key={`${s.day}-${s.startHour}`} className="shift-chip is-off-desk">
                                {label}
                                <button
                                  type="button"
                                  className="off-desk-remove"
                                  aria-label={`Remove ${row.employeeName}'s off-desk shift ${label}`}
                                  title="Remove"
                                  onClick={() => update((p) => removeOffDeskShift(p, row.employeeId, s.day, s.startHour))}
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
                      <div>{row.hours}h</div>
                      <div className="hours-target">
                        target {row.targetWeeklyHours}
                        {gap !== 0 && ` (${gap > 0 ? '−' : '+'}${Math.abs(gap)})`}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="stack-sm" ref={form}>
          <h4 className="section-label">Add an off-desk shift</h4>
          <div className="row">
            <select aria-label="Employee" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
              {rows.map((r) => (
                <option key={r.employeeId} value={r.employeeId}>{r.employeeName}</option>
              ))}
            </select>
            <select aria-label="Day" value={day} onChange={(e) => setDay(Number(e.target.value))}>
              {DAY_NAMES.map((name, d) => (
                <option key={name} value={d}>{name}</option>
              ))}
            </select>
            <select aria-label="Start" value={startHour} onChange={(e) => setStartHour(Number(e.target.value))}>
              {Array.from({ length: HOURS_PER_DAY }, (_, h) => (
                <option key={h} value={h}>{fmtHour(h)}</option>
              ))}
            </select>
            <span className="hint">to</span>
            <select aria-label="End" value={endHour} onChange={(e) => setEndHour(Number(e.target.value))}>
              {Array.from({ length: HOURS_PER_DAY }, (_, i) => i + 1).map((h) => (
                <option key={h} value={h}>{h === HOURS_PER_DAY ? '12am' : fmtHour(h)}</option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn--sm btn--primary"
              disabled={conflict !== null || !member}
              onClick={() => member && update((p) => addOffDeskShift(p, { ...draft, employeeName: member.employeeName }))}
            >
              <Icon name="plus" size={14} /> Add
            </button>
          </div>
          {conflict !== null && member && <p className="hint">{conflict}</p>}
          {overTarget > 0 && <p className="hint">This takes {member!.employeeName} {overTarget}h above their weekly target.</p>}
        </div>
      </Card>
    </div>
  )
}
