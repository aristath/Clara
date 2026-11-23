# Review — where Clara overrides or re-implements Pi's native behavior

Scope: the Clara host app (`src/`), the chat hub (`apps/clara-chat/src/`), and the
`pi-subconscious` integration package. Judged against (a) the installed Pi's native
config/packages/tools/sessions model, and (b) the repo's own stated intent in
`README.md` and `docs/settings-plan.md`.

TL;DR — the app is mostly well aligned with "Pi owns the agent." The real problems are
a handful of places where Clara **bakes per-user assumptions into Pi config** or
**re-implements a Pi mechanism by hand**. The single most important one: admin-controlled
package values are written into every user's *project* settings, which then silently
shadow the shared *global* settings because Pi's precedence is project > agent.

## What was implemented (this session)

#1–#4 were all changed and validated against the installed Pi source and the test suites
(pi-subconscious 38/38, Clara host 33/33 incl. the real-Pi security/reflection/session
tests, and the clara-chat transport tests). #6 was addressed: the `--exclude-tools` list is
kept (it is a self-elevation guard, not a no-op) with a clearer comment, `clara.sendMode`
now reads from Clara's own config first (falling back to the shared-Pi location), and the
`Files`/`within` logic was confirmed to already live in one implementation. #5 was measured
(~430 ms per call, ~186 MB per held peer) and left as spawn-per-call; see that section.

- **#1** Per-user `.pi/settings.json` now carries only isolation/structural keys. New
  profiles stop writing `presence.contextMessages`, `songya[].recallEnabled` and
  `subconscious.allowedTools`; `stripAdminTuning()` removes those from existing profiles.
  `configureModules()` seeds the one global value with no package default
  (`subconscious.allowedTools`, the private toolset). Presence count and auto-recall are
  intentionally **not** seeded globally: the packages ship their own defaults, so an
  administrator changes them once in the shared agent dir and it applies to everyone.
- **#2** Regular accounts keep `--no-extensions`, `--no-context-files` and the shell
  exclusions (the security tests require that a user can't load personal executable
  extensions or recover the shell). The hand-walk of `manifest.pi.extensions` is replaced
  by loading each trusted checkout with whole-package discovery, `-e <package-dir>`, so
  extensions **and** skills, prompt templates and themes all load.
- **#3** The ~60-name hardcoded tool set in `extension.js` is gone. A regular account keeps
  every tool its own package selection loads, subject to the per-chat
  `clara.toolPermissions` policy and an optional administrator per-account allowlist.
- **#4** The web worker's `pi --mode rpc` wire (line framing, pending requests, timeouts,
  stderr diagnostics, `/pi-command` replies, pid/kill) is delegated to the shared
  `PiProcess`; `Chat` keeps its state, dialogs, submissions and session recovery. Note:
  `PiProcess` frames stdout on `\n` only — `readline` splits on `U+2028`/`U+2029`, which
  pi RPC JSON can carry unescaped and would shred a message.

---

## 1. Admin-controlled values baked into per-user project settings (HIGH)

**What.** `Profiles.initialize()` writes a fresh user's `.pi/settings.json` with a big
block of per-package config, including values the design says are *administrator-only,
global*:

- `src/profiles.js:41` — `presence: { ..., contextMessages: 5 }`
- `src/profiles.js:42-43` — `songya: [{ recallEnabled: true, ... }, { recallEnabled: true, ... }]`
- `src/profiles.js:44-49` — `subconscious: { initiallyPaused: true, allowedTools: [15 tool names] }`

**Why it breaks the intended model.** Every user's workspace is Pi's *project* dir, and
the shared `piDefaultsDir` is the *agent* dir (`PI_CODING_AGENT_DIR`). Pi's precedence is
**project settings override agent settings**. So the `presence.contextMessages` and
`songya.recallEnabled` baked into each user's project file win over whatever the
administrator sets globally.

`docs/settings-plan.md` is explicit:
- Presence: "**Administrator-only, global** count of presence entries included in context."
- Memory: "**Administrator-only, global** automatic-recall switch."
- "Global decisions must **actually apply globally**: existing per-user values … must not
  override … other administrator-controlled settings."

As written, an admin changing the global presence count or recall switch will **not**
take effect for any existing user, because the per-user file already pins those keys.
This is exactly the "too many assumptions" class: Clara hardcodes each package's config
schema and picks default values that should belong to the package or the global.

The per-user `songya` two-entry array (user store + shared `clara` store) makes a clean
global recall switch impossible to express at all.

**Recommendation.** Per-user project settings should carry only **isolation/structural**
keys that must differ per user (`directory`, `store`, `user`, `dataDir`, `sessionDir`,
`modularSoul.souls` path). Move admin-controlled tuning (`presence.contextMessages`,
`songya recall`, subconscious tool set) into the shared global settings, or let the
package supply its own defaults. Then the global genuinely applies to everyone and Clara
stops re-declaring each package's schema. (New users and existing users both pick up the
global value; no migration code needed — just stop writing the keys per user.)

