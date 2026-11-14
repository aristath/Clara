# Native application coverage

M7.5 is complete.
Implementation baseline: `a9309f203e896dfe2fcb4d9883b18fd85bb09c78`.
Source review references: TS bridge predecessor
`938f8a3a8ae186e9b039732395dc30919614aa83` and Node lifecycle predecessor
`0a099f6d721d214ab79f74bc0721b487dc9f610d`. They are read directly, never
executed or retained as an alternative implementation.

## Current coverage and owners

| Flow                                           | Existing current checks and owners                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup, signals, drain and retained execution | Core launcher, lifecycle and execution-provider tests; native boot/process-loss tests; actual production command acceptance                       |
| Authentication and profile isolation           | Core auth/mobile/notification tests and `src/server/go-host.test.ts`; mobile/privacy browser checks                                               |
| Chat, tools, agents and accepted publication   | Core chat integration and domain invocation/agent/recovery tests; chat-send, context-recovery and Go-host browser checks                          |
| Editable JavaScript and native helpers         | Core playbook boot/generation tests and native playbook-runtime tests                                                                             |
| Background work and scheduling                 | Core automation, calendar, memory, thinking and SOUL boot tests; domain scheduling, follow-up, compaction and cancellation checks                 |
| Notifications                                  | Core registration/profile/revocation/replacement checks; conversations delivery/Firebase tests using controlled providers; browser/worker checks  |
| Devices and media                              | Core audio process-loss tests, native display/physical display checks with controlled devices, media ownership/codec tests and browser uploads    |
| Browser interaction and reconnect              | Shipped-page browser checks for drafts, workers, editing, mobile, sockets and navigation; public Core/browser integration and retained PTY checks |

The earlier bridge retirement reconciled meaningful assertions from the removed
TS suites with native and retained browser checks. This work reuses that coverage;
it does not recreate old transports or freeze historical outputs. The
[bridge handoff](go-bridge-retirement-handoff.md) records that boundary.

## Fixture changes

Ordinary API/browser integration fixtures now use the production Go executor.
Only the publication-fault tests in Go-host and chat-send opt into their existing
finite observation relay. That relay retains the real native provider and no
Node application state or recovery policy. Clock/socket controls remain isolated
in the compiled test host; ordinary Core integration uses the production entry.

Native roles use the same disposable home and a small program directory without
Node/npm. Login shells restore that directory after system profile loading.
The browser/test driver keeps its own environment. UI component checks likewise
launch their Go presentation host without Node on its program path. Native
notification/Firebase checks explicitly run without external programs and use
controlled providers. Fixture teardown retains its deliberate interruption
semantics; production shutdown is checked through the actual native launcher.
Redundant clock/socket selection flags are combined.

These are test-environment changes, not production restrictions on user commands
or independent MCP/services. Application owners, permissions, defaults, canonical
stores and queues are unchanged. There is no new deployment/test platform or
application authority. Shared application filesystem mechanics remain in storage.

Actual launcher acceptance found that Core replacement restored a completed
playbook admission as an unfinished write while its surviving caller stayed
alive. The existing retained-write classification now leaves that completed
reply in the execution owner without adding it to pending publication. The
regression checks Core replacement, original reply/receipt preservation, one
accepted effect and successful full drain. Active queue work still drains
through its existing owner.

The final history-page button now uses native `hidden` binding. Alpine’s delayed
`x-show` hide could otherwise remove its height after the reading-position
correction. The existing paging, full-history and draft assertions are unchanged.

Browser reconnect checks wait for the native `hello` frame, rather than merely
counting an attempted socket connection. Draft preservation and a subsequent
real chat verify that recovery is usable before another request is sent.

## Validation and release

The workstation gate passed native filesystem/race/vet and 314 unit checks.
Affected native/domain/notification checks passed again after the drain fix;
the regression first reproduced the pending-admission failure. All 84 active
browser cases pass across the initial and affected runs, including the complete
29-case chat file after the paging fix. The existing optional Android case
remains inactive; no new skips or relaxed assertions were added. Four affected
presentation checks cover composing, drafts, message rendering and lifecycle.
Normal types/lint/build checks pass. Original failures and their corrected
results remain in the external evidence directory.

A separate workstation acceptance launches the actual `.bin/core --run` with
both production roles inside a disposable mount namespace. Operator home/NVM
and application `node_modules` are unavailable; system Node/npm executables,
when present, are hidden. Browser and controlled model/phone providers run
outside that namespace. Real shell and editable-JavaScript checks verify Node
cannot execute. The actual application completes chat, five tool results,
a nested agent, one playbook effect, file access, local notification publication,
uploads, controlled phone attention and profile isolation. After killing Core,
the browser receives a new native hello, retains its draft and completes another
chat through the surviving executor. Full launcher shutdown then completes
normally. No real inference, notification send or physical device is used.
The final template change was included in an affected acceptance run.

Background scheduling/recovery and Firebase provider behavior use the existing
native controlled tests; the launcher check does not wait for production timers
or contact real integrations. Ordinary integration fixtures restrict program
lookup; the mount-namespace acceptance additionally removes absolute Node/NVM
access. Independent MCP and application services are never disabled.

All four reviews are clear on unchanged integrated tree `875dd837a`.
Normal commit hooks preserved that tree. Runtime release
`b87564fe9137b13156c16e317eaf7dd796856a5a` is merged, pushed, built from exact
committed source on Clara, deployed and verified. The single final check proved
both running binaries, health, restored admission, native owner/media reads,
the served paging template and all seven entry assets. Runtime probing stopped
when it passed. No production tests or qualification workloads were run.

The native lifecycle drained accepted work while both owners stayed available.
Original storage/auth observations were restored before Core startup. Original accepted outcomes
were preserved without replay, invented acknowledgement or repair.
Settings/workflow files, independent services, installed updater templates
and service overrides were preserved. No deployment backups, updater execution
or host/container changes were made.

The task worktree/branch and unused production build/operators were removed;
other worktrees and unrelated edits were preserved. The documentation closure is
separate from the verified runtime release and requires no extra restart or
runtime probes. M7.6–M7.8 remain separately tracked; issues required to complete
this boundary are fixed here.
