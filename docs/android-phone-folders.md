# Android phone folders

Clara can work with folders on the phone only after the user chooses each root
through Android's Storage Access Framework. The Files surface keeps Clara's box
workspace primary and offers a compact `Clara / Phone` source switch. Choosing
`Phone` does not scan storage or request a media-library permission.

## Authority and lifecycle

Android's `ACTION_OPEN_DOCUMENT_TREE` picker defines the exact accessible tree.
Clara takes the persistable read grant and the write grant only when the
provider supplies it. Provider URIs and document identifiers can disclose local
paths or account names, so linked roots and unfinished text-file state are
encrypted with an Android Keystore key before entering private storage. They do
not cross Clara Pipe and are excluded from backup.

The grant survives process death, reboot, and compatible APK replacement.
Every operation re-checks Android's current persisted permission and verifies
that the target document belongs to the selected tree. A moved folder, removed
grant, unavailable provider, malformed response, or unauthenticated local state
is shown as a recoverable failure instead of making the folder disappear.
Choosing the folder again repairs its link. Unlinking releases Android's grant
without deleting files. Unpairing releases every linked-tree grant and removes
its encrypted metadata and unfinished drafts.

Android 11 and later deliberately prevent the system picker from granting
storage roots, `Download`, `Android/data`, and `Android/obb`; Clara does not try
to bypass those platform boundaries.

## File workflow

Within a linked tree Clara can:

- browse and search the selected root and its descendants;
- read and edit bounded UTF-8 text files inside Clara;
- open or edit a file in another Android application with a temporary scoped
  grant;
- share a file;
- create folders and UTF-8 text files;
- rename and delete items when the provider advertises those operations; and
- stage a selected file in Clara's existing durable workspace upload queue.

Read-only providers never expose write controls. A failed in-app text write
attempts to restore the original bytes before reporting the failure. Text edits
are limited to 2 MiB; larger or non-UTF-8 content remains available through an
external application. Unsaved edits persist as per-document encrypted drafts.
If a file changes outside Clara while a draft exists, Save remains disabled
until the user explicitly chooses the saved draft. Back navigation asks whether
to keep or discard unfinished work.

Directory reads are off the main thread and bounded at 10,000 entries per view
to keep a malicious or extreme provider from exhausting the phone. The UI says
when that safety boundary is reached instead of silently presenting the result
as complete.

Uploading never gives Clara Core general access to the phone tree. The selected
file is copied into the same bounded, resumable, app-private staging used by
other Android uploads, then transferred through the authenticated Cloudflare Pipe.
Interrupted uploads remain retryable and are deleted locally only after Core
acknowledges them or the user discards them.

## What Clara receives

The browsing/editing actions in this guide belong to the Android Files UI.
They are not model tools that give Core access to the selected tree. Clara can
inspect a file only after the user uploads it or explicitly supplies its content.
Core filesystem paths and `@/` refer to Clara's host, not the phone's SAF folders.

## Verification

Unit tests cover filename policy, text classification, and safe failure copy.
Android provider tests exercise real persisted URI grants, tree containment,
read-only behavior, browse, UTF-8 read/write, create, rename, delete, permission
loss, authenticated-state corruption, unpair cleanup, and durable upload cleanup.
Compose tests cover linked and revoked roots, navigation, editing, upload,
creation, rename, deletion, process-restored drafts, concurrent external edits,
and the explicit keep/discard path.
