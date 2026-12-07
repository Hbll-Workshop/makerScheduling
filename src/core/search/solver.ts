import { validateProblem } from '../config'
import { buildProblemContext, coverageCap } from '../patterns'
import { formatReport, TopKSchedules, type SearchReport, type StopReason } from '../report'
import { defaultRules } from '../rules/builtins'
import { makeRng } from '../random'
import { compileRules, scoreBound, scoreComplete } from '../rules/registry'
import type { Rule } from '../rules/types'
import { applyPattern, createState, isComplete, undoPattern, type SearchState } from '../state'
import {
  countBits,
  DAYS_PER_WEEK,
  HOURS_PER_DAY,
  type Employee,
  type ProblemContext,
  type ScheduleConfig,
  type Schedule,
  type ShiftBlock,
} from '../types'
import { buildSlotOrder, buildValueOrder, type SlotOrdering } from './ordering'

/** How often to consult the clock. Checking every node would cost more than the search. */
const TIME_CHECK_INTERVAL = 4096

export interface SolveOptions {
  /** Keep schedules scoring at or above this. Default 0. */
  threshold?: number
  /** Rules to score with. Default {@link defaultRules}. */
  rules?: Rule[]
  /** Maximum schedules retained. Default 100. */
  maxResults?: number
  /** Node budget. `Infinity` runs until genuinely exhausted. Default 5,000,000. */
  maxNodes?: number
  /** Wall-clock budget in ms. `Infinity` for no limit. Default 30,000. */
  maxMillis?: number
  /**
   * Stop once this many ms pass without a new schedule entering the results (counted from the
   * first one found, so a search still looking for any schedule is never cut short). `Infinity`
   * to never stop for this. Default `Infinity`.
   */
  stallMillis?: number
  /**
   * Once `maxResults` schedules are held, raise the effective pruning floor to the weakest
   * one retained. Dramatically faster, but it changes what "complete" proves: the top-K set
   * rather than *every* schedule above the threshold. Off by default.
   */
  tightenToBest?: boolean
  /**
   * Assert at every leaf that the pruning bound equals the exact score. Catches a rule whose
   * `lowerBound` disagrees with its `final`. Slow; intended for tests and debugging.
   */
  assertBoundsExact?: boolean
  /** Slot decision order. See {@link buildSlotOrder}. Default `'day-major'`. */
  ordering?: SlotOrdering
  /**
   * Non-zero randomises the slot and candidate orders (reproducibly, per seed). Order never
   * changes which schedules exist, only which are reached first. Default 0: the standard order.
   */
  seed?: number
  signal?: AbortSignal
  /**
   * Called periodically while the search runs. The search is synchronous, so this is the only
   * way a caller (e.g. a Web Worker relaying to a UI) can observe it before it returns.
   */
  onProgress?: (progress: SearchProgress) => void
  /** Minimum ms between `onProgress` calls. Default 250. */
  progressIntervalMs?: number
}

export interface SearchProgress {
  nodesExplored: number
  schedulesFound: number
  /** Best score found so far, or `null` before the first qualifying schedule. */
  bestScore: number | null
  maxDepthReached: number
  slotCount: number
  elapsedMs: number
  /** Which search pass is running, from 1. Above 1 only with restarts. */
  pass: number
}

export interface SolveResult {
  schedules: Schedule[]
  report: SearchReport
  ctx: ProblemContext
}

/**
 * Enumerates schedules by branch-and-bound over per-(employee, day) shift patterns.
 *
 * Four prunes, in increasing order of subtlety:
 *
 *  1. **Weekly hours** — assigning this pattern would break a hard `maxWeeklyHours` cap.
 *  2. **Over-staffing** — the pattern works an hour that already has everyone it needs. Coverage
 *     is a cap as well as a minimum: every hour finishes with exactly the headcount it asks for.
 *  3. **Coverage reachability** — some hour can no longer reach its minimum headcount from the
 *     employees still undecided. Always valid; needs no reasoning about scores.
 *  4. **Score bound** — no completion of this branch can reach the threshold. Valid because
 *     rules only subtract, so the node's score is a ceiling for everything beneath it.
 */
