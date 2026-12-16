import { fmtHour } from '../../core/config'
import { catalogEntry } from '../../core/rules/catalog'
import { Availability, DAY_NAMES, WEEK_HOURS, slotIndex, type Schedule, type ShiftBlock } from '../../core/types'
import { blockOf, deskNeed, isOpen, meetingShifts, meetingSlotsFor, visibleHours, workingEmployees, type Project } from '../project'
import { colorSlots } from '../people'
import { ScheduleShifts } from './ScheduleShifts'
import { WeekGrid } from './WeekGrid'

function touchesNotPreferred(block: ShiftBlock, availability: number[]): boolean {
  for (let hour = block.startHour; hour < block.endHour; hour++) {
    if (availability[slotIndex(block.day, hour)] === Availability.NotPreferred) return true
  }
  return false
}

/**
 * One schedule, rendered against the project *as it was solved*, so editing the roster
 * afterwards can't make the result display nonsense (e.g. a deleted employee's shifts landing
 * on whoever now sits at that index).
 */
export function ScheduleView({ schedule, project }: { schedule: Schedule; project: Project }) {
  const dayLabels = DAY_NAMES
  const working = workingEmployees(project)
  const slots = colorSlots(project, working.map((e) => e.id))
  const staffed = new Array<number>(WEEK_HOURS).fill(0)
  for (const blocks of schedule.blocks) {
    for (const block of blocks) {
      for (let hour = block.startHour; hour < block.endHour; hour++) staffed[slotIndex(block.day, hour)]++
    }
  }

  const charged = project.rules
    .filter((r) => r.enabled)
    .map((r) => ({ id: r.id, label: catalogEntry(r.id).label, value: schedule.penalties[r.id] ?? 0 }))
    .filter((p) => p.value > 0)
    .sort((a, b) => b.value - a.value)
  const largest = charged[0]?.value ?? 0

  return (
    <div className="stack">
      <ScheduleShifts
        dayLabels={dayLabels}
        hours={visibleHours(project)}
        rows={working.map((employee, e) => {
          // The solver places desk hours only; the team meeting is added on top for those who attend.
          const meeting = meetingSlotsFor(project, employee).length > 0
            ? meetingShifts(project, { employeeId: employee.id, employeeName: employee.name, targetWeeklyHours: employee.targetWeeklyHours })
            : []
          return {
            key: employee.id,
            name: employee.name,
            hours: schedule.hoursPerEmployee[e] + meetingSlotsFor(project, employee).length,
            target: employee.targetWeeklyHours,
            slot: slots[e],
            blocks: [
              ...schedule.blocks[e].map((b) => ({ ...b, notPreferred: touchesNotPreferred(b, employee.availability) })),
              ...meeting.map((s) => ({ ...blockOf(s), meeting: true })),
            ],
          }
        })}
      />
      <p className="hint">Dashed shifts include hours the employee marked not preferred.</p>

      <div className="stack-sm">
        <h4 className="section-label">Where the points went</h4>
        {charged.length === 0 ? (
          <p className="hint">No penalties. This schedule scores a perfect 100.</p>
        ) : (
          <div className="penalties">
            {charged.map((p) => (
              <div key={p.id} className="penalty-row">
                <span>{p.label}</span>
                <div className="penalty-bar" aria-hidden="true">
                  <div style={{ width: `${(p.value / largest) * 100}%` }} />
                </div>
                <span className="penalty-value">−{Number(p.value.toFixed(2))}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="stack-sm">
        <h4 className="section-label">Staffing by hour</h4>
        <WeekGrid
          label="People on shift each hour"
          hours={visibleHours(project)}
          dayLabels={dayLabels}
          describe={(slot, day, hour) => {
            const when = `${DAY_NAMES[day]} ${fmtHour(hour)}`
            const count = staffed[slot]
            const need = deskNeed(project, slot)
            if (project.meetingSlots.includes(slot)) return { className: 'cell-closed cell-meeting', title: `${when}: team meeting, desk closed`, text: count ? String(count) : undefined }
            if (!isOpen(project, day, hour)) return { className: 'cell-closed', title: `${when}: closed`, text: count ? String(count) : undefined }
            if (count < need) return { className: 'cell-short', text: String(count), title: `${when}: ${count} on shift, ${need} required (short)` }
            return { className: 'seq-0', text: String(count), title: `${when}: ${count} on shift, ${need} required` }
          }}
        />
        <p className="hint">Number = people on shift. Every hour gets exactly the number Coverage asks for, never more.</p>
      </div>
    </div>
  )
}
