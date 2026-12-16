# Schedule Maker

Builds work shift schedules by searching the space of valid rosters, scoring each against
admin-defined rules, and keeping only those above a threshold — abandoning any branch that
provably cannot reach it.

**Status:** solver core, test suite, and a browser UI for editing a roster and building
schedules.

```bash
npm install
npm run dev        # the app, at http://localhost:5173
npm test
npm run solve -- src/fixtures/small-cafe.json   # the same solver from the command line
```

## Using the app

The app builds one weekly schedule, which repeats unchanged for as long as you use it. There are
no dates: a project is one week's pattern and the schedule chosen for it. To plan a different
term, make or duplicate a project from the project switcher.

The app is five steps, shown in the sidebar. Each page has its own address (`#/employees`,
`#/coverage`, …), so the browser's Back button and bookmarks work. **Back** / **Next** at the
foot of each step move along, and a step gets a check mark once it's done.

1. **Employees** — tick who's on the schedule; unticking keeps someone on the team without
   scheduling them. New hires start ticked. **New employee** adds someone; **Open** goes to a
   person's own page, which has two tabs:
   - **Details** — name, target and maximum weekly hours, on the schedule or not, duplicate, delete.
   - **Availability** — paint their week as preferred, not preferred, or unavailable.

   Each person has their own colour throughout the app: 24 distinct colours, repeating with a
   stripe only past the 24th person.
2. **Coverage** — how many people you need each hour. Pick a number and drag
   across the grid; **Closed** (0) marks hours nobody is needed. The number is exact: schedules
   never put more people on an hour than it asks for. Opening hours follow from it: each
   day opens at its first hour needing someone and closes after its last.