export function solve(
  employees: Employee[],
  config: ScheduleConfig,
  options: SolveOptions = {},
): SolveResult {
  validateProblem(employees, config)
  const ctx = buildProblemContext(employees, config)
  const results = new TopKSchedules(options.maxResults ?? 100)
  const report = searchOnce(ctx, options, results)
  return { schedules: results.drain(), report, ctx }
}

/**
 * One depth-first pass over `ctx`, offering schedules to `results`. With `tightenToBest`, the
 * pruning floor starts at whatever `results` already holds, which is how restart passes inherit
 * the best schedules earlier passes found.
 */
function searchOnce(ctx: ProblemContext, options: SolveOptions, results: TopKSchedules): SearchReport {
  const {
    threshold = 0,
    rules = defaultRules(),
    maxNodes = 5_000_000,
    maxMillis = 30_000,
    stallMillis = Infinity,
    tightenToBest = false,
    assertBoundsExact = false,
    ordering = 'day-major',
    seed = 0,
    signal,
    onProgress,
    progressIntervalMs = 250,
  } = options

  const rng = seed ? makeRng(seed) : undefined
  const ruleSet = compileRules(rules, ctx, threshold)
  const order = buildSlotOrder(ctx, ordering, rng)
  const valueOrder = buildValueOrder(ctx, ruleSet, rng)
  const state = createState(ctx, order, ruleSet.localPenaltyTable)
  const cap = coverageCap(ctx.config)

  // Reusable per-depth buffers for the coverage-aware candidate ranking, so ordering
  // candidates at every node costs no allocation.
  let widestSlot = 0
  for (const list of ctx.patterns) widestSlot = Math.max(widestSlot, list.length)
  const scratch: Int32Array[] = Array.from(
    { length: order.length },
    () => new Int32Array(widestSlot),
  )

  let nodesExplored = 0
  let maxDepthReached = 0
  let prunedByCoverage = 0
  let prunedByScore = 0
  let prunedByHours = 0
  let schedulesFound = 0
  let bestScore: number | null = null
  let stopReason: StopReason = 'exhausted'
  let stopped = false

  const startedAt = Date.now()
  let lastProgressAt = startedAt

  const reportProgress = (now: number): void => {
    lastProgressAt = now
    onProgress!({
      nodesExplored,
      schedulesFound,
      bestScore,
      maxDepthReached,
      slotCount: order.length,
      elapsedMs: now - startedAt,
      pass: 1,
    })
  }

  const effectiveThreshold = (): number =>
    tightenToBest ? Math.max(threshold, nextAbove(results.worstKeptScore)) : threshold

  const budgetExhausted = (): boolean => {
    if (nodesExplored >= maxNodes) {
      stopReason = 'nodeBudget'
      return true
    }
    if (nodesExplored % TIME_CHECK_INTERVAL === 0) {
      const now = Date.now()
      if (now - startedAt >= maxMillis) {
        stopReason = 'timeBudget'
        return true
      }
      if (results.lastImprovedAt !== null && now - results.lastImprovedAt >= stallMillis) {
        stopReason = 'stalled'
        return true
      }
      if (onProgress && now - lastProgressAt >= progressIntervalMs) reportProgress(now)
    }
    if (signal?.aborted) {
      stopReason = 'aborted'
      return true
    }
    return false
  }

  const recordLeaf = (): void => {
    const { score, penalties } = scoreComplete(state.patternAt, ruleSet, ctx)

    if (assertBoundsExact) {
      const bound = scoreBound(state, ruleSet, ctx)
      if (Math.abs(bound - score) > 1e-9) {
        throw new Error(
          `Bound/score mismatch at a complete schedule: bound ${bound}, exact ${score}. ` +
            `A rule's lowerBound disagrees with its final — pruning is unsound.`,
        )
      }
    }

    if (score < threshold) return
    schedulesFound++
    if (bestScore === null || score > bestScore) bestScore = score
    results.offer(materialiseSchedule(state.patternAt, score, penalties, ctx))
  }

  const descend = (): void => {
    if (stopped) return
    if (isComplete(state)) {
      recordLeaf()
      return
    }

    const slot = order[state.depth]
    const employee = Math.floor(slot / DAYS_PER_WEEK)
    const maxWeekly = ctx.employees[employee].maxWeeklyHours
    const patterns = ctx.patterns[slot]
    const room = roomMask(state, slot, cap)
    const short = cap === ctx.config.minCoverage ? room : roomMask(state, slot, ctx.config.minCoverage)
    const candidates = rankCandidates(state, slot, short, valueOrder[slot], scratch[state.depth])

    for (let i = 0; i < candidates.length; i++) {
      if (stopped) return
      const patternIndex = candidates[i]

      if (state.employeeHours[employee] + patterns[patternIndex].hours > maxWeekly) {
        prunedByHours++
        continue
      }
      if ((patterns[patternIndex].mask & ~room) !== 0) {
        prunedByCoverage++
        continue
      }

      applyPattern(state, patternIndex)
      nodesExplored++
      if (state.depth > maxDepthReached) maxDepthReached = state.depth

      if (budgetExhausted()) {
        stopped = true
        undoPattern(state)
        return
      }

      if (state.negativeSlack > 0) {
        prunedByCoverage++
      } else if (scoreBound(state, ruleSet, ctx) < effectiveThreshold()) {
        prunedByScore++
      } else {
        descend()
      }

      undoPattern(state)
    }
  }

  descend()
  if (onProgress) reportProgress(Date.now())

  let patternCount = 0
  for (const list of ctx.patterns) patternCount += list.length

  const report: SearchReport = {
    complete: !stopped,
    provenScope: tightenToBest ? 'top-k' : 'all-above-threshold',
    stopReason,
    threshold,
    nodesExplored,
    maxDepthReached,
    slotCount: order.length,
    prunedByCoverage,
    prunedByScore,
    prunedByHours,
    schedulesFound,
    schedulesKept: results.size,
    schedulesDropped: results.droppedCount,
    elapsedMs: Date.now() - startedAt,
    patternCount,
    passes: 1,
  }

  return report
}

