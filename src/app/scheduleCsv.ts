import { fmtHourRange } from '../core/config'
import { DAY_NAMES, HOURS_PER_DAY } from '../core/types'
import { savedRows, type Project, type SavedSchedule } from './project'

/**
 * CSV exports of a saved schedule, for spreadsheets.
 *
 * RFC 4180 quoting and CRLF line endings, with a byte-order mark so Excel reads the file as
 * UTF-8 (names with accents otherwise turn to mojibake). Time ranges use a plain hyphen rather
 * than an en dash for the same reason.
 */

const BOM = '﻿'

function cell(value: string | number): string {
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function toCsv(rows: (string | number)[][]): string {
  return BOM + rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n'
}

const range = (startHour: number, endHour: number) => fmtHourRange(startHour, endHour).replace('–', '-')

/** 24-hour `HH:MM`; the end of the day is written `00:00`. */
const clock = (hour: number) => `${String(hour % HOURS_PER_DAY).padStart(2, '0')}:00`

type ProjectMeeting = Pick<Project, 'meetingSlots' | 'employees'>

/**
 * One row per person, one column per weekday: what gets printed and put up. Off-desk shifts and the
 * team meeting are marked; the meeting-hours column appears only when the project has a meeting.
 */
export function weekGridCsv(saved: SavedSchedule, project?: ProjectMeeting): string {
  const hasMeeting = (project?.meetingSlots.length ?? 0) > 0
  const header = ['Employee', ...DAY_NAMES, 'Desk hours', 'Off-desk hours', ...(hasMeeting ? ['Meeting hours'] : []), 'Total hours']
  const rows = savedRows(saved, project).map((row) => [
    row.employeeName,
    ...DAY_NAMES.map((_, day) =>
      [
        ...row.shifts.filter((s) => s.day === day).map((s) => ({ s, note: '' })),
        ...row.offDesk.filter((s) => s.day === day).map((s) => ({ s, note: ' (off desk)' })),
        ...row.meeting.filter((s) => s.day === day).map((s) => ({ s, note: ' (team meeting)' })),
      ]
        .sort((a, b) => a.s.startHour - b.s.startHour)
        .map(({ s, note }) => range(s.startHour, s.endHour) + note)
        .join('; '),
    ),
    row.deskHours,
    row.offDeskHours,
    ...(hasMeeting ? [row.meetingHours] : []),
    row.hours,
  ])
  return toCsv([header, ...rows])
}

/** One row per shift, desk, off-desk and team meeting, sorted by day then start time: easy to filter, sort and total. */
export function shiftListCsv(saved: SavedSchedule, project?: ProjectMeeting): string {
  const header = ['Employee', 'Day', 'Start', 'End', 'Hours', 'Type']
  const all = [
    ...saved.shifts.map((s) => ({ s, type: 'Desk' })),
    ...saved.offDesk.map((s) => ({ s, type: 'Off desk' })),
    ...savedRows(saved, project).flatMap((row) => row.meeting.map((s) => ({ s, type: 'Team meeting' }))),
  ].sort((a, b) => a.s.day - b.s.day || a.s.startHour - b.s.startHour || a.s.employeeName.localeCompare(b.s.employeeName))
  const rows = all.map(({ s, type }) => [
    s.employeeName,
    DAY_NAMES[s.day],
    clock(s.startHour),
    clock(s.endHour),
    s.endHour - s.startHour,
    type,
  ])
  return toCsv([header, ...rows])
}

/** `small-cafe-schedule.csv` */
export function scheduleFileName(projectName: string, kind: 'grid' | 'shifts'): string {
  const base = projectName.trim().replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'schedule'
  return `${base}-${kind === 'grid' ? 'schedule' : 'shifts'}.csv`
}
