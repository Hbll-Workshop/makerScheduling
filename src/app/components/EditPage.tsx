import { useEffect, useRef, useState, type ReactNode } from 'react'
import { fmtHour, fmtHourRange } from '../../core/config'
import { Availability, DAY_NAMES, DAYS_PER_WEEK, HOURS_PER_DAY, slotIndex } from '../../core/types'
import { colorSlots, initials, personClass } from '../people'
import {
  assignDesk,
  canPaintOffDesk,
  canRestoreDeskShifts,
  clearOffDesk,
  clearPersonOffDesk,
  coverageGaps,
  coveredDays,
  deskHeadcount,
  deskNeed,
  deskPaintBlock,
  eraseDeskHours,
  gapCandidates,
  offDeskLostOnRestore,
  offDeskMovedToDesk,
  paintDesk,
  paintOffDesk,
  removeOffDeskShift,
  restoreDeskShifts,
  savedRows,
  shiftHours,
  stillWantingHours,
  swapBlock,
  swapDeskAndOffDesk,
  visibleHours,
  type CoverageGap,
  type Project,
  type ProjectUpdate,
  type SavedSchedule,
  type SavedShift,
} from '../project'
import type { Route } from '../routes'
import { Callout } from './ui/Callout'
import { Card } from './ui/Card'
import { Icon } from './ui/Icon'
import { Segmented } from './ui/Segmented'
import { WeekGrid } from './WeekGrid'

interface EditPageProps {
  project: Project
  update: ProjectUpdate
  navigate: (route: Route) => void
}

type Brush = 'desk' | 'off-desk' | 'erase'

const when = (s: SavedShift) => `${DAY_NAMES[s.day]} ${fmtHourRange(s.startHour, s.endHour)}`
const covers = (shifts: readonly SavedShift[], day: number, hour: number) =>
  shifts.some((s) => s.day === day && hour >= s.startHour && hour < s.endHour)

/**
 * The Edit step: change the chosen schedule by hand, one person's week at a time, painted the same
 * way as availability. The Desk brush adds desk hours wherever the desk is still short (nobody is
 * ever over-staffed), Off-desk adds paid hours away from the desk, and Erase takes either away.
 * Hours left uncovered are listed with who could take them.
 *
 * Everything that can grow or shrink while painting sits below the grid, so a stroke never has the
 * grid move under the pointer.
 */