/** Shortest pass worth starting: below this, setup dominates and a pass reaches nothing new. */
const MIN_PASS_MS = 250
/** Share of the time the first, standard-order pass gets. */
const FIRST_PASS_SHARE = 0.3
/** The second pass's share; each later pass gets twice the one before. */
const SECOND_PASS_SHARE = 1 / 16

/**
 * The best schedules found by several search passes in turn, each starting from different early
 * decisions.
 *
 * A single depth-first search is stuck with its first choices (say, Monday's shifts for the first
 * few people) until it has exhausted everything beneath them, which on a real roster takes far
 * longer than any time limit. Better schedules that need a different start are never reached.
 * Restarting with a shuffled decision order samples many starts instead.
 *
 * The first pass uses the standard order, the strongest single heuristic, and gets 30% of the
 * time. Later passes are mildly randomised and start at a sixteenth of the time, each getting twice
 * the one before, so a pass that could finish the whole search eventually has the time to; the
 * last takes whatever remains. On randomly generated makerspace-style rosters this beat a single
 * search of the same length on most rosters, sometimes by a wide margin; stronger randomisation
 * (shuffled days, heavier noise) and a shorter first pass both did worse than a single search. All passes share one pool of results, so
 * each starts already pruning against the best found so far, and a schedule found twice is kept
 * once.
 *
 * With `stallMillis`, the stall clock runs across passes: a pass that adds nothing doesn't reset it.
 *
 * Optimising only: always tightens to the best (`tightenToBest`). If any pass runs to the end,
 * the best `maxResults` are proven, exactly as for a single complete search, since a complete pass
 * proves it whatever order it searched in, and the search stops there.
 */
