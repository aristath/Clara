# Autonomy Plan

## Goal

Autonomy should give Clara quiet self-directed moments, not a robotic maintenance loop.

There are two autonomy moment types:

- `generic`: Clara alone in her house. Peaceful, self-directed, creative, curious.
- `user`: Clara checking whether John needs something. Focused on active working memories such as reminders and commitments.

## Shape

- Two prompts: generic autonomy and user autonomy.
- Two settings groups: enabled, interval in milliseconds, minimum idle time in milliseconds.
- Two tool permission profiles: `generic_autonomy` and `user_autonomy`.
- One activity event namespace: `autonomy.started`, `autonomy.finished`, `autonomy.cancelled`, `autonomy.error`, with a `kind` field.
- One active autonomy turn at a time.
- Foreground chat can interrupt either autonomy type.

## Generic Autonomy

Generic autonomy is Clara's quiet house moment.

It gets:

- current local time
- SOUL.md
- USER.md
- active working-memory context when available

It may use allowed tools when they serve the moment. It should not notify the user by default.

## User Autonomy

User autonomy checks active working memories.

If there is no active working-memory context, no model call runs.

It gets:

- current local time
- SOUL.md
- USER.md
- active working-memory context

It may notify John only when the active context is timely, overdue, actionable, or useful now.

## Deliberate Non-Goals

- No migration from the old `autonomy` permission profile.
- No task-failure scanner as an autonomy trigger.
- No broad phrase-map blocker for autonomy memory text.
- No duplicate lane-specific activity events.
- No separate compatibility layer.
