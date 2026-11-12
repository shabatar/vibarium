# 🫙 Vibarium

A cosy, local-first home for your vibe-coded apps. Add an app, or a folder full of them, and a local AI works out how each one runs. Then start and stop them all from one page, without opening each project.

Every app is a little critter in its own habitat. You can read the state from across the room: daylight when it's running, a starry night when it's stopped, a storm when it has crashed.

## Run it

```bash
npm start        # opens http://localhost:4848
npm test
```

Needs Node 22+ and macOS (it uses `lsof`, `ps` and the native folder picker). There's nothing to install. [Ollama](https://ollama.com) is optional but powers the AI.

## How it works

1. **Add.** The first screen lists folders it found nearby. Vibarium finds the projects inside and treats a monorepo as one app with several services.
2. **Review.** A local model reads each project and proposes a run plan: commands, folders, ports and any one-time install. Vibarium checks the plan and sends mistakes back for the model to fix. This usually takes 10–40 seconds per app.
3. **Approve.** You see the exact commands, what they really run, and plain-language warnings about anything risky. Nothing runs until you OK it. Review several apps at once with **Review all**.
4. **Run.** Use the buttons, ⌘K, or the chat box: "start my-app and stop everything else".

## What's on each app

- Status, ports, uptime, memory, CPU and processes
- Live logs with filtering, an errors-only view and clickable local links
- On a crash: the line that explains it, clues read from the facts, and **Ask AI why**, where the local AI can read the project's files before suggesting a fix
- If a stop doesn't finish: what's still running and why (say, something outside the app restarts it), **Stop again**, and **Ask AI why**
- If a port is taken: who has it, and a button to stop them and carry on
- Options to start with Vibarium, restart after a crash (up to 3 tries), and pin to the top
- Shortcuts to Finder, Terminal and your editor

Vibarium also spots apps you started somewhere else, including packaged apps, workers with no port, and Docker Compose containers. They're marked "started elsewhere". It can stop them, but can't show their logs until you restart them from here.

Apps keep running when Vibarium quits, and it picks them back up when it reopens. If Ollama is off or the model gets stuck, you get a best guess from the project files, labelled as such.

## Moving your setup

**Settings → Export config** saves all your app setups to a JSON file, and each app's page has its own **Export config** button. **Import config** brings them back, on this computer or another one.

- **What's in the file:** names, folders, commands, ports and options. Folders inside your home are written as `~/…`, so they work under another username.
- **What's left out:** logs, process ids, AI transcripts and approvals.
- **Secrets:** values that look like secrets in commands become `<redacted>`. References like `$API_KEY` stay, since they hold nothing. Redaction goes by patterns, so check a file before sharing it.
- **Importing is safe by default:** you see every command first, flagged apps start unticked, and an imported plan always waits for your approval. Re-importing an identical plan leaves it approved.
- If a folder is missing on this computer the app is skipped, and if a plan no longer fits its folder the AI reviews it again.

## Keyboard

| Key | Does |
| --- | --- |
| ⌘K | Search apps and actions |
| / | Ask the AI |
| N | Add apps |
| Esc | Close |

## Models

Choose them in Settings. Automatic picks the largest tool-capable model up to 30 GB. On real projects `qwen3.6` was the most accurate, because it reads the code before answering. Smaller models were quicker but guessed, and got ports wrong. Model "thinking" is turned off because it made reviews about 10x slower without better plans.

## Safety

Vibarium runs commands on your computer, so the AI never decides what runs: every plan needs your approval. The reviewing AI can only read inside the app's folder and can't open secrets, and the chat has no shell. Other websites can't reach the server, all AI runs through your local Ollama, and your data folder is readable only by you. [SECURITY.md](SECURITY.md) has the details and the limits.

Stopping an app started elsewhere signals the app's own processes, including a watcher that would restart it, but never a shell, terminal, editor or anything outside the app's folder, so your terminal is safe. After every stop Vibarium checks that it worked and tells you about anything left over. Removing an app never touches its files.

## Limits

- A worker with no port is only spotted if it runs in the service's folder with that service's exact command. Compound commands (`a && b`) can't be matched.
- A packaged app is matched by its process name, so the app must be named the same in Vibarium.
- An install step that needs someone to type will fail, because apps run without a terminal.
- macOS only.

## Where things live

- `~/Library/Application Support/Vibarium/`: `vibarium.json` (apps and settings) and `logs/`. Override with `VIBARIUM_DATA`.
- Port: `VIBARIUM_PORT`, default 4848.
- Ollama: `OLLAMA_HOST` is respected, otherwise `127.0.0.1:11434`.

## Development

```bash
npm ci
npm run check   # lint, tests with coverage limits, and browser tests
```

There are no runtime dependencies. [docs/TESTING.md](docs/TESTING.md) has the test plan.

```
server/server.js     entry point, live updates
server/routes.js     the JSON API
server/http.js       security checks, static files
server/processes.js  starts, stops and watches apps
server/reviews.js    the queue of apps waiting for the AI
server/agent.js      the reviewing AI, the chat helper, crash diagnosis
server/actions.js    what the chat helper is allowed to do
server/scanner.js    finds projects, makes the no-AI best guess
server/plan.js       checks every plan and flags risks, whoever wrote it
server/config.js     export and import
server/store.js      saved data
server/logs.js       reading app logs
server/system.js     reads ps, lsof and docker
public/js/           the web UI, critters included
test/unit/           logic and API tests
test/e2e/            real browser tests
```
