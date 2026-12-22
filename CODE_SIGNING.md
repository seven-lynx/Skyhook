# Code signing policy

Status: **no code signing** — every [SignPath Foundation](https://signpath.org/) application for
Skyhook was rejected on 2026-12-22, and Skyhook proceeds without Authenticode code signing. Windows
releases are published unsigned and may show *Windows protected your PC*; choose *More info* →
*Run anyway*. [docs/desktop.md](docs/desktop.md) says so at the download link. No SignPath
certificate or signing job will be used.

## What is signed

Nothing. There is no Authenticode certificate and no code-signing step. The one desktop artifact,
`Skyhook_<version>_x64-setup.exe` — the Windows x64 NSIS installer produced by `tauri build` and
published on [GitHub Releases](https://github.com/seven-lynx/skyhook/releases) — is unsigned.

Nothing else in the repository produces a binary. The CLI (`bin/skyhook.js`) and the web console
(`src/gui/`) run from source under `npm`; the `node.exe` the installer bundles is an unmodified
upstream Node release fetched from nodejs.org against a pinned sha256 in `desktop/sidecar.json`, and
is not signed by this project.

## How it is built

- **Official source of truth:** <https://github.com/seven-lynx/skyhook> (MIT, no dual licensing, no
  proprietary components).
- **Only CI builds are released.** The `desktop` job in `.github/workflows/ci.yml` runs on
  `windows-latest`, on a pushed `v*` tag or a manual `workflow_dispatch`, and executes
  `npm run desktop:dist` — fetch the pinned runtime, `tauri build`, stage the app, write the release
  artifacts. It publishes the installer unsigned; no signing step exists.
- **No SignPath job.** The workflow does not submit the installer to SignPath or any code-signing
  service, and no SignPath certificate or signing key is held for this project.
- **Updater signature is separate.** The app updates itself in place, and the updater validates a
  minisign signature over the installer's bytes written by `tauri build` from the project's updater
  keypair. That signature authenticates updates; it is not Authenticode signing and does not make
  Windows trust the installer.
- **No Authenticode ordering step.** With no Authenticode signing, there is no signing order
  against the updater's minisign signature and no certificate timestamp to maintain.

## Who approves

- **Author / approver:** [@seven-lynx](https://github.com/seven-lynx) — the repository owner, and the
  only person with commit access.
- **Review:** external pull requests are reviewed by the owner before merge; a release is cut only by
  pushing a `v*` tag from `main`.
- Single-maintainer project: author and reviewer are the same person, stated here rather than implied.

## Reporting a problem

If you believe a release artifact does not correspond to this repository's source, open an issue at
<https://github.com/seven-lynx/skyhook/issues>. Releases are built by the `desktop` job in CI from
the commit named in the Release's notes, and the run that produced it is public in the repository's
Actions tab. Because the installer is unsigned, Authenticode verification does not apply.
