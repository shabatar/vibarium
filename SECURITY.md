# Security

Vibarium starts programs on your computer, so these are the guarantees it's built around.

## How it protects you

| Risk | Protection |
| --- | --- |
| A website tries to control your apps | Binds to 127.0.0.1 only. Checks the `Host` and `Origin` headers, refuses cross-site requests, and requires JSON. |
| A project's files trick the AI into proposing something harmful | The AI only proposes. Every plan needs your approval, shows what it really runs, and flags risky commands. |
| A plan changes after you looked at it | Approval is tied to a hash of the plan you saw. |
| The AI reads your secrets | It can only read inside the app's folder. `.env` files, keys and credential files stay closed. |
| The chat runs something unexpected | It has no shell. It can only start, stop and restart approved apps, and read their logs. |
| An imported config contains something harmful | An import can never approve a plan. Commands are shown first, and flagged ones start unticked. |
| An exported config leaks a secret | Secret-looking values in commands are replaced with `<redacted>`, and logs, process ids and AI transcripts are left out. |
| Other accounts on the machine read your logs | The data folder is readable only by you. |
| A reused process id gets the wrong program stopped | Saved process ids are checked against the process's group and age before they're trusted. |
| App output injects code into the page | All text is escaped, and the content security policy allows no inline scripts or styles. |

## What it can't protect you from

- **Approved commands run with your permissions.** Approving a plan means trusting it. If a script a plan runs changes later, Vibarium runs the new version.
- **Redaction is pattern-based.** A secret in an unusual format could slip through, so check an exported file before sharing it.
- **Stop buttons affect apps started elsewhere,** and unsaved work in them can be lost.

## Reporting a problem

Please report security problems privately to the project's maintainers rather than in a public issue.
