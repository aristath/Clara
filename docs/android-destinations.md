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

## Verification

Core tests cover canonical serialization, database migration, tool registration,
device scoping, and rejection of unsafe or ambiguous arguments. Android unit
tests cover the independent parser and validation boundary. Instrumented tests
on API 36 verify the real intent fields, private confirmation notifications,
inert denial, durable result reporting, and front-door launch of the exact
installed package.
