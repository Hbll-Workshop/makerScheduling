import { useState } from 'react'
import { fmtHourRange } from '../../core/config'
import { DAY_NAMES } from '../../core/types'
import { downloadFile } from '../download'
import { blockOf, coveredDays, canRestoreDeskShifts, sharedMeeting, coverageGaps, removeSavedSchedule, restoreDeskShifts, savedRows, shiftHours, type Project, type ProjectUpdate, type SavedSchedule } from '../project'
import type { Route } from '../routes'
import { scheduleFileName, shiftListCsv, weekGridCsv } from '../scheduleCsv'
import { colorSlots } from '../people'
import { RestoreDeskButton } from './EditPage'
import { ScheduleShifts } from './ScheduleShifts'
import { Callout } from './ui/Callout'
import { Card } from './ui/Card'
import { ConfirmDialog } from './ui/ConfirmDialog'
import { Icon } from './ui/Icon'
import { Menu } from './ui/Menu'

const score = (x: number) => String(Number(x.toFixed(2)))

const savedOn = (iso: string) => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

interface SchedulePanelProps {
  project: Project
  update: ProjectUpdate
  navigate: (route: Route) => void
}

/** The end of the steps: the chosen weekly schedule, off-desk hours included, and ways to get it out. */
export function SchedulePanel({ project, update, navigate }: SchedulePanelProps) {
  const [removing, setRemoving] = useState(false)
  const saved = project.saved

  if (!saved) {
    return (
      <Card title="No schedule saved yet" description="Generate schedules, then choose “Use this schedule” on the one you want.">
        <div className="row">
          <button type="button" className="btn btn--primary" onClick={() => navigate({ page: 'generate' })}>
            <Icon name="play" size={14} /> Go to Generate
          </button>
        </div>
      </Card>
    )
  }

  const download = (kind: 'grid' | 'shifts') =>
    downloadFile(scheduleFileName(project.name, kind), kind === 'grid' ? weekGridCsv(saved, project) : shiftListCsv(saved, project), 'text/csv;charset=utf-8')

  const gaps = coverageGaps(project, saved)

  return (
    <div className="stack">
      {gaps.length > 0 && (
        <Callout
          tone="warning"
          title="Some desk hours aren't covered"
          actions={<button type="button" className="btn btn--sm" onClick={() => navigate({ page: 'edit' })}>Fix on Edit</button>}
        >
          <p className="hint">
            {gaps.map((g) => `${DAY_NAMES[g.day]} ${fmtHourRange(g.startHour, g.endHour)}`).join(', ')} {gaps.length === 1 ? 'has' : 'have'} fewer
            people at the desk than Coverage asks for.
          </p>
        </Callout>
      )}
      <Card
        title="Weekly schedule"
        description={`Saved ${savedOn(saved.savedAt)} · ${saved.edited ? 'desk shifts edited by hand' : `score ${score(saved.score)}`} · ${shiftHours(saved.shifts)}h at the desk, ${shiftHours(saved.offDesk)}h off desk. The same every week.`}
        actions={
          <Menu
            label="Download the schedule as CSV"
            trigger={
              <>
                <Icon name="download" size={14} /> Download CSV <Icon name="chevronDown" size={14} />
              </>
            }
            triggerClassName="btn btn--primary"
            entries={[
              { label: 'Week grid (one row per person)', icon: 'calendar', onSelect: () => download('grid') },
              { label: 'Shift list (one row per shift)', icon: 'clipboard', onSelect: () => download('shifts') },
            ]}
          />
        }
      >
        <SavedShifts project={project} saved={saved} />
        <div className="row">
          <span className="hint">Want a different one?</span>
          <button type="button" className="btn btn--sm" onClick={() => navigate({ page: 'generate' })}>Generate again</button>
          <button type="button" className="btn btn--sm" onClick={() => navigate({ page: 'edit' })}>Edit schedule</button>
          {canRestoreDeskShifts(saved) && <RestoreDeskButton saved={saved} onRestore={() => update(restoreDeskShifts)} />}
          <span className="spacer" />
          <button type="button" className="btn btn--ghost btn--sm btn--danger" onClick={() => setRemoving(true)}>
            <Icon name="trash" size={14} /> Remove
          </button>
        </div>
      </Card>


      <ConfirmDialog
        open={removing}
        title="Remove the saved schedule?"
        confirmLabel="Remove"
        onConfirm={() => {
          update(removeSavedSchedule)
          setRemoving(false)
        }}
        onCancel={() => setRemoving(false)}
      >
        <p className="hint">The saved schedule and its off-desk hours will be deleted. You can undo this straight after.</p>
      </ConfirmDialog>
    </div>
  )
}

function SavedShifts({ project, saved }: { project: Project; saved: SavedSchedule }) {
  const slots = colorSlots(project, saved.team.map((m) => m.employeeId))
  return (
    <ScheduleShifts
      dayLabels={DAY_NAMES}
      rows={savedRows(saved, project).map((row, i) => ({
        key: row.employeeId,
        name: row.employeeName,
        hours: row.hours,
        target: row.targetWeeklyHours,
        slot: slots[i],
        blocks: [...row.shifts.map(blockOf), ...row.offDesk.map((s) => ({ ...blockOf(s), offDesk: true }))],
      }))}
      meeting={sharedMeeting(project, saved.team.map((m) => ({ id: m.employeeId, name: m.employeeName })))}
      days={coveredDays(project)}
    />
  )
}
