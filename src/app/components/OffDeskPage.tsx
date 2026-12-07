import { useRef, useState } from 'react'
import { fmtHour, fmtHourRange } from '../../core/config'
import { Availability, DAY_NAMES, DAYS_PER_WEEK, HOURS_PER_DAY, slotIndex } from '../../core/types'
import { colorSlots, personClass } from '../people'
import {
  clearOffDesk,
  clearPersonOffDesk,
  paintOffDesk,
  removeOffDeskShift,
  savedRows,
  shiftHours,
  stillWantingHours,
  visibleHours,
  type Project,
  type ProjectUpdate,
  type SavedShift,
} from '../project'
import type { Route } from '../routes'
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

  const choose = (id: string) => {
    setChosen(id)
    painter.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // Opening hours, widened to any hour this person is available or already has off-desk work.
  const shown = (() => {
    let { from, to } = visibleHours(project)
    for (let day = 0; day < DAYS_PER_WEEK; day++) {
      for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
        const free = employee && employee.availability[slotIndex(day, hour)] !== Availability.Unavailable
        if (free || (row && covers(row.offDesk, day, hour))) {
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
            info="Desk shifts and hours they're unavailable can't be painted. Off-desk hours don't count toward coverage."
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
                    { value: 'erase', label: <><Icon name="x" size={12} /> Erase</> },
                  ]}
                />
              </div>
              <div className="toolbar-actions">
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
              onPaint={(slot) => update((p) => paintOffDesk(p, row.employeeId, [slot], brush === 'paint'))}
              describe={(_slot, day, hour) => {
                const at = `${DAY_NAMES[day]} ${fmtHour(hour)}`
                const person = personClass(slots[rowIndex])
                if (covers(row.shifts, day, hour)) return { className: `od-desk ${person}`, text: 'Desk', title: `${at}: at the desk`, disabled: true }
                if (covers(row.offDesk, day, hour)) return { className: `od-off ${person}`, text: 'Off desk', title: `${at}: off desk` }
                const level = employee ? employee.availability[slotIndex(day, hour)] : Availability.Preferred
                if (level === Availability.Unavailable) return { className: 'avail-0', title: `${at}: unavailable`, disabled: true }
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
              <span className="legend-item"><span className="swatch avail-0" /> Unavailable</span>
            </div>
          </Card>
        </div>
      )}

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
