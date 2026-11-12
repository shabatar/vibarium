# Changelog

## Unreleased

- Stopping is thorough: a watcher or reloader above an app started elsewhere (`node --watch`, nodemon, `uvicorn --reload`, `npm run dev`) is stopped too, so it can't start the app again.
- Workers that detach themselves from the app are remembered and stopped with it, and no longer make the app look "finished".
- A stop acts on a fresh look at the machine, including Docker, keeps catching children that appear while it waits, and gives `docker compose up` time to take its containers down.
- After a stop Vibarium checks that it worked, sweeps once more, and explains anything still running: who restarts it, or why it can't be stopped.
- "Ask AI why" lists clues straight from the facts (exit codes, missing packages, ports, a database that isn't running, missing settings), even with Ollama off. The AI may now read the project's files, read-only, before it answers, and can explain a stop that didn't finish.

## 1.0.0

First release.

- Add an app or a folder of apps, and a local AI proposes how to run each one.
- Approve plans before anything runs, with plain warnings about risky commands.
- Start, stop and restart apps from one page, with status, ports, usage and live logs.
- Spot apps started elsewhere, including packaged apps, workers with no port and Docker Compose containers.
- Ask the chat box to act on your apps, and ask the AI why something crashed.
- Export project setups to a file, with secrets removed, and import them on another machine.
