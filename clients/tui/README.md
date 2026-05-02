# Assistant TUI

Keyboard-first local client for the assistant backend, built with Bubble Tea.

Run from the Pi:

```sh
cd /home/aristath/assistant/clients/tui
go run .
```

Build a standalone binary:

```sh
go build -o assistant-tui .
```

Non-interactive connectivity smoke test:

```sh
go run . --smoke
```

Useful environment variables:

- `ASSISTANT_BASE_URL`: backend URL, defaults to `http://127.0.0.1:3000`.
- `ASSISTANT_USER`: optional profile id sent as `X-Assistant-User`.

Keys:

- `Enter`: send message
- `Esc`: cancel active response
- `Ctrl+N`: create chat
- `Ctrl+R`: refresh sessions
- `Ctrl+S`: cycle mode `fast -> balanced -> deep`
- `Up` / `Down`: switch chat session
- `Ctrl+Q` or `Ctrl+C`: quit
