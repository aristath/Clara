# @clara/pipe

Internal TypeScript implementation of the Clara phone wire contract. The
[SPEC](SPEC.md) and reviewed [vectors](vectors) define CLP1 framing, canonical
JSON/checksums, synchronization, idempotent writes, RPC, and streams. Pairing
URLs are v4; this does not change the CLP1 frame magic.

[package.json](package.json) exports source entry points for frames, types,
canonical JSON, changelog, sync client, and vectors. Core edge adapters own
authentication, Cloudflare proxying, and domain dispatch; Kotlin implements
the phone side independently. The retained DHT helpers are not the current
Android Cloudflare connection path.

```sh
# From the repository root
npm run pipe:check
npm test -- packages/clara-pipe
```

Frozen wire semantics require explicit review and a new protocol version for
incompatible changes. When deliberately changing vectors, use
[scripts/regen-vectors.mjs](scripts/regen-vectors.mjs) and verify both language
implementations. Do not regenerate vectors for prose corrections.

See [transport and trust](../../docs/pipe.md), [Android build](../../apps/clara-app/README.md),
and [documentation index](../../docs/README.md).
