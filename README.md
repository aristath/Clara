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
memories and presence belong to their profile. Authentication, tool permissions,
credentials and executable configuration live in administrator-owned storage
under `<dataRoot>/shared/`, outside regular users' filesystem tools.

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

The `users` configuration can bind existing personal storage to its owner,
including an existing `soulPath`, `sessionRoot`, additional `sessionRoots`, `stateFile`, `mediaRoots` and
integration configuration. Never point two users at the same private storage.
No existing records are automatically copied, reassigned or deleted.

## Connected applications

Presence and Songya receive private configuration files for the selected
profile. Presence supports a direct journal `directory`; Songya uses its own
store inside the profile and initializes it explicitly before the first read.

The existing subconscious package starts one worker for each enabled profile.
Each uses its owner's files and the shared inference server. New profiles start
paused; existing pause settings are retained. Its private file tools enforce the
same profile boundaries as foreground sessions.

An optional `imageWorkbench` configuration supplies its `baseUrl` and private
administrator API token. Clara provisions an operator token bound to each
profile and its configured media destination. Workbench management remains
administrator-only. Private job/history APIs enforce the token's owner, and
image/video links are served through Clara's authenticated `/services/images/`
route. Existing public, unowned workbench media retains its public-link behavior.

An optional `todoApp` configuration supplies `configPath`, `profilesDirectory`
and `baseUrl`. The task app's own `profilesDirectory` must point to that same
administrator-owned directory. Its existing process opens separate ordinary
stores for the configured tokens; requests never select an arbitrary path.
Pi uses its native MCP client and tool conversion with the trusted HTTP endpoint.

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
