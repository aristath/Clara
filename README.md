# Clara

Clara's Pi application.

The app uses the existing `clara-chat` web client and Pi RPC implementation.
It adds household accounts and chooses the authenticated user's profile before
opening a chat, serving personal files or starting a Pi worker.

## Run

Use Node.js 22.18 or newer and Go 1.27.3 or newer. All custom Pi packages and the
chat application are included as submodules. Install and build them from here:

```sh
npm install
npm run build
cp config.example.json config.json
npm start
```

Clone Clara with `git clone --branch main --recurse-submodules git@github.com:aristath/Clara.git ~/clara`.
For an existing checkout, run `git submodule update --init --recursive` before
installing dependencies. Updates use `git pull --recurse-submodules`, followed by
`git submodule update --init --recursive` to initialize newly added packages.
The parent repository records the exact package revision to use.
Submodules use SSH and require a GitHub SSH key authorized for these repositories.
Their repository visibility is unchanged.

The deployed checkout lives at `~/clara`; private runtime configuration remains
outside Git. `deployment/clara-chat.service` runs this checkout. The native
audio libraries under `packages/` are the source used by the standalone audio
app's vendoring script. Evolution's current MCP wrappers live in
`integrations/evolution/`.

`node src/main.js --config /path/to/config.json` selects another configuration.
Configuration and credentials belong outside Git. `dataRoot` defaults to
`~/.clara`; the first visit offers initial administrator setup. Only an existing
administrator can create subsequent accounts.

## User profiles

Each account starts Pi in `<dataRoot>/users/<username>`. Personal Pi settings
live in `.pi/settings.json`; Pi's native settings manager merges these with
administrator-supplied defaults. New accounts receive the approved generic
`defaults/SOUL.md`, with `{{SOUL_PATH}}` replaced by their actual SOUL path.

Users edit their SOUL and preferences at `/settings`. Account and login management
remain at `/account`. Chats, uploads, media,
memories and presence belong to their profile. Authentication and executable permissions are controlled by the administrator. Per-user runtime
files live in the profile’s protected `.pi/` directory; authentication lives under
`<dataRoot>/shared/`. Regular users may edit `.pi/settings.json`, but cannot edit
protected runtime files or install extensions.

`piDefaultsDir` points to ordinary Pi settings/model definitions managed by the
administrator. Personal SOUL configuration is never inherited from that
directory. A profile's `worker.authPath` can explicitly supply its own provider
credentials; another account's saved credentials are not copied automatically.

`packages` selects additional administrator packages; `regularPackages` selects
approved packages for regular users. Bundled package names such as `pi-presence`
are accepted in `regularPackages`; Clara resolves them inside this repository.
Third-party packages retain ordinary Pi package sources. Bundled modules are
activated through `modules`, independently of personal package lists.

Administrators keep standard Pi tools. Regular users get guarded file tools
and explicitly allowed integration tools. Their editable settings cannot load
extensions, spawn MCP commands or restore shell access. This is application
enforcement; it does not hide files from an operating-system administrator or
unrestricted administrator shell tools.

`show_image({source, alt?})` displays an existing local image or HTTP(S) image
URL immediately in the current chat. It keeps the original file in place,
without importing it into the media library or sending its pixels to the model.
Regular users can show local files from their own profile; administrators can
show files accessible to their agent. Normal tool permissions apply.

The profile owns `SOUL.md`, `sessions/`, `uploads/`, `media/`, memory storage,
`presence/`, `subconscious/`, and `chat-state.json`. The native agent directory is
the same profile’s `.pi/`, so package state and model preferences stay with the user.

## Media library

Open **Media library** from the chat menu, or visit `/media`. Browse, search,
preview, download, upload and label your files, or delete selected files.
Images and videos can be created through Image Workbench without opening a chat;
unfinished creations show progress and cancellation controls. Published Workbench
outputs can be regenerated with a new seed.

