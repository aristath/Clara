# Handoff

## Completed this session
- Fixed session switch crash during streaming (Chat.svelte)
- Added `sessionId === activeId` guards at all `messages[assistantIdx]` access points
- Stream now breaks cleanly when user switches sessions mid-response
- Committed with .ergon.studio/ (HANDOFF + scratchpad)

## In progress
- None

## Decisions pending
- None

## Start here next session
- Test: send a message, switch sessions during streaming, verify no crash and graceful bail-out

## Watch out for
- The guard is defensive — it prevents the crash but abandons the partial response. This is intentional: you can't persist a response to a session you've left.