export function solveWithRestarts(
  employees: Employee[],
  config: ScheduleConfig,
  options: Omit<SolveOptions, 'tightenToBest' | 'seed'> = {},
): SolveResult {
  const { maxResults = 100, maxMillis = 30_000, maxNodes = 5_000_000, onProgress, ...rest } = options
  validateProblem(employees, config)
  const ctx = buildProblemContext(employees, config)
  const results = new TopKSchedules(maxResults)

  const startedAt = Date.now()
  const deadline = startedAt + maxMillis
  let slice = maxMillis === Infinity ? Infinity : Math.max(MIN_PASS_MS, maxMillis * FIRST_PASS_SHARE)
  const reports: SearchReport[] = []
  let nodes = 0
  let found = 0
  let best: number | null = null
  let deepest = 0

  for (let pass = 1; ; pass++) {
    const remaining = deadline - Date.now()
    const nodesLeft = maxNodes - nodes
    if (pass > 1 && (remaining < MIN_PASS_MS || nodesLeft <= 0)) break
    // When what would be left after this pass is less than the next (doubled) pass needs, take it all.
    const budget = pass === 1 ? slice : remaining - slice < slice * 2 ? remaining : slice

    const report = searchOnce(
      ctx,
      {
        ...rest,
        maxMillis: Math.max(0, budget),
        maxNodes: nodesLeft,
        tightenToBest: true,
        seed: pass - 1,
        onProgress:
          onProgress &&
          ((p) =>
            onProgress({
              ...p,
              nodesExplored: nodes + p.nodesExplored,
              schedulesFound: found + p.schedulesFound,
              bestScore: best === null ? p.bestScore : p.bestScore === null ? best : Math.max(best, p.bestScore),
              maxDepthReached: Math.max(deepest, p.maxDepthReached),
              elapsedMs: Date.now() - startedAt,
              pass,
            })),
      },
      results,
    )
    reports.push(report)
    nodes += report.nodesExplored
    found += report.schedulesFound
    deepest = Math.max(deepest, report.maxDepthReached)
    const kept = results.drain()[0]
    if (kept) best = kept.score

    if (report.complete || report.stopReason !== 'timeBudget') break
    slice = pass === 1 ? Math.max(MIN_PASS_MS, maxMillis * SECOND_PASS_SHARE) : slice * 2
  }

  const last = reports[reports.length - 1]
  const sum = (key: 'prunedByCoverage' | 'prunedByScore' | 'prunedByHours') => reports.reduce((total, r) => total + r[key], 0)
  const report: SearchReport = {
    ...last,
    provenScope: 'top-k',
    nodesExplored: nodes,
    maxDepthReached: deepest,
    prunedByCoverage: sum('prunedByCoverage'),
    prunedByScore: sum('prunedByScore'),
    prunedByHours: sum('prunedByHours'),
    schedulesFound: found,
    schedulesKept: results.size,
    schedulesDropped: results.droppedCount,
    elapsedMs: Date.now() - startedAt,
    passes: reports.length,
  }
  return { schedules: results.drain(), report, ctx }
}

export interface Calibration {
  /** Best score actually reached, or `null` if no complete schedule was found in budget. */
  bestScore: number | null
  /** A threshold that admits the best schedules found. `null` when `bestScore` is `null`. */
  suggestedThreshold: number | null
  report: SearchReport
}

/**
 * Finds the best score actually achievable, to calibrate a threshold against.
 *
 * Worth doing because scores are `100 - (total penalty)`, and penalties are absolute counts:
 * one non-preferred hour costs the same whether the roster is 3 people or 30. A large week
 * therefore accumulates far more penalty and scores well below 100 even when the schedule is
 * good. There is no universal "good score" — the achievable range depends on the roster, the
 * coverage demand, and the weights, so measure it rather than guessing.
 *
 * Runs with the incumbent-tightening search, which optimises hard instead of enumerating.
 */
export function calibrate(
  employees: Employee[],
  config: ScheduleConfig,
  options: Omit<SolveOptions, 'threshold' | 'tightenToBest' | 'maxResults'> = {},
): Calibration {
  const { schedules, report } = solveWithRestarts(employees, config, {
    ...options,
    threshold: -Infinity,
    maxResults: 1,
  })
  if (schedules.length === 0) return { bestScore: null, suggestedThreshold: null, report }
  const bestScore = schedules[0].score
  // A little headroom below the best, so the threshold admits a band of good schedules
  // rather than only the single optimum.
  const headroom = Math.max(5, Math.abs(bestScore) * 0.1)
  return {
    bestScore,
    suggestedThreshold: Math.round(bestScore - headroom),
    report,
  }
}