The library reads `media/` and `uploads/` inside the signed-in user's profile.
Workbench owns its published files and job records; previews never import or copy
files. Library filenames, descriptions, people and tags live in the profile's
`media-library.json`. Renaming a library entry changes its display name and download
filename, preserving saved file paths. Deletion removes the original file;
Workbench outputs are deleted through Workbench's existing cleanup API.
The preview shows the resolved generator request as JSON, without the source-code
and configuration archive.

## Package settings

The custom repositories live under `packages/`. `apps/clara-chat/` contains the
web client and its existing `packages/pi-clara-ui/` extension. The archive library
and Songya native helper are built by `npm run build`. Personal documents,
configuration, credentials and generated media stay outside these repositories.

Each module uses `modules.<name>.enabled` in the administrator configuration:

| Module name | Package |
| --- | --- |
| `modularSoul` | `pi-modular-soul` |
| `songya` | `pi-songya` |
| `presence` | `pi-presence` |
| `messageTime` | `pi-message-time` |
| `scratchpad` | `pi-scratchpad` |
| `notebooks` | `pi-notebooks` |
| `sessionArchive` | `pi-session-archive` |
| `imageWorkbench` | `pi-image-workbench` |
| `claraUi` | `pi-clara-ui` inside `clara-chat` |
| `subconscious` | `pi-subconscious` |

Absent or false disables a module. Settings changes apply automatically after
accepted work finishes.
Disabling presence also disables its inspector; disabling session archive rejects
archive/unarchive actions while retaining saved archive metadata and chats.
Regular accounts still require the package in the administrator's
`regularPackages` allowlist. The terminal UI and archive package are not added to
that allowlist automatically. The standalone image/video app remains the owner
of its existing files and jobs when its Pi extension is disabled.

Maintained packages read their options from the same `.pi/settings.json`:
`presence`, `songya`, `imageWorkbench`, `subconscious`, and `todos`. Pi merges
shared defaults with these personal settings. Relative package paths resolve from
the profile working directory. No per-package Pi configuration files are generated.
Presence supports a direct journal `directory`; Songya uses a store inside the
profile and initializes it explicitly before the first read.

## Settings

The administrator manages household preferences at `/settings`: the shared
model, native Pi compaction/retries, timezone, recall, presence count, MCP tool
permissions/exposure and module activation. Each user keeps their own thinking
level, single SOUL document and default image character. Advanced edits the
existing Clara/Pi JSON files; third-party extensions retain their native formats.

Household extension preferences live in `piDefaultsDir/settings.json`. The
`clara` key contains `sendMode` (`followUp` by default, or `steer`),
`toolExposure` (tool name to `direct`/`deferred`) and `toolPermissions` (user ID,
then `chat`/`subconscious`, each with `default` and a `tools` map of `allow`/`deny`).
Permissions cannot grant capabilities unavailable to that account or bypass
the subconscious package's shell and delegation restrictions.

Audio uses the existing audio app. Enable `modules.audio.enabled` in Clara and
configure `claraAudio` in shared Pi settings with `baseUrl` and `token` from that
app. Optional `editorUrl`, `autoPlay` (default true) and `listeningEnabled` control
the link and delivery. Only the administrator gets its tools and controls.
The sound editor opens at `/services/audio/` using the Clara administrator's
existing login. Clara supplies the service credential internally; browsers
never need it. Set the audio app's `browserURL` to this editor URL so direct
visits to the audio app also use Clara's login.

Listening uses the audio app's focus lease and targets the currently viewed chat;
it does not keep recording when no chat has focus. The audio app must have
physical audio enabled before playback/listening can work.

The Subconscious settings editor modifies the existing task files and headers.
It never imports or runs task code on save. Inner life retains its inspectors
and presence journal management. Companion app catalogue editors remain in
their own apps.

## Subconscious module

