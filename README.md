# Clara

Clara's Pi application. The previous Go application remains in `legacy/`.

The app uses the existing `clara-chat` web client and Pi RPC implementation.
It adds household accounts and chooses the authenticated user's profile before
opening a chat, serving personal files or starting a Pi worker.

## Run

Use Node.js 22.18 or newer. Keep the existing `clara-chat` checkout alongside
this repository, install its dependencies, then run:

```sh
npm install
cp config.example.json config.json
npm start
```

Clone Clara with `git clone --branch pi --recurse-submodules https://github.com/aristath/Clara.git`.
For an existing checkout, run `git submodule update --init --recursive` before
installing dependencies. Updates use `git pull --recurse-submodules`, followed by
`git submodule update --init --recursive` to initialize newly added packages.
The parent repository records the exact package revision to use.

`node src/main.js --config /path/to/config.json` selects another configuration.
Configuration and credentials belong outside Git. `dataRoot` defaults to
`~/.clara`; the first visit offers initial administrator setup. Only an existing
administrator can create subsequent accounts.

## User profiles

Each account starts Pi in `<dataRoot>/users/<username>`. Personal Pi settings
live in `.pi/settings.json`; Pi's native settings manager merges these with
administrator-supplied defaults. New accounts receive the approved generic
`defaults/SOUL.md`, with `{{SOUL_PATH}}` replaced by their actual SOUL path.

Users edit their SOUL and preferences at `/account`. Chats, uploads, media,
memories and presence belong to their profile. Authentication and executable permissions are controlled by the administrator. Per-user runtime
files live in the profile’s protected `.pi/` directory; authentication lives under
`<dataRoot>/shared/`. Regular users may edit `.pi/settings.json`, but cannot edit
protected runtime files or install extensions.

`piDefaultsDir` points to ordinary Pi settings/model definitions managed by the
administrator. Personal SOUL configuration is never inherited from that
directory. A profile's `worker.authPath` can explicitly supply its own provider
credentials; another account's saved credentials are not copied automatically.

`packages` selects administrator packages; `regularPackages` selects approved
packages for regular users. These use Pi package sources. Local packages can
use absolute paths or paths relative to `piDefaultsDir`.

Administrators keep standard Pi tools. Regular users get guarded file tools
and explicitly allowed integration tools. Their editable settings cannot load
extensions, spawn MCP commands or restore shell access. This is application
enforcement; it does not hide files from an operating-system administrator or
unrestricted administrator shell tools.

The profile owns `SOUL.md`, `sessions/`, `uploads/`, `media/`, memory storage,
`presence/`, `subconscious/`, and `chat-state.json`. The native agent directory is
the same profile’s `.pi/`, so package state and model preferences stay with the user.

## Package settings

Maintained packages read their options from the same `.pi/settings.json`:
`presence`, `songya`, `imageWorkbench`, `claraSubconscious`, and `todos`. Pi merges
shared defaults with these personal settings. Relative package paths resolve from
the profile working directory. No per-package Pi configuration files are generated.
Presence supports a direct journal `directory`; Songya uses a store inside the
profile and initializes it explicitly before the first read.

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

Detailed options remain in `claraSubconscious` in each profile's existing
`.pi/settings.json`, editable through Clara's account settings. No additional
module settings file is needed. The administrator switch controls activation
independently of personal package lists. Clara uses the bundled checkout for the
extension, scheduler and inspector.

## Connected applications

An optional `imageWorkbench` configuration supplies its `baseUrl` and private
administrator API token. Clara provisions an operator token bound to each
profile and its configured media destination. Workbench management remains
administrator-only. Private job/history APIs enforce the token's owner, and
image/video links are served through Clara's authenticated `/services/images/`
route. Existing public, unowned workbench media retains its public-link behavior.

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

## Development

Develop and test on the workstation. Tests use controlled providers and RPC
peers, never live inference. Deploy committed production revisions to Clara;
do not run test suites on the deployment host.
