import { fmtHourRange } from '../../core/config'
import { DAYS_PER_WEEK } from '../../core/types'
import { personClass } from '../people'

export interface ShiftTableBlock {
  day: number
  startHour: number
  endHour: number
  /** Includes hours the person marked not preferred. */
  notPreferred?: boolean
  /** Off-desk work: paid, but not at the desk and not counted toward coverage. */
  offDesk?: boolean
}

/** Extra classes for a block: hollow when it isn't desk cover. */
export const blockClasses = (b: ShiftTableBlock) => `${b.notPreferred ? ' has-not-preferred' : ''}${b.offDesk ? ' is-off-desk' : ''}`

/** What kind of non-desk block this is, or `undefined` for a desk shift. */
export const blockKind = (b: ShiftTableBlock) => (b.offDesk ? 'Off desk' : undefined)

/**
 * The weekly team meeting, drawn once for everyone rather than as a block per person. It never
 * widens the hours a calendar or timeline spans, and takes no lane of its own.
 */
export interface TeamMeeting {
  /** One block per unbroken stretch each day. */
  blocks: { day: number; startHour: number; endHour: number }[]
  /** Who doesn't attend, if anyone. */
  absent: string[]
}

/** `'Team meeting · everyone except Ben'` */
export const meetingLabel = (meeting: TeamMeeting) =>
  `Team meeting · ${meeting.absent.length ? `everyone except ${meeting.absent.join(', ')}` : 'everyone'}`

/** Meeting hours each attendee gets a week. */
export const meetingHoursEach = (meeting: TeamMeeting) => meeting.blocks.reduce((sum, b) => sum + b.endHour - b.startHour, 0)

export interface ShiftTableRow {
  key: string
  name: string
  blocks: ShiftTableBlock[]
  hours: number
  target?: number
  /** Colour slot, from `colorSlots`; rows without one get no swatch. */
  slot?: number
}

/** People down the side, days across the top, shifts in the cells. */
export function ShiftTable({ dayLabels, rows, meeting }: { dayLabels: readonly string[]; rows: ShiftTableRow[]; meeting?: TeamMeeting }) {
  return (
    <div className="schedule-scroll">
      <table className="schedule-table">
        <thead>
          <tr>
            <th scope="col">Employee</th>
            {dayLabels.map((d) => (
              <th scope="col" key={d}>{d}</th>
            ))}
            <th scope="col" className="num">Hours</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const delta = row.target === undefined ? 0 : row.hours - row.target
            return (
              <tr key={row.key}>
                <th scope="row">
                  <span className="legend-item">
                    {row.slot !== undefined && <span className={`swatch ${personClass(row.slot)}`} />}
                    {row.name}
                  </span>
                </th>
                {Array.from({ length: DAYS_PER_WEEK }, (_, day) => (
                  <td key={day}>
                    {row.blocks
                      .filter((b) => b.day === day)
                      .sort((a, b) => a.startHour - b.startHour)
                      .map((b) => {
                        const notes = [
                          blockKind(b),
                          b.notPreferred && 'Includes hours this employee marked not preferred',
                        ].filter(Boolean)
                        return (
                          <span
                            key={b.startHour}
                            className={`shift-chip${blockClasses(b)}`}
                            title={notes.length ? notes.join('. ') : undefined}
                          >
                            {fmtHourRange(b.startHour, b.endHour)}
                            {blockKind(b) && <span className="chip-note"> · {blockKind(b)!.toLowerCase()}</span>}
                          </span>
                        )
                      })}
                  </td>
                ))}
                <td className="num">
                  <div>{row.hours}h</div>
                  {row.target !== undefined && (
                    <div className="hours-target">
                      target {row.target}
                      {delta !== 0 && ` (${delta > 0 ? '+' : ''}${delta})`}
                    </div>
                  )}
                </td>
              </tr>
            )
          })}
          {meeting && meeting.blocks.length > 0 && (
            <tr className="meeting-row">
              <th scope="row">
                <span className="legend-item">
                  <span className="swatch od-meeting" /> {meetingLabel(meeting)}
                </span>
              </th>
              {Array.from({ length: DAYS_PER_WEEK }, (_, day) => (
                <td key={day}>
                  {meeting.blocks
                    .filter((b) => b.day === day)
                    .map((b) => (
                      <span key={b.startHour} className="shift-chip is-off-desk is-meeting" title="Team meeting: the desk is closed">
                        {fmtHourRange(b.startHour, b.endHour)}
                      </span>
                    ))}
                </td>
              ))}
              <td className="num">
                <div>{meetingHoursEach(meeting)}h</div>
                <div className="hours-target">each, counted above</div>
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
