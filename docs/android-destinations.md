# Android destinations

Clara can prepare and open standard Android destinations through the same
durable, per-device Clara command queue used by the other phone actions. Every
destination requires an explicit local confirmation. An executed result means
Android accepted or opened the destination; it does not claim that the user
completed a later action in another application.

## Supported destinations

- Installed applications, addressed by an exact Android package name. Android's
  front-door `IntentSender` is used so Clara does not need broad installed-app
  visibility.
- General, Wi-Fi, Bluetooth, location, display, sound, notification, Battery
  Saver, privacy, accessibility, and default-app settings.
- Per-application details and notification settings for an exact package.
- HTTP and HTTPS links in the user's chosen browser.
- Editable email drafts with validated To, Cc, and Bcc recipients, subject, and
  plain-text body. Clara never sends the email.
- A contact previously synchronized with Clara, addressed by Clara's stable
  contact UUID and resolved only through its encrypted local provider link.
- Existing message, call, map, contact-editor, alarm, and timer destinations.

## Authority and validation

Core rejects malformed package names, unknown settings pages, unexpected or
missing per-app package arguments, non-web URL schemes, embedded URL
credentials, malformed contact identifiers, invalid email recipients, duplicate
recipient entries, and oversized content before queueing a command. Android
parses and validates the canonical payload again before showing it.

The confirmation notification displays the exact package, page, URL, contact
scope, or email draft. Its lock-screen public version redacts those details.
Declining is inert. Confirmed email drafts remain editable in the user's chosen
email app, and opening a contact never exposes an Android provider URI to Core.

## Android contracts

- Applications use
  [`PackageManager.getLaunchIntentSenderForPackage`](<https://developer.android.com/reference/android/content/pm/PackageManager#getLaunchIntentSenderForPackage(java.lang.String)>).
- Settings use only documented
  [`Settings` activity actions](https://developer.android.com/reference/android/provider/Settings).
- Web, email, contact, map, messaging, calling, alarm, and timer handoffs use
  documented [common Android intents](https://developer.android.com/guide/components/intents-common).

## Exact calls for Clara

Write/action tools below normally return an async Clara job receipt first.
The described record/command fields are in the executed result. Follow
[phone job and command IDs](android-access.md#how-clara-selects-and-uses-a-phone)
to inspect the accepted job and then the actual phone outcome; reads default
to wait. Do not confuse these two identifiers or repeat an accepted action.

Discover the specific tool with `tools_list({"group":"phone"})`. All accept optional numeric
`device_id`; use [phone selection and status](android-access.md#how-clara-selects-and-uses-a-phone).

- `phone_app_open`: required `package_name`, an exact Android package.
- `phone_settings_open`: required `page`, one of `general`, `wifi`, `bluetooth`,
  `location`, `display`, `sound`, `notifications`, `battery_saver`, `privacy`,
  `accessibility`, `default_apps`, `app_details`, `app_notifications`. The last
  two require `package_name`; the others reject it.
- `phone_link_open`: required `url`, an HTTP(S) URL up to 2048 characters.
- `phone_email_compose`: optional `to`, `cc`, `bcc` address arrays, `subject`
  (up to 500 characters), and `body` (up to 10000). This opens an editable draft.
- `phone_contact_open`: required `contact_id` from the contact search/resolve
  result, not an Android provider URI or a name.
- `phone_document_open`: required `source` (`workspace` or `asset`). Workspace
  requires relative `path`; asset requires `asset_id`. Do not supply both
  source fields or a phone SAF URI.
- `phone_clipboard_read`: no content arguments; it asks the user to share
  clipboard text explicitly. `phone_clipboard_write` requires `text` (up to
  32768 characters), with optional `sensitive` boolean for private text.

Results contain `data.command.id`; inspect its terminal outcome rather than
claiming completion from queue admission. Document opening additionally lets
the user review the verified file before granting a viewer temporary access.

## Verification

Core tests cover canonical serialization, database migration, tool registration,
device scoping, and rejection of unsafe or ambiguous arguments. Android unit
tests cover the independent parser and validation boundary. Instrumented tests
on API 36 verify the real intent fields, private confirmation notifications,
inert denial, durable result reporting, and front-door launch of the exact
installed package.
