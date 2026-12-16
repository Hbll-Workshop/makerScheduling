import { useRef, useState } from 'react'
import { fmtHour, fmtHourRange } from '../../core/config'
import { DAY_NAMES, HOURS_PER_DAY } from '../../core/types'
import { copyDayCoverage, isOpen, meetingProblems, meetingText, paintCoverage, paintMeeting, workingEmployees, type Project, type ProjectUpdate } from '../project'
import { Callout } from './ui/Callout'
import { Card } from './ui/Card'
import { Segmented } from './ui/Segmented'
import { WeekGrid } from './WeekGrid'

const BRUSHES = [0, 1, 2, 3, 4, 5]
/** The brush that marks the team meeting rather than a headcount. */
const MEETING = 'meeting'
type Brush = number | typeof MEETING

/** Rows worth showing: a normal day by default, stretched to fit any hour that needs people. */
function shownHours(project: Project, allDay: boolean): { from: number; to: number } {
  if (allDay) return { from: 0, to: HOURS_PER_DAY }
  let from = 6
  let to = 22
  for (const win of project.operatingHours) {
    if (!win) continue
    from = Math.min(from, win.startHour)
    to = Math.max(to, win.endHour)
  }
  for (const slot of project.meetingSlots) {
    from = Math.min(from, slot % HOURS_PER_DAY)
    to = Math.max(to, (slot % HOURS_PER_DAY) + 1)
  }
  return { from, to }
}

/** Step 2: how many people each hour needs. An hour needing nobody is closed. */
export function CoveragePage({ project, update }: { project: Project; update: ProjectUpdate }) {
  const [brush, setBrush] = useState<Brush>(1)
  const [allDay, setAllDay] = useState(false)
  /** For the meeting brush: whether this stroke adds or removes, set by the first cell it touches. */
  const meetingStroke = useRef<boolean | null>(null)

  const paint = (slot: number) => {
    if (brush !== MEETING) return update((p) => paintCoverage(p, [slot], brush))
    if (meetingStroke.current === null) meetingStroke.current = !project.meetingSlots.includes(slot)
    const on = meetingStroke.current
    update((p) => paintMeeting(p, [slot], on))
  }

  const absent = workingEmployees(project).filter((e) => e.skipsMeeting)
  const meetingIssues = meetingProblems(project)

  return (
    <Card
      title="When do you need people?"
      description="Pick a number, then click or drag across the grid. 0 means closed. Each hour gets exactly this many people, never more."
      info="This is the same every week. Your opening hours come from it: each day opens at its first hour needing someone and closes after its last. The Meeting brush marks the weekly team meeting instead: the desk is closed then, and the hours count toward everyone attending. Click a meeting hour again to remove it; the headcount under it comes back."
      actions={
        <Segmented<Brush>
          label="People needed"
          options={[
            ...BRUSHES.map((n) => ({ value: n, label: n === 0 ? 'Closed' : n, title: n === 0 ? 'Closed' : `${n} ${n === 1 ? 'person' : 'people'}` })),
            {
              value: MEETING,
              label: <><span className="swatch cell-meeting" /> Meeting</>,
              title: 'Mark or unmark the weekly team meeting',
            },
          ]}
          value={brush}
          onChange={setBrush}
        />
      }
    >
      <div className="toolbar">
        <div className="toolbar-actions" style={{ marginLeft: 0 }}>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => update((p) => copyDayCoverage(p, 0, [1, 2, 3, 4]))}>
            Copy Monday to Tue–Fri
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => update((p) => copyDayCoverage(p, 0, [1, 2, 3, 4, 5, 6]))}>
            Copy Monday to every day
          </button>
        </div>
        <label className="toggle" style={{ marginLeft: 'auto' }}>
          <input type="checkbox" role="switch" className="switch" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} />
          <span className="toggle-label">Show all 24 hours</span>
        </label>
      </div>

      {/* A new stroke decides afresh whether the meeting brush adds or removes. */}
      <div onPointerDownCapture={() => (meetingStroke.current = null)}>
        <WeekGrid
          label="People needed each hour"
          hours={shownHours(project, allDay)}
          onPaint={paint}
          describe={(slot, day, hour) => {
            const when = `${DAY_NAMES[day]} ${fmtHour(hour)}`
            const need = project.minCoverage[slot]
            if (project.meetingSlots.includes(slot)) {
              const usual = need > 0 ? ` (${need} otherwise)` : ''
              return { className: 'cell-closed cell-meeting', text: 'Mtg', title: `${when}: team meeting, desk closed${usual}` }
            }
            const look =
              need > 0
                ? { className: `seq-${Math.min(need, 6)}`, text: String(need), title: `${when}: ${need} ${need === 1 ? 'person' : 'people'}` }
                : isOpen(project, day, hour)
                  ? { className: 'seq-0', text: '0', title: `${when}: open, nobody required` }
                  : { className: 'cell-closed', title: `${when}: closed` }
            return look
          }}
        />
      </div>

      {project.meetingSlots.length > 0 && (
        <div className="row">
          <p className="hint" style={{ margin: 0 }}>
            <span className="swatch cell-meeting" style={{ verticalAlign: 'middle' }} /> <strong>Team meeting, every week:</strong>{' '}
            {meetingText(project.meetingSlots)}. It counts toward everyone's hours
            {absent.length > 0 ? ` except ${absent.map((e) => e.name).join(', ')}` : ''}. The desk is closed during it.
          </p>
          <button type="button" className="btn btn--ghost btn--sm" style={{ marginLeft: 'auto' }} onClick={() => update((p) => ({ ...p, meetingSlots: [] }))}>
            Remove meeting
          </button>
        </div>
      )}

      {meetingIssues.length > 0 && (
        <Callout tone="critical" title="The team meeting makes the schedule impossible">
          {meetingIssues.map((issue) => (
            <p key={issue} className="hint">{issue}</p>
          ))}
        </Callout>
      )}

      <p className="hint">
        <strong>Open:</strong>{' '}
        {project.operatingHours.some(Boolean)
          ? DAY_NAMES.map((name, day) => {
              const win = project.operatingHours[day]
              return win ? `${name} ${fmtHourRange(win.startHour, win.endHour)}` : null
            })
              .filter(Boolean)
              .join(' · ')
          : 'no hours yet'}
      </p>
    </Card>
  )
}
