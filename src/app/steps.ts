import { projectProblems, stillWantingHours, workingEmployees, type Project } from './project'

export type StepId = 'employees' | 'coverage' | 'generate' | 'off-desk' | 'schedule'

export const STEPS: { id: StepId; label: string }[] = [
  { id: 'employees', label: 'Employees' },
  { id: 'coverage', label: 'Coverage' },
  { id: 'generate', label: 'Generate' },
  { id: 'off-desk', label: 'Off-desk' },
  { id: 'schedule', label: 'Schedule' },
]

/** `done` earns a check mark; `attention` flags something that blocks generating. */
export type StepState = 'done' | 'todo' | 'attention'

/**
 * How far along each step is. `freshResults` says whether the solver has
 * results built from the project as it stands now.
 */
export function stepStates(project: Project, freshResults: boolean, problems = projectProblems(project)): Record<StepId, StepState> {
  return {
    employees: workingEmployees(project).length > 0 ? 'done' : 'todo',
    coverage: project.minCoverage.some((n) => n > 0) ? 'done' : 'todo',
    generate: problems.length > 0 ? 'attention' : freshResults ? 'done' : 'todo',
    // Done once nobody on the saved schedule is still below their weekly target.
    'off-desk': project.saved && stillWantingHours(project.saved).length === 0 ? 'done' : 'todo',
    schedule: project.saved ? 'done' : 'todo',
  }
}