---

## 2. Regular-user extension loading re-implements Pi package resolution (HIGH)

**What.** For non-admins, `Profiles.context()` (`src/profiles.js:96-103`):
```js
piArgs.push('--no-extensions', '--no-context-files', '--exclude-tools', 'bash,powershell,find,grep,codemode');
for (const source of modulePackages(regularPackages, { admin:false })) {
  const manifest = await this.json(join(path, 'package.json'));
  if (!manifest) throw problem(503, '...');
  for (const entry of manifest?.pi?.extensions ?? []) piArgs.push('-e', join(path, entry));
}
piArgs.push('-e', 'builtin:mcp');
```
It disables **all** discovered/configured/built-in extensions, then hand-walks each
package's `package.json` and re-adds only its `pi.extensions` entries via `-e`.

**Why it's the wrong mechanism.**
- `-e <file>` loads *one extension file*, not a package. Package **skills, prompt
  templates, themes, and conventional `extensions/` directories are not loaded** for
  regular users. A module that ships a skill (e.g. subconscious `skills/tasks/SKILL.md`)
  loads as a tool for regulars but not as a Pi skill.
- It assumes every regular package declares `pi.extensions` in `package.json`. A package
  using conventional directories (no `pi` manifest) loads **nothing**.
- It duplicates Pi's own package resource resolution, which already handles all of the
  above uniformly.

**Root cause.** All users share one agent dir (so admins configure models/auth/mcp once),
but the design wants *different* extension sets per user. Pi's native model combines
global + project resources, which cannot express "this user gets a strict subset of the
global packages." That constraint is what forced the manual `-e` walk.

**Recommendation.** Stop sharing one agent dir for extensions. Either (a) give each user
their own `PI_CODING_AGENT_DIR` (sharing only the model/auth/mcp files that genuinely
must be shared), or (b) leave the *global* `packages` empty of admin-only modules and put
each user's package set in their own project `.pi/settings.json` `packages`. In both
cases drop `--no-extensions` + the `pi.extensions` walk and let Pi resolve packages
natively per user. Keep `--no-context-files`/`--exclude-tools` for the sandbox intent.

**Implemented instead.** One shared agent dir is kept (the design requires it), so per-user
agent dirs and per-user project `packages` were both rejected — `--no-extensions` would
block project `packages` anyway. Regular accounts instead load their trusted set with
`-e <checkout-dir>` (whole-package discovery), which is the native way to get skills,
prompts and themes without giving users a writable global. See “What was implemented.”

---

## 3. Hardcoded ~60-entry tool allowlist (HIGH)

**What.** `src/extension.js:45-49` builds a `Set` of ~60 exact tool names
(`get_soul_catalogue`, `load_soul`, `presence_*`, `search_memory`, `save_*`, all the
image/video tools, `mcp__` …) and then filters every active tool against it for
non-admins (`extension.js:50,52,57`). `profiles.js:44-49` separately hardcodes a second
15-name `subconscious.allowedTools`.

**Why it's wrong.** This is a hand-maintained inventory of *every tool name every package
exposes*. The moment any package adds/renames a tool, regular users silently lose it.
Pi's native mechanism for "which tools this user sees" is `defaultTools` (with
`+name`/`-name`), `--tools`/`--exclude-tools`, and per-tool `exposure`
(direct / model-only / deferred / hidden). `docs/settings-plan.md` (Tools) says: "**Use
Pi's existing tool registration, discovery and MCP facilities.**"

**Recommendation.** Replace the hardcoded Set with a declarative per-user tool selection
— write `defaultTools` into the regular user's project settings (Clara already writes
that file) or pass `--tools`. Then the extension only needs to apply the *per-chat*
`clara.toolPermissions` policy (`toolAllowed`) and the `mcp__` rule at runtime, which is
the genuinely Clara-specific part and should stay. Same for `subconscious.allowedTools`:
prefer the package's `DEFAULT_TOOLS` and only override when an admin actually changes it.

**Implemented instead.** The inventory is simply dropped rather than replaced with a second
hand-written list: a regular account keeps every tool its loaded packages provide, gated at
runtime only by the per-chat `clara.toolPermissions` policy and an optional admin
per-account allowlist. The private `subconscious.allowedTools` is seeded once globally.
See “What was implemented.”

---

## 4. Two duplicated Pi RPC transports (MEDIUM)

**What.** The JSONL-over-stdio RPC to a `pi --mode rpc` process is implemented twice:
- `PiProcess` in `packages/pi-subconscious/src/rpc.js` (line parsing, pending-request
  map, `pi-rpc:` notify decode, `invoke()` = `get_commands` check + `/pi-command` prompt).