/** Gain buckets are hour counts, so 0..24 inclusive. */
const GAIN_BUCKETS = HOURS_PER_DAY + 1
const bucketCounts = new Int32Array(GAIN_BUCKETS)
const bucketOffsets = new Int32Array(GAIN_BUCKETS)
const candidateGain = new Int32Array(1024)

/**
 * Hours on this slot's day whose headcount is still below `limit`. With the headcount cap, these
 * are the only hours anyone may be added to; with `minCoverage`, the hours still understaffed.
 */
function roomMask(state: SearchState, slot: number, limit: Uint8Array): number {
  const dayBase = (slot % DAYS_PER_WEEK) * HOURS_PER_DAY
  let mask = 0
  for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
    const idx = dayBase + hour
    if (state.coverage[idx] < limit[idx]) mask |= 1 << hour
  }
  return mask
}

/**
 * Orders this slot's candidate patterns by how many still-understaffed hours they would fill,
 * most first, falling back to the static cheapest-penalty order within each tier.
 *
 * Without this the search tries the empty "day off" pattern first everywhere, because it is
 * always the cheapest — and then spends millions of nodes backtracking out of rosters that
 * were never going to meet coverage. Diving toward feasibility first is what lets a realistic
 * problem reach a complete schedule at all.
 *
 * Bucketed by gain rather than sorted (gains are small integers), so this is O(patterns) and
 * writes into a caller-owned per-depth buffer — no allocation per node.
 */
function rankCandidates(
  state: SearchState,
  slot: number,
  deficitMask: number,
  staticOrder: Int32Array,
  out: Int32Array,
): Int32Array {
  // Nothing left to cover today: the static cheapest-first order is already what we want.
  if (deficitMask === 0) return staticOrder

  const patterns = state.ctx.patterns[slot]
  const n = staticOrder.length
  const gains = n <= candidateGain.length ? candidateGain : new Int32Array(n)

  bucketCounts.fill(0)
  for (let i = 0; i < n; i++) {
    const gain = countBits(patterns[staticOrder[i]].mask & deficitMask)
    gains[i] = gain
    bucketCounts[gain]++
  }

  // Descending gain: bucket g starts after every bucket above it.
  bucketOffsets[GAIN_BUCKETS - 1] = 0
  for (let g = GAIN_BUCKETS - 2; g >= 0; g--) {
    bucketOffsets[g] = bucketOffsets[g + 1] + bucketCounts[g + 1]
  }
  for (let i = 0; i < n; i++) out[bucketOffsets[gains[i]]++] = staticOrder[i]

  return out.subarray(0, n)
}

/**
 * Smallest score strictly better than `score`, used when `tightenToBest` raises the floor.
 * Scores are weighted sums of integer penalty counts, so nudging by a small epsilon is enough
 * to exclude ties without risking the exclusion of a genuinely better schedule.
 */
function nextAbove(score: number): number {
  return score === -Infinity ? -Infinity : score + 1e-9
}

function materialiseSchedule(
  patternAt: Int32Array,
  score: number,
  penalties: Record<string, number>,
  ctx: ProblemContext,
): Schedule {
  const employeeCount = ctx.employees.length
  const blocks: ShiftBlock[][] = []
  const hoursPerEmployee: number[] = []

  for (let e = 0; e < employeeCount; e++) {
    const own: ShiftBlock[] = []
    let hours = 0
    for (let day = 0; day < DAYS_PER_WEEK; day++) {
      const slot = e * DAYS_PER_WEEK + day
      const pattern = ctx.patterns[slot][patternAt[slot]]
      own.push(...pattern.blocks)
      hours += pattern.hours
    }
    blocks.push(own)
    hoursPerEmployee.push(hours)
  }

  return {
    patternIndices: Int32Array.from(patternAt),
    blocks,
    hoursPerEmployee,
    score,
    penalties,
  }
}

export { formatReport }