export function EditPage({ project, update, navigate }: EditPageProps) {
  const saved = project.saved
  const rows = saved ? savedRows(saved, project) : []
  const wanting = saved ? stillWantingHours(saved, project) : []
  const [chosen, setChosen] = useState(() => wanting[0]?.employeeId ?? rows[0]?.employeeId ?? '')
  const [brush, setBrush] = useState<Brush>('desk')
  /** `employeeId@slot` for desk hours erased on this visit, so nobody is suggested straight back into them. */
  const [takenOff, setTakenOff] = useState<ReadonlySet<string>>(new Set())
  /** Off-desk hours moved onto the desk to cover erased desk hours, to tell the person editing. */
  const [switched, setSwitched] = useState<{ employeeId: string; employeeName: string; slot: number }[]>([])

  if (!saved) {
    return (
      <Card title="Choose a schedule first" description="Generate schedules and choose “Use this schedule” on one, then change it here.">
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
  const person = personClass(slots[rowIndex] ?? 0)
  const employee = row ? project.employees.find((e) => e.id === row.employeeId) : undefined
  const used = shiftHours(saved.offDesk)
  const gaps = coverageGaps(project, saved)
  const staffed = deskHeadcount(saved)
  const team = rows.map((r, i) => ({ id: r.employeeId, name: r.employeeName, initials: initials(r.employeeName), person: personClass(slots[i] ?? 0) }))

  const restore = () => {
    setTakenOff(new Set())
    setSwitched([])
    update(restoreDeskShifts)
  }
  const restoreButton = canRestoreDeskShifts(saved) && <RestoreDeskButton saved={saved} onRestore={restore} />

  const choose = (id: string) => {
    setChosen(id)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const paint = (slot: number) => {
    if (!row) return
    const id = row.employeeId
    if (brush === 'desk') return update((p) => paintDesk(p, id, [slot]))
    if (brush === 'off-desk') return update((p) => paintOffDesk(p, id, [slot], true))
    if (covers(row.shifts, Math.floor(slot / HOURS_PER_DAY), slot % HOURS_PER_DAY)) {
      setTakenOff((prev) => new Set(prev).add(`${id}@${slot}`))
      // Worked out on the project as rendered, just to say what moved; the edit itself runs on the latest.
      const after = eraseDeskHours(project, id, [slot]).saved
      const moved = after ? offDeskMovedToDesk(saved, after) : []
      if (moved.length > 0) {
        setSwitched((prev) => [
          ...prev,
          ...moved.flatMap((m) =>
            Array.from({ length: m.endHour - m.startHour }, (_, i) => ({ employeeId: m.employeeId, employeeName: m.employeeName, slot: slotIndex(m.day, m.startHour + i) })),
          ),
        ])
      }
      update((p) => eraseDeskHours(p, id, [slot]))
    } else {
      update((p) => paintOffDesk(p, id, [slot], false))
    }
  }

  // Opening hours, widened only to show off-desk hours entered outside them, so they can be erased.
  // Days needing coverage, plus any day someone still works or meets on, so nothing goes out of reach.
  const days = (() => {
    const busy = new Set([...saved.shifts, ...saved.offDesk].map((s) => s.day))
    for (const slot of project.meetingSlots) busy.add(Math.floor(slot / HOURS_PER_DAY))
    const covered = coveredDays(project)
    return Array.from({ length: DAYS_PER_WEEK }, (_, day) => day).filter((day) => covered.includes(day) || busy.has(day))
  })()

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

  const overMax = employee && row ? row.hours - employee.maxWeeklyHours : 0

  return (
    <div className="stack">
      {row && (
        <Card
          title="Edit the schedule"
          description="Choose someone, pick a brush, then click or drag across their week."
          info="Desk hours go only where the desk is still short of what Coverage asks for, so nobody is over-staffed; to move desk hours, erase them from one person and paint them onto another. Off-desk hours go only in hours that need coverage, clear of desk shifts. Neither goes where someone is unavailable."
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
                label="Brush"
                value={brush}
                onChange={setBrush}
                options={[
                  { value: 'desk', label: <><span className={`swatch od-desk ${person}`} /> Desk</>, title: 'Add desk hours where the desk is short' },
                  { value: 'off-desk', label: <><span className={`swatch od-off ${person}`} /> Off-desk</>, title: 'Add off-desk hours' },
                  { value: 'erase', label: <><Icon name="x" size={12} /> Erase</>, title: 'Erase desk or off-desk hours' },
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
            {row.employeeName}: {row.deskHours}h at the desk + {row.offDeskHours}h off desk
            {row.meetingHours > 0 && ` + ${row.meetingHours}h team meeting`} = <strong>{row.hours}h</strong> of a{' '}
            {row.targetWeeklyHours}h target
            {row.hours < row.targetWeeklyHours
              ? ` (${row.targetWeeklyHours - row.hours}h more wanted).`
              : row.hours > row.targetWeeklyHours
                ? ` (${row.hours - row.targetWeeklyHours}h over).`
                : '.'}
            {overMax > 0 && ` That's ${overMax}h above their ${employee!.maxWeeklyHours}h weekly maximum.`}
            {!employee && ' They are no longer on the team, so their availability is unknown.'}
          </p>

          <div className="edit-grids">
            <div className="stack-sm">
              <h4 className="section-label">{row.employeeName}'s week</h4>
              <WeekGrid
                label={`${row.employeeName}'s week`}
                hours={shown}
                days={days}
                onPaint={paint}
                describe={(slot, day, hour) => {
                  const at = `${DAY_NAMES[day]} ${fmtHour(hour)}`
                  const meeting = covers(row.meeting, day, hour)
                  if (covers(row.shifts, day, hour)) {
                    // Only if the meeting moved after the schedule was chosen.
                    const clash = project.meetingSlots.includes(slot) ? '; the desk is closed for the team meeting then' : ''
                    return { className: `od-desk ${person}${clash ? ' cell-meeting' : ''}`, text: 'Desk', title: `${at}: at the desk${clash}`, disabled: brush !== 'erase' }
                  }
                  if (project.meetingSlots.includes(slot) && !covers(row.offDesk, day, hour)) {
                    const who = meeting ? 'at the team meeting' : 'not attending the team meeting'
                    return { className: 'od-meeting', text: 'Meeting', title: `${at}: ${who}; the desk is closed`, disabled: true }
                  }
                  if (covers(row.offDesk, day, hour)) {
                    // The Desk brush can turn off-desk hours into desk hours, where the desk is short.
                    const toDesk = brush === 'desk' && deskPaintBlock(project, saved, row.employeeId, slot, staffed) === null
                    return { className: `od-off ${person}`, text: 'Off desk', title: `${at}: off desk`, disabled: brush === 'off-desk' || (brush === 'desk' && !toDesk) }
                  }
                  if (!canPaintOffDesk(project, slot)) return { className: 'od-closed', title: `${at}: no coverage needed`, disabled: true }
                  const level = employee ? employee.availability[slotIndex(day, hour)] : Availability.Preferred
                  if (level === Availability.Unavailable) return { className: 'od-unavailable', title: `${at}: unavailable`, disabled: true }
                  const short = deskNeed(project, slot) - staffed[slot]
                  const np = level === Availability.NotPreferred
                  const base = np ? 'od-free od-free-np' : 'od-free'
                  const free = np ? 'free (not preferred)' : 'free'
                  if (short > 0) {
                    return { className: `${base} od-short`, text: 'Needed', title: `${at}: ${free}; the desk needs ${short} more`, disabled: brush === 'erase' }
                  }
                  return { className: base, title: `${at}: ${free}; the desk is fully staffed`, disabled: brush !== 'off-desk' }
                }}
              />
            </div>
            <div className="stack-sm">
              <div className="who-head">
                <h4 className="section-label">Who's on</h4>
                <span className="who-totals">
                  {shiftHours(saved.shifts)}h at the desk · <strong>{used}h off desk</strong> this week
                </span>
              </div>
              <WhoIsOn project={project} update={update} saved={saved} team={team} hours={shown} days={days} staffed={staffed} chosen={row.employeeId} onChoose={setChosen} />
            </div>
          </div>

          <div className="legend">
            <span className="legend-item"><span className={`swatch od-desk ${person}`} /> At the desk</span>
            <span className="legend-item"><span className={`swatch od-off ${person}`} /> Off desk</span>
            {project.meetingSlots.length > 0 && <span className="legend-item"><span className="swatch od-meeting" /> Team meeting (desk closed)</span>}
            <span className="legend-item"><span className="swatch od-free od-short" /> Free, desk short (“Needed”)</span>
            <span className="legend-item"><span className="swatch od-free" /> Free, desk fully staffed</span>
            <span className="legend-item"><span className="swatch od-free od-free-np" /> Free, not preferred</span>
            <span className="legend-item"><span className="swatch od-unavailable" /> Unavailable</span>
            <span className="legend-item"><span className="swatch od-closed" /> No coverage needed</span>
          </div>
          <div className="legend">
            <span className="legend-item"><span className="who-chip">AB</span> At the desk</span>
            <span className="legend-item"><span className="who-chip is-off">AB</span> Off desk</span>
            <span className="legend-item legend-note">Drag one onto the other in the same hour to swap them</span>
            <span className="legend-item"><span className="swatch cell-short" /> Desk short</span>
            {team.map((m) => (
              <span key={m.id} className="legend-item">
                <span className={`swatch ${m.person}`} /> {m.name}
                <span className="legend-note">{m.initials}</span>
              </span>
            ))}
          </div>
        </Card>
      )}

      <SwitchedNote saved={saved} switched={switched} onDismiss={() => setSwitched([])} />

      {gaps.length > 0 && <GapsCard project={project} update={update} saved={saved} gaps={gaps} takenOff={takenOff} restoreButton={restoreButton} />}

      <Card
        title="Still want hours"
        description="People whose desk, off-desk and team meeting hours are below their weekly target."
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
                  <th scope="col"><span className="visually-hidden">Edit</span></th>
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
                        <Icon name="brush" size={14} /> Edit their week
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        title="Everyone's hours"
        description={`${used}h of off-desk work this week. Off-desk hours don't count toward coverage.`}
        actions={
          <button type="button" className="btn btn--ghost btn--sm" disabled={used === 0} onClick={() => update(clearOffDesk)}>
            Clear all off-desk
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
                {project.meetingSlots.length > 0 && <th scope="col" className="num">Meeting</th>}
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
                    {project.meetingSlots.length > 0 && (
                      <td className="num">{r.meetingHours > 0 ? `${r.meetingHours}h` : <span className="hint">Skips</span>}</td>
                    )}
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
        These hours have fewer people at the desk than Coverage asks for. Paint someone on with the Desk brush, or assign a
        suggestion: people still below their target come first, then those who prefer the hours.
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
                <p className="hint">Nobody else on the team is free then. Paint someone on with the Desk brush, undo desk changes, or change Coverage.</p>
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

interface SwitchedNoteProps {
  saved: SavedSchedule
  switched: { employeeId: string; employeeName: string; slot: number }[]
  onDismiss: () => void
}

/**
 * Says which off-desk hours moved onto the desk to cover erased desk hours. Lists only hours still
 * at the desk, so an undo quietly takes them back off the note.
 */
function SwitchedNote({ saved, switched, onDismiss }: SwitchedNoteProps) {
  const still = switched.filter(({ employeeId, slot }) =>
    covers(saved.shifts.filter((s) => s.employeeId === employeeId), Math.floor(slot / HOURS_PER_DAY), slot % HOURS_PER_DAY),
  )
  if (still.length === 0) return null
  // One line per person, each a list of unbroken runs.
  const byPerson = new Map<string, { name: string; slots: Set<number> }>()
  for (const { employeeId, employeeName, slot } of still) {
    const entry = byPerson.get(employeeId) ?? { name: employeeName, slots: new Set<number>() }
    entry.slots.add(slot)
    byPerson.set(employeeId, entry)
  }
  const lines = [...byPerson.values()].map(({ name, slots }) => {
    const runs: string[] = []
    const sorted = [...slots].sort((a, b) => a - b)
    for (let i = 0; i < sorted.length; ) {
      let j = i + 1
      while (j < sorted.length && sorted[j] === sorted[j - 1] + 1 && sorted[j] % HOURS_PER_DAY !== 0) j++
      const day = Math.floor(sorted[i] / HOURS_PER_DAY)
      runs.push(`${DAY_NAMES[day]} ${fmtHourRange(sorted[i] % HOURS_PER_DAY, (sorted[j - 1] % HOURS_PER_DAY) + 1)}`)
      i = j
    }
    return `${name}: ${runs.join(', ')}`
  })
  return (
    <Callout
      tone="good"
      title="Off-desk hours switched to the desk"
      actions={<button type="button" className="btn btn--sm" onClick={onDismiss}>Dismiss</button>}
    >
      <p className="hint">
        These people were working off desk when desk hours were erased, so their hours moved to the desk to keep it covered.
        Their total hours are unchanged.
      </p>
      <ul className="switched-list">
        {lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </Callout>
  )
}

interface TeamMember {
  id: string
  name: string
  initials: string
  person: string
}

interface WhoIsOnProps {
  project: Project
  update: ProjectUpdate
  saved: SavedSchedule
  team: TeamMember[]
  hours: { from: number; to: number }
  days: readonly number[]
  staffed: number[]
  chosen: string
  onChoose: (employeeId: string) => void
}

/** Width a chip takes in a cell, gap included, to work out how many fit. */
const CHIP_WIDTH = 24

/** A chip being dragged: whose, which hour, and whether they're off desk then. */
interface Dragged {
  id: string
  slot: number
  off: boolean
}

/**
 * Everyone's week at once, beside the person being painted and on the same hour rows: each hour
 * lists who is at the desk (solid) and who is off desk (outlined). Click someone to edit their week;
 * drag someone onto a person of the other kind in the same hour to swap who is at the desk then.
 */
function WhoIsOn({ project, update, saved, team, hours, days, staffed, chosen, onChoose }: WhoIsOnProps) {
  const [dragged, setDragged] = useState<Dragged | null>(null)
  /** The hour whose hidden people are opened out below it, from clicking or dragging onto its "+n". */
  const [open, setOpen] = useState<number | null>(null)
  /** How many chips fit across a cell, measured, so wide columns show everyone. */
  const [fits, setFits] = useState(3)
  const wrapper = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = wrapper.current
    if (!el) return
    const measure = () => {
      const cell = el.querySelector<HTMLElement>('.who-cell')
      if (cell) setFits(Math.max(1, Math.floor((cell.clientWidth - 4 + 2) / CHIP_WIDTH)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [days.length])

  useEffect(() => {
    if (open === null) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !(e.target as HTMLElement).closest?.('.who-pop, .who-more')) setOpen(null)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', close)
    }
  }, [open])

  const byId = new Map(team.map((m) => [m.id, m]))
  /** The desk person and off-desk person a drop of `dragged` onto `target` would swap, if it's allowed. */
  const swapWith = (target: Dragged) => {
    if (!dragged || dragged.slot !== target.slot || dragged.off === target.off) return null
    const [deskId, offId] = dragged.off ? [target.id, dragged.id] : [dragged.id, target.id]
    return swapBlock(project, deskId, offId, target.slot) === null ? { deskId, offId } : null
  }
  const on = (shifts: readonly SavedShift[], day: number, hour: number) =>
    team.filter((m) => covers(shifts.filter((s) => s.employeeId === m.id), day, hour))

  const chip = (m: TeamMember, off: boolean, slot: number) => {
    const me = { id: m.id, slot, off }
    const swap = swapWith(me)
    const isDragged = dragged?.id === m.id && dragged.slot === slot
    const classes = [
      'who-chip',
      byId.get(m.id)!.person,
      off && 'is-off',
      m.id === chosen && 'is-chosen',
      isDragged && 'is-dragging',
      swap && 'is-drop-target',
    ].filter(Boolean)
    return (
      // A span, not a button: Firefox won't start a drag from a button.
      <span
        key={m.id}
        role="button"
        tabIndex={0}
        draggable
        className={classes.join(' ')}
        title={`${m.name}, ${off ? 'off desk' : 'at the desk'}. Click to edit their week; drag onto someone ${off ? 'at the desk' : 'off desk'} this hour to swap.`}
        onClick={() => onChoose(m.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onChoose(m.id)
          }
        }}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', m.name)
          setDragged(me)
        }}
        onDragEnd={() => setDragged(null)}
        onDragOver={(e) => {
          if (!swap) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
        }}
        onDrop={(e) => {
          if (!swap) return
          e.preventDefault()
          setDragged(null)
          setOpen(null)
          update((p) => swapDeskAndOffDesk(p, swap.deskId, swap.offId, slot))
        }}
      >
        {m.initials}
      </span>
    )
  }

  return (
    <div ref={wrapper}>
      <WeekGrid
        label="Who's on each hour"
        hours={hours}
        days={days}
        describe={(slot, day, hour) => {
          const at = `${DAY_NAMES[day]} ${fmtHour(hour)}`
          const desk = on(saved.shifts, day, hour)
          const off = on(saved.offDesk, day, hour)
          const names = [
            desk.length > 0 && `at the desk: ${desk.map((m) => m.name).join(', ')}`,
            off.length > 0 && `off desk: ${off.map((m) => m.name).join(', ')}`,
          ].filter(Boolean)
          const short = deskNeed(project, slot) - staffed[slot]
          const meeting = project.meetingSlots.includes(slot)
          const notes = [...names, meeting && 'team meeting, the desk is closed', !meeting && short > 0 && `the desk needs ${short} more`].filter(Boolean)
          const title = `${at}: ${notes.length > 0 ? notes.join('; ') : 'nobody on'}`
          const people = [...desk.map((m) => ({ m, off: false })), ...off.map((m) => ({ m, off: true }))]
          // Everyone if they fit; otherwise as many as fit beside a "+n" that opens out the rest.
          const visible = people.length > fits ? people.slice(0, Math.max(0, fits - 1)) : people
          const hidden = people.slice(visible.length)
          const expanded = open === slot && hidden.length > 0
          const chips =
            people.length === 0 ? (meeting ? 'Meeting' : undefined) : (
              <>
                {visible.map(({ m, off }) => chip(m, off, slot))}
                {hidden.length > 0 && (
                  <span
                    role="button"
                    tabIndex={0}
                    className={`who-more${expanded ? ' is-open' : ''}`}
                    aria-expanded={expanded}
                    title={`Show ${hidden.map(({ m }) => m.name).join(', ')}`}
                    onClick={() => setOpen(expanded ? null : slot)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setOpen(expanded ? null : slot)
                      }
                    }}
                    onDragEnter={() => dragged?.slot === slot && setOpen(slot)}
                  >
                    +{hidden.length}
                  </span>
                )}
                {expanded && <div className={`who-pop${hour >= (hours.from + hours.to) / 2 ? ' opens-up' : ''}`}>{hidden.map(({ m, off }) => chip(m, off, slot))}</div>}
              </>
            )
          const look = meeting ? 'od-meeting' : short > 0 ? 'who-short' : canPaintOffDesk(project, slot) || people.length > 0 ? '' : 'od-closed'
          return { className: `who-cell ${look}${expanded ? ' is-expanded' : ''}`, text: chips, title }
        }}
      />
    </div>
  )
}
