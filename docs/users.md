# User profiles and authentication

Profiles are local users of one Clara runtime. The default ID comes from
`CLARA_USER_ID`, then `CLARA_DEFAULT_USER`, then `user-1`.
[users.ts](../src/lib/server/core/users.ts) normalizes IDs to lowercase letters,
digits, underscores, and hyphens. The reserved `clara` scope owns internal global
history and cannot be a login profile.

## Ownership

The registry is `~/.clara/shared/users.json`. Configured profiles and discovered
`~/.clara/users/` directories contribute to the list. Entries contain labels and
salted PIN hashes. The active request user is held in `AsyncLocalStorage` rather
than one process-wide mutable selection.

Sessions, queued messages, assets, preferences, notification history,
automations, and phone records belong to the user's directory/database.
Device settings live in `shared/settings.json`; see [device settings](device-settings.md).
Versioned `SOUL`/`USER` contents live in each profile's `identity/` directory;
see [identity](identity.md). Authentication and pairing use `shared/auth.json` and
`shared/paired-devices.json`; see [authentication storage](authentication-storage.md).
Shared status uses `shared/status.json`.
Events/todos are shared. Semantic memory defaults to the shared `clara` backend
scope. See [storage](storage.md).

## Login

[auth.ts](../src/lib/server/core/auth.ts) implements four-digit PIN login.
Profiles without a configured PIN use `0000`. Three failed attempts lock login
for three hours. Successful login issues an HMAC-signed `clara_auth` cookie and
`clara_user` cookie with a one-year lifetime.

`GET /api/auth/status` returns login state and public profile labels.
`POST /api/auth/login` accepts `userId` and `pin`; `/api/users/active` uses the
same login contract. `POST /api/auth/logout` clears cookies. Authenticated
`PUT /api/users/me` updates label/PIN. User preferences use
`/api/settings/user-preferences` without rewriting device settings. `userId` and
`pin` are strings; keep leading zeroes in a PIN. Profile update accepts optional
`label` and `pin`; an omitted or empty PIN keeps the existing one. Logging out
clears browser cookies, not the profile or its stored content. These are client
HTTP operations, not model tools to impersonate a different user.

## Service and phone identity

Trusted requests use `X-Clara-Service-Token` or a Bearer token from
`~/.clara/shared/service-auth.json`, with optional `X-Clara-Service-User`.
An authenticated browser user takes precedence over that service-user header.
Memory routes, `/api/chat/media`, and `/api/playbook-queue` additionally accept
verified local internal requests. See [API authentication](api.md#authentication).

Phone pairing binds an Ed25519 device key to a user. Pipe authentication derives
the user/device scope; payload fields cannot impersonate another paired device.
See [Pipe](pipe.md) for revocation and the transport's actual trust boundary.

Private-chat locking adds a session boundary; see [chat](chat.md).
Profile-scoped UI access does not sandbox host file/shell tools: their OS
permissions are the Clara process owner's permissions.
