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
  /** The weekly team meeting: counted in their hours, but not at the desk. */
  meeting?: boolean
}

/** Extra classes for a block: hollow when it isn't desk cover. */
export const blockClasses = (b: ShiftTableBlock) =>
  `${b.notPreferred ? ' has-not-preferred' : ''}${b.offDesk || b.meeting ? ' is-off-desk' : ''}${b.meeting ? ' is-meeting' : ''}`

/** What kind of non-desk block this is, or `undefined` for a desk shift. */
export const blockKind = (b: ShiftTableBlock) => (b.meeting ? 'Team meeting' : b.offDesk ? 'Off desk' : undefined)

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
export function ShiftTable({ dayLabels, rows }: { dayLabels: readonly string[]; rows: ShiftTableRow[] }) {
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
        </tbody>
      </table>
    </div>
  )
}
