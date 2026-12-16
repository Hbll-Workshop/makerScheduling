import type { CSSProperties } from 'react'
import { fmtHour, fmtHourRange } from '../../core/config'
import { personClass } from '../people'
import { ALL_DAYS, MeetingLegend } from './ShiftCalendar'
import { blockClasses, blockKind, meetingLabel, type ShiftTableRow, type TeamMeeting } from './ShiftTable'

/** The hours the axis spans: `hours` if given, widened to take in every shift. */
function axisRange(rows: ShiftTableRow[], hours?: { from: number; to: number }): { from: number; to: number } {
  let from = hours?.from ?? Infinity
  let to = hours?.to ?? -Infinity
  for (const row of rows) {
    for (const block of row.blocks) {
      from = Math.min(from, block.startHour)
      to = Math.max(to, block.endHour)
    }
  }
  return from < to ? { from, to } : { from: 8, to: 18 }
}

interface ShiftTimelineProps {
  dayLabels: readonly string[]
  rows: ShiftTableRow[]
  /** Hours to show; defaults to the span of the shifts themselves. */
  hours?: { from: number; to: number }
  meeting?: TeamMeeting
  /** Which days to draw (0 = Monday); defaults to the whole week. */
  days?: readonly number[]
}

/**
 * Days down the side, hours across the top, one bar per shift in its person's colour, so who is
 * on at any hour reads straight down from the axis. A day only has lanes for the people working it.
 */
export function ShiftTimeline({ dayLabels, rows, hours, meeting, days = ALL_DAYS }: ShiftTimelineProps) {
  const { from, to } = axisRange(rows, hours)
  const span = to - from
  const tickEvery = span > 14 ? 2 : 1
  const column = (hour: number) => hour - from + 1

  return (
    <div className="stack-sm">
      <div className="legend">
        {rows.map((row) => (
          <span key={row.key} className="legend-item">
            <span className={`swatch ${personClass(row.slot ?? 0)}`} /> {row.name}
            <span className="legend-note">{row.hours}h</span>
          </span>
        ))}
        {meeting && meeting.blocks.length > 0 && <MeetingLegend meeting={meeting} dayLabels={dayLabels} />}
      </div>
      <div className="schedule-scroll">
        <div className="timeline" style={{ '--hours': span } as CSSProperties}>
          <div className="timeline-row timeline-head" aria-hidden="true">
            <div />
            <div className="timeline-track">
              {Array.from({ length: span }, (_, i) => i)
                .filter((i) => i % tickEvery === 0)
                .map((i) => (
                  <span key={i} className="timeline-tick" style={{ gridColumn: i + 1 }}>
                    {fmtHour(from + i)}
                  </span>
                ))}
            </div>
          </div>
          {days.map((day) => {
            const lanes = rows
              .map((row) => ({ row, blocks: row.blocks.filter((b) => b.day === day) }))
              .filter((lane) => lane.blocks.length > 0)
            // One bar down every lane, clipped to the hours shown.
            const meetings = (meeting?.blocks ?? [])
              .filter((b) => b.day === day)
              .map((b) => ({ start: Math.max(b.startHour, from), end: Math.min(b.endHour, to), range: fmtHourRange(b.startHour, b.endHour) }))
              .filter((b) => b.start < b.end)
            return (
              <div className="timeline-row" key={day}>
                <div className="timeline-day">{dayLabels[day]}</div>
                <div className="timeline-track">
                  {lanes.length === 0 && meetings.length === 0 && <span className="timeline-empty">No shifts</span>}
                  {meetings.map((b) => (
                    <span
                      key={`meeting-${b.start}`}
                      className="timeline-meeting"
                      style={{ gridColumn: `${column(b.start)} / ${column(b.end)}`, gridRow: `1 / span ${Math.max(1, lanes.length)}` }}
                      title={`${meetingLabel(meeting!)}, ${dayLabels[day]} ${b.range}. The desk is closed.`}
                    >
                      <span className="timeline-name">Team meeting</span> {b.range}
                    </span>
                  ))}
                  {lanes.map(({ row, blocks }, lane) =>
                    blocks.map((b) => {
                      const range = fmtHourRange(b.startHour, b.endHour)
                      const notes = [
                        `${row.name}, ${dayLabels[day]}, ${range} (${b.endHour - b.startHour}h)`,
                        blockKind(b),
                        b.notPreferred && 'Includes hours this employee marked not preferred',
                      ].filter(Boolean)
                      return (
                        <span
                          key={`${row.key}-${b.startHour}`}
                          className={`timeline-bar ${personClass(row.slot ?? 0)}${blockClasses(b)}`}
                          style={{ gridColumn: `${column(b.startHour)} / ${column(b.endHour)}`, gridRow: lane + 1 }}
                          title={notes.join('. ')}
                        >
                          <span className="timeline-name">{row.name}</span> {blockKind(b) ? `${blockKind(b)!.toLowerCase()} ${range}` : range}
                        </span>
                      )
                    }),
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
