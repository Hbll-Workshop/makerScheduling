import { useState } from 'react'
import { ALL_DAYS, ShiftCalendar } from './ShiftCalendar'
import { ShiftTable, type ShiftTableRow, type TeamMeeting } from './ShiftTable'
import { ShiftTimeline } from './ShiftTimeline'
import { Segmented } from './ui/Segmented'

interface ScheduleShiftsProps {
  dayLabels: readonly string[]
  rows: ShiftTableRow[]
  /** Hours the calendar and timeline span; defaults to the span of the shifts. */
  hours?: { from: number; to: number }
  /** Drawn once for everyone; leave the meeting out of each row's blocks (but in its hours). */
  meeting?: TeamMeeting
  /**
   * Days the calendar and timeline show (0 = Monday), e.g. those needing coverage; defaults to the
   * whole week. A day with a shift or the meeting on it is always shown.
   */
  days?: readonly number[]
}

type View = 'calendar' | 'timeline' | 'table'

/** A schedule's shifts as a week calendar, a timeline or a table, whichever the reader picks. */
export function ScheduleShifts({ dayLabels, rows, hours, meeting, days }: ScheduleShiftsProps) {
  const [view, setView] = useState<View>('calendar')
  const shownDays = ALL_DAYS.filter(
    (day) =>
      !days ||
      days.includes(day) ||
      rows.some((r) => r.blocks.some((b) => b.day === day)) ||
      (meeting?.blocks ?? []).some((b) => b.day === day),
  )
  return (
    <div className="stack-sm">
      <div className="row">
        <Segmented
          label="Show shifts as"
          options={[
            { value: 'calendar', label: 'Calendar' },
            { value: 'timeline', label: 'Timeline' },
            { value: 'table', label: 'Table' },
          ]}
          value={view}
          onChange={setView}
        />
      </div>
      {view === 'calendar' && <ShiftCalendar dayLabels={dayLabels} rows={rows} hours={hours} meeting={meeting} days={shownDays} />}
      {view === 'timeline' && <ShiftTimeline dayLabels={dayLabels} rows={rows} hours={hours} meeting={meeting} days={shownDays} />}
      {view === 'table' && <ShiftTable dayLabels={dayLabels} rows={rows} meeting={meeting} />}
    </div>
  )
}
