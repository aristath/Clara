# @clara/shared

Internal TypeScript contracts used by Core and the React app.
Exports point to source files; this is a private npm workspace, not a separately
published SDK. [package.json](package.json) is the export map.

- [types.ts](src/types.ts): API, settings, chat stream, and shared domain shapes.
- [chat-content.ts](src/chat-content.ts): content editing and attachment helpers.
- [display-content.ts](src/display-content.ts): read-only historical inline tool trace compatibility.
- [client.ts](src/client.ts): HTTP client and authenticated asset/stream handling.
- [streams.ts](src/streams.ts): structured chat event parsing/encoding.
- [slash-commands.ts](src/slash-commands.ts): web command metadata/parsing.
- [index.ts](src/index.ts): public workspace entry exports.

Run `npm run shared:check` from the root, and `npm test -- packages/clara-shared`
for focused tests. Root build/tests verify consumers; do not change a shared
shape without checking server and web consumers, including the Android WebView.

See [interfaces](../../docs/interfaces.md), [API](../../docs/api.md),
and [documentation maintenance](../../docs/documentation.md).