- `Chat` in `apps/clara-chat/src/chat.js` (`launch()` spawns, `record()` parses,
  `rpcCommand()`, `invoke()` re-implements the same `/pi-command` + `pi-rpc:` flow).

**Why it matters.** Both re-parse stdout, both keep a `pending` map, both decode the
`pi-rpc:` extension-notify reply, and both implement the identical `/pi-command`
invocation protocol. Any protocol change must be made in two places.

**Recommendation.** Build the long-lived web `Chat` on top of `PiProcess` (parameterize
lifetime: short-lived per-request vs. persistent worker). One transport, one `invoke`.
The web-specific state/event handling stays in `Chat`; the wire protocol doesn't.

---

## 5. `piRequest` spawns a full Pi process per metadata call (LOW/MEDIUM, perf)

**What.** `piRequest()` (`rpc.js`) spawns `pi --mode rpc --no-session --no-extensions
--offline --approve -e rpc-extension`, waits for `get_state`, runs one method, closes.
`Settings.modelData()` (to list models/defaults), `sessions.list`, `session.entries`,
`private.prepare`, `chat.create` all go through it. `hub.requestPi` reuses a live worker
*when one exists*, but `settings` and `task-inspector` always spawn fresh.

**Why it's mostly right.** Going through Pi's native `SessionManager` (via
`rpc-extension`) instead of re-parsing session JSONL is the *correct* ownership model.
The cost is a process spawn + model-registry load per call.

**Measured.** One real `piRequest` (empty registry) is ~320–340 ms end-to-end (a cold first run is ~430 ms), almost all of
it process startup, and a held-open peer sits at ~186 MB RSS. Metadata calls are sparse
(per page load / per task view) and several callers use different workspaces/agent dirs,
so a warm pool would hold ~186 MB per active config across long idle periods to save
~300 ms on occasional calls.

**Decision (this session).** Kept as spawn-per-call. The warm pool was measured and judged
not worth ~183 MB of resident memory per held peer to save ~300 ms on sparse, user-initiated
calls; the web `hub.requestPi` already reuses a live worker when one exists. Left as an opt-in
if a deployment has spare RAM. Don't "fix" it by reading session files directly — that would
be the anti-native move.

---

## 6. Minor cleanups (LOW)