`pi-subconscious` is included as a Git submodule at `packages/pi-subconscious/`.
Enable it in the administrator's Clara configuration:

```json
{ "modules": { "subconscious": { "enabled": true } } }
```

The module is disabled when this setting is absent or false. Restart Clara after
changing it. Disabling it removes its Pi extension and stops both private
reflections and the shared scheduled-task runner. The inspector reports that the
module is disabled. Existing conversations, task progress and pause state remain
in their user's profile.

Clara starts and stops the existing per-user coordinators. A separate
`pi-subconscious.service` must not also supervise these workers. Each uses its
owner's files and shared inference server; shutdown lets accepted work finish.
New profiles start paused and existing pause settings are retained.

Detailed options remain in `subconscious` in each profile's existing
`.pi/settings.json`, editable through Clara's account settings. No additional
module settings file is needed. The administrator switch controls activation
independently of personal package lists. Clara uses the bundled checkout for the
extension, scheduler and inspector.

## Connected applications

An optional `imageWorkbench` configuration supplies its `baseUrl` and private
administrator API token. Clara provisions an operator token bound to each
profile and its configured media destination. Workbench management remains
administrator-only. Private job/history APIs enforce the token's owner, and
direct image/video links under `/services/images/` open without a Clara login.
Clara fetches these files using its server credential; job details, history and
management still require authentication.

An optional `todoApp` configuration supplies `configPath`, `profilesDirectory`
and `baseUrl`. The task app's `profilesDirectory` points to `<dataRoot>/users`; each
profile's `todos` section supplies its token and own store location. Its existing process opens separate ordinary
stores for the configured tokens; requests never select an arbitrary path.
Pi uses its native MCP client and tool conversion with the trusted HTTP endpoint.

## Scheduled tasks

Each user's `tasks/` directory contains JS or TS task files with schedule headers.
One scheduler in the Clara application serves every user. It runs one due task
at a time and gives all frontend chats priority between calls. Inference runs
through native Pi in the owner's profile, with that owner's SOUL and settings.
An inference task may export a `settings` object to override that session's Pi
configuration, including extension settings and SOUL selection. Overrides use
Pi's native merge rules and an in-memory settings manager. They do not rewrite
the profile's configuration, and household model and permission controls apply.

The `scheduled-tasks` skill in `pi-subconscious` documents the file format
and provides generic examples. No personal tasks are installed by default.
`tasks.tickMs` in the operator configuration defaults to 30000 milliseconds;
`tasks.enabled: false` disables this scheduler independently. Disabling the
subconscious module disables it as well. The scheduler loads the bundled
`packages/pi-subconscious/` checkout.

The existing per-user subconscious coordinators handle chat-triggered reflections;
they no longer start purposeless general conversations on a timer.

## Login persistence

Browser sessions are stored durably and have no server-side inactivity timeout.
Cookies are renewed during authenticated use within browser lifetime limits.
Closing the browser, restarting Clara or deploying code does not revoke a login.
Logout revokes only that browser/device. Account revocation disables its saved
sessions and device identities.

The Android contract reuses the legacy challenge/proof and one-use browser
handoff flow: `/api/mobile/pair`, `/api/mobile/challenge`,
`/api/mobile/authenticate`, and `/api/mobile/session`. A thin wrapper keeps its
signing key in Android Keystore and renews browser access without storing the
password. Clearing application/browser data removes its local credentials.

Open **Connect** to generate a five-minute, single-use pairing QR for your account.
Set `publicUrl` to the public HTTPS origin used by the phone and include that
hostname in `allowedHosts`. `tunnelPort`, when set, serves the same app on IPv6
loopback for an existing HTTPS tunnel; it is not a separate public application.
The native wrapper source and build instructions are in `apps/clara-app/`.

## Development

Develop and test on the workstation. Tests use controlled providers and RPC
peers, never live inference. Deploy committed production revisions to Clara;
do not run test suites on the deployment host.
