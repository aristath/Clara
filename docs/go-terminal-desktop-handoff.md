# Native terminal and desktop hosting

M5.8 is complete. Runtime release `df1475283770b44bd215ee9cce4a3d4c756156b6` is merged, pushed, built, deployed and verified.
TS reference: `d6d406403914d828e8fb3e5141775ace85078689`.

## Ownership and contracts

1. Core's auth boundary owns Origin, cookie/profile and expected-user admission
   for terminal and desktop upgrades. Service tokens cannot open these sockets.
   The native mobile gateway still owns paired-device expiry/revocation and
   trusted headers for remote sessions.
2. Terminal upgrades use a protected Unix connection to the retained native
   executor, preserving the actual toolbox environment. That owner obtains the
   workspace from Core's existing native settings/path owner and runs one native
   process worker per connection. The executor prepares the original workspace
   directory identity in its own environment; the worker pins that directory
   before admission. Missing/substituted sources never fall back to HOME, while
   valid configured symlinks retain their behavior. Process-runtime owns shell
   admission, PTY modes, input, resize, acknowledgements, output and process-group cleanup.
3. Core and executor loss close the existing connection/control pipes. Worker
   loss uses its original recorded PID/start identity for native cleanup. No
   connection or command is replayed, and no terminal journal is introduced.
4. Core directly owns desktop configuration and the full Guacamole handshake,
   version negotiation, Unicode instruction framing, graphics and permitted
   client operations. Destinations and credentials come only from the existing
   operator configuration. Shared-directory guards reuse the existing native
   observations. Missing/invalid configuration denies access; substituted known
   storage cannot grant access. Configuration reads pin the original shared
   directory through storage. Bounded writes release stalled peers without
   introducing another input/output queue.
5. Browser Guacamole and terminal libraries remain browser capabilities. The
   independent guacd/RDP services, Android platform and inference services keep
   their own ownership. No provisioner or operator credentials are changed.

The TS terminal/desktop hosts, desktop route/config/protocol modules and shared
Node upgrade router are removed. Current browser coverage reaches the native
owners. Its Guacamole framing helper exists only as a controlled external TCP
peer, and the existing disposable Go host controls socket interruption for
reconnect tests. No test control is compiled into the production application.

## Validation and release

Native desktop checks cover Unicode fragmentation, malformed/bounded framing,
account restrictions, server-only credentials, original storage recovery,
combined ready/graphics messages, clipboard and disconnect cleanup. Browser
terminal checks cover PTY continuity, resize, Unicode, independent tabs and
logout. A browser handshake-override check exposed premature TCP closure; its
unchanged assertion passes after preserving the policy close handshake.

Actual proxy, execution-owner and terminal-worker SIGKILL checks pass with Node
unavailable. Normal disconnect and each owner loss clean up the original
signal-ignoring shell without replaying input. Native acknowledgement checks
preserve the full 1 MiB output, stop at the existing outstanding window, and
resume even when pasted input is blocked behind that output. The four terminal
transport tests were moved from the retired Node adapter into current native
coverage; its remaining eleven finite-command checks pass.

The review found unbounded input growth behind a blocked shell; the process
owner now applies its existing 8 MiB memory safeguard to that queue and cleans
up on overflow. A stalled desktop gateway also has bounded writes and releases
its disconnected browser. Regression checks pass.

Validation includes the full application run (2,583 checks before retiring four
Node terminal cases; 2,579 retained application checks), all native modules with
race tests and vet, and affected checks after source-review corrections. The
full browser run passed 165 checks with one pre-existing skip and one stale
fixture import; correcting that import passes its unchanged check, completing
166 checks. The simplified socket-interruption fixture and final desktop
corrections pass all 32 affected browser checks. All four final source reviews
are clear on the same unchanged candidate, integrated with main `d7db4d448`.
The normal formatting, lint, type, documentation and production-build hooks
passed. The committed tree is exactly the reviewed candidate
`aea6ce0f5600f78d5b8447d194166d65d5cb55dd`.

## Production release

The full handover waited for useful image/playbook work and stopped new
interactive admissions without interrupting existing sessions. Original native
observations and authentication guards were restored before replacement Core
started. Completed admission/execution receipts were checked against their
canonical completed or cancelled runs and transferred intact, including cancellation results;
none were discarded or replayed.

One brief verification passed for the exact installed/running artifacts,
health, normal chat admission, native interactive admission/availability and
served terminal/desktop/browser assets. It launched no PTY, desktop session,
model request or user notification. Runtime probing stopped after that proof.

Independent Songya, inference-router and Sentinel services and existing service
overrides were preserved. Installation wrote only application artifacts and
versioned service templates.

This documentation record changes no runtime code and requires no second restart.