3. **Generate** — one click finds the best few schedules (10 by default), with a **Search time**
   of Quick, Normal or Thorough. The search stops early once 25 seconds pass without a better
   schedule turning up (changeable, or off, under **Advanced**). Pick an option to see its shifts, where its points went, and
   staffing by hour, then choose **Use this schedule**. Shifts show as a **Timeline** (hours
   across the top, one bar per shift in that person's colour) or as a **Table** of people by day. Under **Advanced**, the original mode keeps
   every schedule above a minimum score, with **Find achievable score** to pick that minimum.
4. **Edit** — change the chosen schedule by hand, painting each person's week the same way as
   availability: desk hours, off-desk hours, or erase. See [Editing the schedule](#editing-the-schedule).
5. **Schedule** — the saved weekly schedule, off-desk hours included, and **Download CSV** (a week
   grid with one row per person and a column per weekday, or a shift list with one row per shift).

**Settings** (the gear in the top bar) holds what's set once and rarely touched: **Shift rules**
(shift lengths, daily hours, split shifts) and **Priorities** (each thing to avoid at Off, Low,
Normal or High, which are multiples of the rule's default weight; **Show exact weights** reveals
the numbers).

**The routine** is therefore: Employees (who's in, their availability) → Coverage → Generate →
Use this schedule → Edit → Download CSV. Come back when the team or the hours change.

Everything autosaves in the browser (`localStorage`), including the saved schedule. **Undo** and
**Redo** sit in the top bar (Ctrl/Cmd+Z, Shift+Ctrl/Cmd+Z); a paint stroke undoes in one step.
The sun/moon button beside the gear switches between light and dark; until it's used, the app
follows the device. The **Project** menu starts a new project, loads an example, and handles
files: **Save backup file** writes the whole project including the saved schedule, **Open backup file** reads that or
a scenario file, and **Export for command line** writes the scenario format the CLI reads.

The solver runs in a Web Worker, so the page stays responsive during a long search. **Stop**
terminates the worker, and whatever that run had found is discarded: a synchronous search can't
be asked to stop politely. To end early and keep results, choose a shorter search time instead.

## Desktop app (Windows)

The same app also ships as an installable Windows program: an Electron window around the built
web app, with nothing added or changed inside it.

```bash
npm run app        # build, then open it as a desktop window on this machine
npm run dist:win   # build release/Schedule-Maker-Setup-<version>.exe
```

`dist:win` runs on Windows, or on Linux/macOS with Wine installed. The installer needs no admin
rights: it installs for the current user and adds Start menu and desktop shortcuts. It isn't
code-signed, so Windows SmartScreen warns on first run ("More info" → "Run anyway").

The installed app keeps its own autosave, separate from any browser's. To move a project across,
use **Save backup file** in one and **Open backup file** in the other.

The icon is `build/icon.svg`; `icon.png` and `icon.ico` are rendered from it.

## Hosting (Cloudflare Pages)

The web app is static files, so it's hosted on Cloudflare Pages straight from `dist/`, with
Cloudflare Access in front so only approved people can open it. Routing uses URL hashes, so no
server rewrite rules are needed.

**Deploy** (from whichever machine owns the Cloudflare account):

```bash
npm install
npx wrangler login   # once per machine; opens a browser, click Allow
npm run deploy       # build, then upload dist/ to the "schedule-maker" Pages project
```

The first deploy creates the project (set its production branch to `main` when asked), live at
`https://schedule-maker-6de.pages.dev`. Each later
deploy is the same `npm run deploy`, straight from that machine to Cloudflare.

**Automatic deploys.** `.github/workflows/deploy.yml` runs the tests and the build on every push
and pull request, and on a push to `main` that passes, runs the same `npm run deploy` from GitHub.
A failing test stops the deploy. It can also be started by hand from the repo's **Actions** tab
(**Test and deploy → Run workflow**). One-time setup, in the GitHub repo's **Settings → Secrets and
variables → Actions**, add:

- `CLOUDFLARE_API_TOKEN` — create one in the Cloudflare dashboard under **My Profile → API Tokens →
  Create Token → Custom token**, with the permission **Account → Cloudflare Pages → Edit**.
- `CLOUDFLARE_ACCOUNT_ID` — on the dashboard's account home page (or **Workers & Pages** →
  right-hand sidebar).

Until both secrets are set, the deploy job fails while testing still works. Deploying by hand with
`npm run deploy` keeps working alongside it.

**Restrict access** right after the first deploy — until then the site is public. In the
Cloudflare dashboard:

1. **Zero Trust** → choose a team name and the **Free** plan (up to 50 users).
2. **Access → Applications → Add an application → Self-hosted**.
3. Add two hostnames: `schedule-maker-6de.pages.dev` and `*.schedule-maker-6de.pages.dev` (the second
   covers each deploy's preview URL).
4. Add an **Allow** policy. **Emails** (a one-time code by email, then remembered for the
   session length you set) is the robust choice; **IP ranges** works only if the computers'
   public IPs never change.
5. Open the site in a private window and check it asks you to sign in.

## Syncing between computers

On the hosted site, projects are shared: every computer that gets past Cloudflare Access sees the
same project list, and edits reach the other computers when they open the site or come back to its
tab (and every minute while it's open). Each browser still autosaves to `localStorage` first, so
the app keeps working offline and catches up once it's back. The sidebar says **Synced**,
**Syncing…**, **Offline · saved here**, **Signed out · reload** (the Access session expired) or
**Not syncing** (hover for the server's error).

How it works: `functions/api/[[path]].ts` is a Cloudflare Pages Function serving `/api/projects`
(logic in `src/server/api.ts`), backed by a D1 database (`migrations/`). Every save names the
version it started from. If another computer saved in between, the server refuses the save, and
the app asks whether to **Use the other version** or **Keep mine as a copy**. Nothing is
overwritten without a choice. Deleting a project deletes it on every computer. The Function also
checks each request's Cloudflare Access token, so the data stays private even if the Access
application is misconfigured.

The desktop app and `npm run dev` have no server, so they keep projects in that browser only
(the sidebar just says **Saved**). Use **Save backup file** / **Open backup file** to move a
project between them and the hosted site.

**One-time setup** (from the machine that deploys; `wrangler.toml` must be filled in before the
next deploy, or the deploy fails):

1. `npx wrangler d1 create schedule-maker`, then paste the `database_id` it prints into
   `wrangler.toml`.
2. `npm run db:migrate` to create the table.
3. In **Zero Trust → Access → Applications**, open the app and copy its **Application Audience
   (AUD) Tag** into `ACCESS_AUD` in `wrangler.toml`. Put your team domain (**Settings → Custom
   Pages**, e.g. `myteam.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`.
4. If deploying from GitHub Actions, edit the `CLOUDFLARE_API_TOKEN` token to also allow
   **Account → D1 → Edit**.
5. Commit and deploy. Each browser uploads the projects it already has on its first sync. A
   brand-new browser opens straight onto the shared projects instead of the example.

**Trying it locally:** `npm run dev:sync` builds the app and serves it with the Function and a
local D1 database at http://localhost:8788, with the Access check turned off. Opening it at
`localhost` and at `127.0.0.1` gives two separate "computers".

## Editing the schedule

There are two kinds of shift. **Desk** shifts are what Generate builds to meet coverage.
**Off-desk** shifts are paid hours away from the desk; they never count toward coverage. The
**Edit** step changes both by hand. (It used to be called Off-desk; old `#/off-desk` links open it.)

**Edit the schedule** works like the Availability tab: choose someone, pick a brush, then click or
drag across their week. A whole stroke undoes in one step, and hours that touch join into one shift.

- **Desk** adds desk hours, only where the desk is still short of what Coverage asks for: those
  free hours say **Needed**. Hours already fully staffed, needing nobody, or when the person is
  unavailable can't be painted, so nobody is ever over-staffed. To move desk hours from one person
  to another, erase them from the first, then paint them onto the second. Painting over someone's
  own off-desk hours turns them into desk hours.
- **Off-desk** adds off-desk hours, only in hours Coverage marks as needing someone and clear of
  desk shifts and unavailable hours.
- **Erase** takes away desk or off-desk hours. (An off-desk hour entered outside coverage before
  that rule can still be erased.) If erasing a desk hour leaves the desk short while someone else
  is working off desk then, their off-desk hour moves to the desk to cover it, so their total is
  unchanged. If several people are off desk then, whoever marked the hour preferred goes first. A
  note below the grid lists what moved.

The grid shows the person's desk shifts in their colour, off-desk hours as an outlined tint, free
hours in blue (striped orange if not preferred), unavailable hours in solid grey, and hours needing
no coverage faintly hatched. The line above it adds up their desk and off-desk hours against their
target, and warns if they're over their weekly maximum.

Any hour left with fewer people at the desk than Coverage asks for is listed below the grid, with
up to three people who could take it and an **Assign** button. A suggestion is someone on the team
who is available and not already working then, within their weekly maximum and the daily-hours
limit. People still below their weekly target come first, then those who marked all of those hours
preferred, then whoever can cover the most of the stretch. Whoever was just erased from those hours
isn't suggested back into them. Uncovered hours give the Edit step a warning mark and a warning on
the Schedule page. Once desk shifts are changed by hand, the Schedule page says so in place of the
solver's score.

**Undo desk changes** (in the painter's toolbar, on the uncovered-hours warning, and on the
Schedule page) puts every desk shift back as generated, in one step. Off-desk hours painted into
hours that had been erased are removed, since they'd now overlap a desk shift; the button's tooltip
says how many. Undo/Redo in the top bar still step back through changes one at a time.

**Still want hours** lists everyone whose desk and off-desk hours together are below their weekly
target, with **Edit their week** to open them in the painter. **Everyone's hours** lists each
person's desk hours and off-desk shifts, with × to remove an off-desk shift and **Clear all
off-desk**. The step gets its check mark once nobody is below target and no desk hours are uncovered.

Choosing a different schedule keeps the off-desk hours already entered, except any the new desk
shifts overlap. Off-desk shifts show dotted and hatched in the calendar and are marked in both CSVs
(the week grid adds desk, off-desk and total hour columns; the shift list adds a Type column).

---

## How it works

The admin defines **operating hours** and a **headcount per hour**, which is both a minimum and
a maximum: every hour is staffed with exactly that many people, never more. Employees have a
max weekly hours cap, a target weekly hours figure, and an availability grid labelling every
hour **preferred**, **not preferred**, or **unavailable**. The solver decides who works which
hours.

### Shift shapes are generated, not filtered

For each `(employee, day)` the solver enumerates every legal **day-pattern** up front:
contiguous blocks within the operating window and the employee's availability, respecting
`minShiftLength`, `maxShiftLength`, `maxDailyHours`, `maxBlocksPerDay` and — when split shifts
are enabled — `minGapBetweenBlocks`.

Because shape rules act as *generators*, an illegal shift is never constructed, so it never
needs rejecting. The search then chooses among patterns rather than among individual hours.

### The pruning contract

Everything rests on one invariant:

> **A node's score is an upper bound on every schedule beneath it.**

That is what licenses the core move — if a node already scores below the threshold, no
completion of it can qualify, so the entire subtree is discarded.

**Penalty-only scoring** is what buys the invariant. Every schedule starts at 100 and rules
only ever subtract, so the score can only fall as the search descends. The naive alternative is
unsound: with a `+5` reward in play, a node scoring 75 against a threshold of 80 might still
finish at 105, and pruning it would throw away the best schedule in the tree.

The subtlety is **end-state rules**. "Penalise hours below target" is not knowable mid-search,
so rules do not report a penalty — they report a **lower bound on their final penalty**, which
must be:

1. non-negative,
2. **monotone** — assigning another slot never lowers it,
3. exact once the schedule is complete.

Property (2) is load-bearing. A rule whose bound can dip makes the solver silently discard
qualifying schedules — no error, no crash, just a result set quietly missing entries. It is
enforced by tests, not by review (see [Verification](#verification)).

Two further prunes need no bounds reasoning at all and do most of the early work:

- **Coverage reachability** — an hour can no longer reach its minimum headcount from the
  employees still undecided.
- **Weekly hours** — the assignment would breach a hard `maxWeeklyHours` cap.
- **Over-staffing** — the shift works an hour that already has everyone it needs. Shifts that
  would work an hour needing nobody are dropped before the search starts.

### On "every possible combination"

For small rosters the search genuinely completes, and the result is provably every schedule at
or above the threshold. For a realistic one — 8 employees, a 75-hour week, split shifts — the
raw space runs to roughly `patterns^(employees × days)`, far beyond exhaustion. Pruning removes
the overwhelming majority; it may still not finish.

The design does not paper over this. The node/time budget is configurable (set it to `Infinity`
for a genuinely unbounded run), and **every report states whether the search was proven
exhaustive or cut short**:

```
✓ SEARCH COMPLETE — the pruned tree was explored exhaustively
  schedules        722 at or above threshold, 100 retained

⚠ SEARCH TRUNCATED — stopped on the node budget
  depth reached    56 of 56 slots
  ⚠ Better schedules may exist in the unexplored remainder.
```

Results are capped by a bounded top-K heap, because "everything above the threshold" can run to
millions of near-identical variants. Anything dropped by that cap is reported too — a capped
result set never masquerades as the complete one.

---

## Scores are absolute, so calibrate the threshold

Score is `100 − (total penalty)`, and penalties are **absolute counts**: one non-preferred hour
costs the same whether the roster is 3 people or 30. A larger week therefore accumulates far
more penalty and scores well below 100 even when the schedule is good. `small-cafe` peaks at
**69**; `medium-shop` reaches about **−10**. Neither number means anything on its own.

There is no universal "good score" — measure it:

```bash
npm run solve -- src/fixtures/medium-shop.json --calibrate
```

```
best score found   -10
suggested threshold -15
```

## Rules

All penalty-only, all weights admin-configurable. *Local* rules depend on a single
`(employee, day, pattern)` and are precomputed into a lookup table; *global* rules need to see
across slots and supply a monotone bound.

| Rule | Kind | Bound quality |
|---|---|---|
| `nonPreferredHour` | local | tight |
| `splitShift` | local | tight |
| `shortShift` | local | tight |
| `overTargetHours` | global | tight |
| `clopen` — close then open next morning | global | exact once both days decided |
| `consecutiveDays` | global | tightens as runs close |
| `underTargetHours` | global | weak early, tightens as capacity drains |
| `evenDistribution` — busiest vs. quietest | global | weak early, exact at completion |

Tight-bound rules drive most of the pruning; weak-bound rules are correct but contribute little
until deep in the tree.

**Hard constraints are never rules** and are never scored: coverage (exact headcount), `maxWeeklyHours`,
availability, pinned hours, shift-length bounds, gap bounds, `maxDailyHours`.

---

## CLI

```
npm run solve -- <scenario.json> [options]

  --threshold <n>    Keep schedules scoring at or above n
  --max-results <n>  Schedules to retain (default 100)
  --max-nodes <n>    Node budget; "none" for unlimited (default 5000000)
  --max-ms <n>       Time budget in ms; "none" for unlimited (default 30000)
  --tighten          Once full, raise the pruning floor to the best kept score. Much faster,
                     but proves only the top-K rather than every schedule above the threshold.
  --show <n>         Schedules to print (default 3)
  --calibrate        Report the best achievable score and suggest a threshold
```

Scenario files use hour ranges rather than 168-entry grids. Anything not listed is unavailable:

```json
{
  "threshold": 70,
  "config": {
    "operatingHours": { "Mon": [9, 15], "Tue": [9, 15] },
    "minCoverage": 1,
    "minShiftLength": 3,
    "maxShiftLength": 4,
    "allowSplitShifts": false
  },
  "employees": [
    {
      "id": "ana", "name": "Ana",
      "maxWeeklyHours": 12, "targetWeeklyHours": 8,
      "preferred": { "Mon": [[9, 15]], "Tue": [[9, 13]] },
      "notPreferred": { "Wed": [[9, 15]] }
    }
  ]
}
```

`minCoverage` also accepts per-day ranges: `{ "Mon": [[8, 11, 1], [11, 14, 3]] }`. Files from
earlier versions may carry `weekStart`, `timeOff` and `pins`; they're ignored.

---

## Verification

`npm test` — 211 tests. Three carry the correctness argument:

**`tests/solver.exhaustive.test.ts` — brute force vs. branch-and-bound.** On a fixture sized so
full enumeration is feasible, the answer is computed twice: once by naive exhaustion with no
pruning at all, once by the real solver. The two sets must be *identical*, across six rule
configurations and a range of thresholds. If any bound is ever too aggressive, this names the
schedules that were wrongly discarded. It repeats the check with the solver core's must-work
(pinned) hours and extra unavailable hours applied. Because pins work by narrowing the pattern
lists, it also enumerates the *unconstrained* roster, keeps only the schedules that visibly honour
them, and requires the same set.

**`tests/rules.monotonicity.test.ts` — property tests per rule.** Random root-to-leaf walks
assert non-negativity, monotonicity, and exactness at completion for every rule individually.
It also plants deliberately broken rules and requires that they *are* caught — including one
that proves a non-monotone bound really does make the solver lose valid schedules. A property
test that never fails is worthless, so the harness is tested against known-bad input.

**`tests/bounds.test.ts` — soundness stated directly.** Rather than inferring correctness from
matching result sets, it walks the solver down the exact path of each known-good schedule and
requires that no prune condition is ever true along the way.

Plus: pattern enumeration checked against an independent declarative predicate over all 2^12
subsets of the operating window; `applyPattern`/`undoPattern` verified as a perfect inverse;
the slack invariant checked against a from-scratch recount at every depth; every emitted
schedule re-validated against the hard constraints from scratch.

---

## Layout

```
src/core/types.ts              model and constants
src/core/config.ts             defaults, validation of impossible rosters (including pins)
src/core/patterns.ts           legal day-pattern enumeration, problem context
src/core/state.ts              incremental search state (apply / undo)
src/core/rules/                Rule interface, built-ins, compilation, serializable catalog
src/core/search/ordering.ts    slot order + coverage-aware candidate ranking
src/core/search/solver.ts      branch-and-bound, budgets, calibration
src/core/report.ts             top-K heap, search report, formatting
src/core/io.ts                 scenario file parsing and serialization
src/cli.ts                     dev harness
src/app/project.ts             editor model: plain-data project, edits, saved schedules, persistence
src/app/steps.ts               the five steps and whether each is done
src/app/routes.ts              pages and their URL hashes
src/app/priorities.ts          Off/Low/Normal/High ↔ rule weights
src/app/theme.ts               light / dark mode, following the device until switched
src/app/scheduleCsv.ts         CSV exports of a saved schedule
src/app/useUndoable.ts         undo/redo history
src/app/useSolver.ts           owns the solver worker (progress, cancel, results)
src/app/people.ts              initials and each person's colour slot
src/app/components/            one component per page; stepper, grids, shift table and timeline
src/worker/                    worker entry, message protocol, request handler
electron/main.js               desktop shell: one window serving dist/ over app://
build/                         desktop icon (svg source, png, ico)
```

## Not built yet

- **Roles and skills.** Coverage is a plain headcount per hour; anyone available counts.
- **Constraint propagation** in the solver, which would let large rosters finish instead of
  hitting the time limit.
- **Calendar and print export** of a saved schedule. CSV exists; `.ics` and a printable week
  don't yet.
- **Keyboard painting** of the week grids; availability and coverage are mouse and touch only.

The `Rule` interface is shaped so bounded reward-style rules can be added later without
reworking the engine.