- **`--exclude-tools` list — kept (the “trim” idea was wrong).** Pi's default tools are
  `read,bash,edit,write`, so `find`/`grep`/`powershell`/`codemode` aren't *default*-active —
  but they are real Pi tools a profile could add via its own `defaultTools`. The CLI
  exclusion sits *above* settings, so it is what stops a regular account from re-enabling
  command or code-execution tools by editing its own settings (the security test proves the
  CLI exclude beats a profile's `defaultTools: ['bash', …]`). **Action:** kept the full
  list and expanded the code comment to say why each name is excluded.
- **`clara` settings namespace.** `settings.claraAudio`, `clara.sendMode`,
  `clara.toolPermissions` live inside Pi's `settings.json`. `toolPermissions` is
  genuinely Clara's (per-account, per-chat allow/deny — no native equivalent, keep).
  `clara.sendMode` is Clara app config. **Action:** it now reads from Clara's own
  `config.json` first (`config.sendMode`), falling back to the old shared-Pi-settings
  location so existing setups keep working.
- **`Files` guard.** `restrictedTools()` re-registering `read/write/edit/ls` with
  `Files`-backed `operations` is a *documented, legitimate* override — Pi has no
  per-process filesystem sandbox (only Docker/OpenShell containerization), so this is
  required, not redundant. **Action:** kept as-is; the `within`/`Files` primitives already
  live in one place (`src/files.js`) and both `profiles.js` and `extension.js` import from
  it, so there is no path logic to deduplicate.

---

## What is already native-aligned (keep as-is)

- **`piRequest` via `rpc-extension`** using Pi's `SessionManager`/`SettingsManager` —
  correct "Pi owns sessions/config" ownership.
- **`Chat`/`ChatHub`** spawning `pi --mode rpc` with `pi-web.js`, deferring to Pi for
  history, compaction, retries, and message queueing (README: "Pi handles message
  queuing") — correct.
- **`Gate`** single shared background queue with foreground-chat priority — matches the
  plan ("one task at a time, foreground-chat priority"); not a Pi override.
- **`toolAllowed` / `clara.toolPermissions`** — the designed per-chat permission model
  (Tools page); keep, just separate it from the hardcoded allowlist (#3).
- **Shared `models.json` / `auth.json` / `mcp.json`** edited as normal Pi files — native.
- **MCP via `mcp.json` with native exposure** — native.

---

## Suggested order of work

1. **#1** Stop baking admin-controlled package values into per-user settings (correctness
   bug; unblocks "global applies globally"). Smallest, highest-value change.
2. **#3** Replace the hardcoded tool allowlist with declarative `defaultTools`/`--tools`.
3. **#2** Move to per-user `packages` (or per-user agent dir) and drop the
   `--no-extensions` + `pi.extensions` walk. Larger architectural change; do after 1–3 so
   tool and package selection are both declarative.
4. **#4** Collapse the two RPC transports onto `PiProcess`.
5. **#5/#6** Perf pool + no-op flag cleanup.

## Resolved decisions

- Regular users do need package **skills** (e.g. the subconscious task skill), so #2 was a
  correctness fix: the old `-e` walk silently skipped them. Now `-e <checkout-dir>` loads
  the whole package.
- The shared agent dir is **required** (one admin configures model/auth/mcp once), so #2
  was solved with per-account `-e <package-dir>` under `--no-extensions` — not per-user
  agent dirs, and not per-user project `packages` (which `--no-extensions` would block).
- Admin-controlled package tuning (presence count, recall, subconscious tools) is a single
  **global** value for all users, per `docs/settings-plan.md`; per-user files no longer pin
  those keys.

---

## Second pass (this session): what was implemented

A follow-up review found the remaining over-engineering was mostly machinery
crossing process boundaries that no longer exist, plus dead scaffolding. All of
the following were implemented, tested with controlled providers, and pushed.

1. **Static operations run on Pi's SDK directly.** `piRequest` no longer spawns
   `pi --mode rpc` and round-trips `/pi-command` through `ui.notify`.
   `pi-subconscious/src/native.js` calls `SessionManager`/`SettingsManager`/
   `ModelRuntime`/`ModelRegistry` in the host process. The worker command
   extension keeps only live-context operations (`tools`, `settings`,
   `session.flush`). The SDK is now a runtime dependency (it was dev-only, which
   would have broken production `--omit=dev` installs).
2. **Standalone daemon removed** (product decision). The embedding application
   owns the coordinator; `Client.ensure()` is a reachability check, the CLI keeps
   inspection plus `stop`/`ack`. Detached spawn, `service.log` polling,
   `serve/start/init/unregister`, the systemd example and `autoStart` are gone.
3. **Heartbeat layer removed.** Foreground busy claims are event-driven (run
   start/settle, compaction, shutdown); a crashed owner's claim is cleared by a
   pid liveness check when background work next asks for admission.
   `heartbeatMs`/`staleClientMs` config and the sweeper are gone.
4. **Task admission unified on the coordinator socket.** The fake UI-dialog
   tunnel (`ctx.ui.input('pi-task:enter:turn')` / `notify('pi-task:release:')`)
   is replaced by `task.enter`/`task.release`, the same mechanism private
   reflections use. A killed task Pi's held step is cleared by `task.cleanup`.
   Task sessions are persisted host-side before Pi opens them.
5. **Event-driven reflection pump.** The 25ms poll (cloning the whole store 40×
   per second) is replaced by run-due-then-wait on a gate wake or the nearest
   retry timer.
6. **Presence writes lock in-process.** `flock` + a fresh Node worker per write
   (and the management UI's copy) are replaced by `proper-lockfile` — the same
   advisory lock Pi uses for settings/auth. Atomic publication and retained
   pending-intent recovery are unchanged.
7. **Small cleanups.** `sendMode` reads only the shared Pi setting the UI writes
   (the unreachable `config.sendMode` fallback is gone); settings reload checks
   private busy state on the host-owned coordinators directly; the unused
   package-level private tool default and `additionalExtensionPaths` are removed;
   the songya README's unimplemented task settings-override section is removed.
8. **Version alignment.** All devDependency pins moved 1.5.2 → 1.6.0, the
   installed production Pi; every suite passes against it.
9. **Retained Go packages.** `packages/{storage,sounds,audio-transcription}` are
   authoritative here and vendored by the audio app (`scripts/update-vendor.sh`).
   Their READMEs now name the real consumer and build commands; their tests are
   self-contained (fixtures restored to `testdata`, documented limit constants)
   so `go test ./...` passes in this checkout.

### Verified, kept as-is

- Chat receipts, delete recovery, the Gate concept, the `Files` guard, songya's
  Go helper, and the web UI's native `queue_update` display are deliberate and
  native-aligned; unchanged.
- `apps/clara-app` (Android) is live (APK download + pairing endpoints).
- `integrations/evolution` is consumed by an external MCP configuration; left in
  place.

### Known pre-existing test issues (not introduced here)

- `clara-chat` "larger root fonts" browser test fails on the clean baseline: the
  usage popup's rem-based fixed positioning overflows at large root fonts.
- `clara-chat` "independent Pi chats" is load-sensitive (passes in isolation,
  intermittently fails under full-suite load) on the clean baseline.
