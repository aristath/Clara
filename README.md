# Clara

Clara is a household web interface for the system-installed Pi. It manages
accounts, profile directories, the browser UI and Pi processes. Pi owns agent
startup, extensions, tools, model requests, sessions, compaction and retries.

## Run

Install Pi once and ensure `pi` is on the service and SSH login PATH. Clara
launches that executable with `--mode rpc` for chat and task workers; static
session and configuration operations run directly on Pi's own SDK classes in
the Clara process (a runtime dependency). Clara does not embed an agent loop.

```sh
git clone --recurse-submodules <repository-url> clara
cd clara
npm ci --omit=dev --ignore-scripts --legacy-peer-deps
node src/main.js --config config.json
```

Build the editor and bundled package artifacts on the development workstation
when their source changes. Install runtime dependencies in maintained package
checkouts with `--omit=dev --ignore-scripts --legacy-peer-deps`; Pi supplies its
own extension API modules. The deployed packages remain Git checkouts.

`config.json` is private, ignored by Git. It selects the listen address, public
URL, data root, modules and connected applications. Defaults are port `3000`
and `~/.clara` for data. `piCommand` optionally selects the installed executable;
the default is `pi`.

## Accounts and configuration

The first browser visit creates the administrator. Administrators create other
household accounts. Browser sessions persist until logout or revocation. Android
pairing uses the same account system through the public HTTPS address.

User files live under `~/.clara/users/<USER>/`:

- `SOUL.md`: the user's existing single SOUL document.
- `.pi/settings.json`: normal project-level Pi preferences and extension settings.
- `sessions/`: native Pi conversation files.
- `uploads/`, `media/`, `songya/`, `presence/`, `tasks/` and `subconscious/`:
  the corresponding user-owned data.

Global preferences use Pi's ordinary `~/.pi/agent/settings.json` (or
`piDefaultsDir`). Models and provider credentials use Pi's native files there.
Pi combines global and profile configuration using its normal precedence.
Clara does not maintain a second settings merger or force shared values over
personal preferences. Administrator changes for everyone belong in global Pi
configuration; personal changes belong in that profile's configuration.

Settings → Model lets administrators add, edit and remove connections in shared
Pi `models.json`, and choose the default model for new chats. Each connection
can contain multiple models. The plain-text selector beside context usage
switches the current chat between available models from every connection.
Switching requires an idle chat and preserves its conversation and unsent draft.
Pi records the selection in that session; the shared default stays unchanged.

Only administrators can change shared configuration or install extensions
through Clara. Regular users receive administrator-selected extensions,
guarded filesystem tools and no shell access. These are application controls,
not an operating-system sandbox. The small Clara extension implements these
account capabilities using Pi's public APIs.

## Modules and tools

The repository includes maintained packages and apps as Git submodules.
Administrator module switches select ordinary global Pi package entries.
`regularPackages` selects the trusted packages available to regular accounts.
Third-party extensions retain their own standard Pi configuration.

SOUL, Songya, presence, timestamps, scratchpad, notebooks, archive, image/video
work and private thinking remain Pi packages. MCP connections use normal
`mcp.json` files and Pi's native direct/deferred/hidden tool exposure.

`show_image({source, alt?})` displays an existing local image or HTTP(S) image
URL immediately in the chat, without copying it into the media library or
sending its pixels to the model. Generated images and videos also appear when
their tool completes, without waiting for the next assistant response.

Pi handles message queuing. The web UI shows queued messages and supports Stop;
it does not edit or promote individual messages already queued in Pi. Editing
and reposting earlier user messages and navigating conversation branches remain
available.

## Subconscious and tasks

`pi-subconscious` coordinates chat-triggered private reflections and scheduled
tasks. Clara hosts their coordinators on one shared background queue. Only one
background job runs at a time, and only while no frontend chat is active; chat
prompts are never held back — the model backend queues concurrent inference.
Disabling the module stops
both scheduling and reflection coordinators, while preserving stored data.

`subconscious.cwd` selects the private Pi execution profile. In this deployment,
that is `~/.clara/users/clara`, with normal configuration in its `.pi/settings.json`.
This is a profile directory, not another Linux account or human login.

Task definitions, schedules, progress, saved sessions and originating user
associations remain with their owners. Deterministic task functions receive
the owner's `cwd` and `user`. Inference loads the execution profile's normal Pi
settings, SOUL and tools; source-user paths are passed explicitly. There is no
custom SDK factory or task-specific settings overlay.

The Inner Life page shows presence, task/private session transcripts and the
scratchpad. The administrator can edit tasks and their schedules in Settings.
The package's scheduled-tasks skill documents file headers and authoring.

## Connected applications

Image Workbench remains an independent application. `imageWorkbench` supplies
its `baseUrl` and private administrator token; Clara provisions an operator
credential and output destination for each household profile. Workbench owns
its generated files. The media library reads published files in place.
Direct `/services/images/jobs/<ID>/image` and `/video` links open without a
Clara login. Job metadata, history and management remain authenticated.

The audio app remains independent. `claraAudio` in global Pi settings provides
its address and credential. Administrators access its editor through Clara
without manually entering a token. Audio controls and voice input remain
administrator-only.

Chat controls select the listening conversation, wake-word or continuous mode,
and pause/resume. The audio app keeps its existing microphone leases. Transcripts
carry the spoken-message marker recognized by the existing SOUL; Clara decides
when to call `generate_speech`. Generated speech appears and autoplays in the
browser once, with replay controls. Opening history does not autoplay old speech.
Listening pauses during browser speech playback to avoid transcribing Clara's voice.

`todoApp` supplies the standalone task service's address and configuration.
Each user's native MCP connection carries that user's task-service credential.

The Desktop link in the chat header opens the host's GNOME desktop in the
browser. The `desktop` configuration supplies the loopback bridge's address
and shared token; `scripts/configure-desktop.py` provisions headless RDP and
the `guacd` gateway, and `docs/desktop.md` documents the access model.

## Development and deployment

Develop and test on the workstation. Tests use controlled providers and never
run live inference. Run appropriate checks once after completing a change and
repeat only affected failures. Do not run test suites on the deployment host.

Commit and push changed package repositories before committing Clara's
submodule references. Deploy the committed revision, wait for accepted work
before restarting, and verify the revision, health and affected capability.
Do not create deployment backups or leave migration scaffolding in the app.
