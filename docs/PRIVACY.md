# Privacy

Status: **reference** - what Skyhook sends, where your data lives, and what it never collects.

Skyhook is self-hosted software. It collects no user data: there is no account, no telemetry, no
analytics, no crash reporter and no Skyhook-operated server. You run it on your own machine and
keep the data it produces.

## Where your data lives

All state stays in the user's own `.skyhook` directory (by default beside the project, or under
`%APPDATA%\com.sevenlynx.skyhook` for the desktop app): staged JSONL, logs, the seeder-state and
offline SQLite databases, settings, and the schedule manifest. Nothing is uploaded to the project
unless you configure a storage provider or a remote model and run the command that sends to it.

The HTTP console (`skyhook serve` and the desktop app) binds `127.0.0.1` only unless you pass
`--host`; a non-loopback bind is refused without a remote token. The desktop app talks to its own
local server on a free loopback port.

## Outbound requests

Skyhook makes network requests only for the work you start or configure:

- **Discovery and enrichment** - seeders fetch feeds, sitemaps, pages and liveness probes from the
  sites you point them at, at your instruction. FlareSolverr, if enabled, runs on your machine and
  is contacted locally.
- **Optional LLM endpoints** - tagging sends page text to the provider you configured. Local
  Ollama or LM Studio stays on your machine; a remote provider receives what you send it under
  that provider's own terms.
- **Configured storage** - `push` and `upload` write to the database adapter you configured
  (Supabase, Postgres, SQLite, or local staging).
- **Desktop update check** - once per launch the desktop app requests `latest.json` from GitHub
  Releases, unless *Check for updates automatically* is off. It sends no identifier and downloads
  nothing unless you accept an update.
- **Install** - `npm install` fetches packages from npm and git from the URLs in `package.json`.

No request carries a Skyhook account, user ID or usage record. There is no phone-home call.

## Contact

Questions about this statement or a privacy concern: open an issue at
<https://github.com/seven-lynx/skyhook/issues> or email the maintainer at
<developer@roamtheweb.app>. Security findings go through the private route in
[SECURITY.md](../SECURITY.md), not the public tracker.

_Last updated: 2026-12-21._
