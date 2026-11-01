# Test plan

```bash
npm run lint       # ESLint
npm test           # unit and API tests
npm run coverage   # the same, and fails below the coverage limits
npm run test:e2e   # real browser tests (needs Chrome; no model needed)
npm run check      # all of the above
```

Tests use throwaway folders and their own data. They never touch your real Vibarium data, and the browser tests use a scripted stand-in for Ollama, so they need no model and give the same result every time.

## What's covered

| Area | Scenarios | Where |
| --- | --- | --- |
| Finding projects | Folders of apps, monorepos, skipped folders, suggestions, stack labels | `unit/scanner` |
| Run plans | Invented scripts, missing files, folder escapes, fake services, forgotten install steps, install steps in the start command | `unit/scanner` |
| Risk flags | Remote code, sudo, deletion, 0.0.0.0, global installs, what a shorthand or script really runs | `unit/scanner`, `unit/config` |
| The reviewing AI | Tools, retries, chatty models, hung models, broken models, no Ollama, no usable model, secrets stay closed | `unit/agent`, `unit/scanner` |
| Review queue | One at a time, cancel, app removed mid-review, re-approval needed | `unit/agent` |
| Chat helper | Only allowed tools, unapproved apps refused, crashes reported honestly, ambiguous names refused, runaway loops stopped | `unit/agent`, `unit/robustness` |
| Starting and stopping | Ports, logs, crashes, one-shots, setup once, failed setup, grandchildren, ignoring SIGTERM | `unit/processes` |
| Apps started elsewhere | Listeners, workers with no port, matching by path, lookalikes ignored | `unit/processes` |
| Restarts and races | Crashes after a pick-up, Stop all cancelling retries, restart loops, status check in flight, crash restarts with a limit, cancelled retries, port conflicts | `unit/processes` |
| Surviving restarts | Picking running apps back up, reused process ids never signalled | `unit/processes`, `unit/robustness` |
| Web security | Foreign origins, DNS rebinding, form posts, path traversal, strict CSP, oversized and malformed requests | `unit/server` |
| Approval | Stale plans refused, blocked during review, options can't approve | `unit/server` |
| Export and import | Secrets removed, nothing private, home-relative paths, never approves, unchanged plans stay approved, changed plans need approval, bad files, running apps protected | `unit/config`, `unit/server`, `e2e/flows` |
| Damaged data | Corrupt file kept for rescue, older data upgraded, private permissions | `unit/robustness` |
| Privacy in the repo | No username, home folder, machine name or real-looking secrets in any file | `unit/privacy` |
| Whole journeys | First run, add to running, logs, stop and undo, crash and diagnosis, free a port, edit a plan, rename and remove, keyboard, chat, export and import, server lost | `e2e/flows` |
| Regressions | Closed drawer stays hidden, no status flicker on restart, typing survives live updates, app text can't run as code | `e2e/flows` |
| Accessibility | axe audit of every main view, in light and dark | `e2e/quality` |
| Phone layout | No sideways scrolling on any main view | `e2e/quality` |

## Check by hand before a release

These need a person, a real model or a system dialog, so they aren't automated.

- [ ] **Browse…** opens the macOS folder picker in front of the browser, and cancelling is harmless.
- [ ] Review a real project with a real Ollama model.
- [ ] Start and stop a real app, then quit and reopen Vibarium while it runs.
- [ ] **Finder**, **Terminal** and the editor button open the right folder.
- [ ] **Start Ollama** in Settings works when Ollama is off.
- [ ] A crash notification appears while the tab is in the background.
- [ ] With Docker running, a Compose project started elsewhere is spotted and can be stopped.
