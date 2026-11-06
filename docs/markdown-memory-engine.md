# Songya integration

Clara builds [Songya](https://github.com/aristath/songya) from the exact revision
pinned in `tools/go.mod`. `npm run songya:build` produces `.bin/songya-mcp` for
agent tools and `.bin/songya-query` for batched recall and record browsing. Go 1.27+
is required to build them.

Register on the target host after building:

```sh
npm run songya:configure
```

This preserves other settings and registrations. The store defaults to
`~/.clara/memory`; an explicit path can be supplied after `--`. Rerunning without a
path retains the registered store. Restart Core to load the registration.

## Boundaries

Songya’s stdio MCP owns the active memory-writing tools. Clara forwards the stable
invocation identity and supplies the current user when omitted. Explicit users
and `user:"all"` remain available. Structured results retain receipts and diagnostics. All connections use structural
relations; event time has nullable date/earliest/latest fields. Saves expose
`outcome` (`created`, `updated`, `unchanged`) and `changed_fields` separately from
the durable publication status. Unchanged memory saves retain their timestamps.
Partial event-time updates preserve omitted components; explicit component nulls
clear them, and `time:null` clears all event dates. Story relations own
reading order. The bridge forwards this representation without another schema.

The read bridge takes JSON requests for `configuration`, `list`, `read`, `stats` or `recall`.
A recall batch contains individual `{text,limit}` queries and explicit owners.
Clara selects the current user plus `clara`. Both queries and indexed records use
the same Songya configuration and disposable vector cache. One batch scans and
indexes once, without an extra LLM call or conversation-wide query.

`config.json` under the registered store configures `embeddings.model`,
`embeddings.base_url`, optional `embeddings.api_key` and `embeddings.chunk_size`.
The MCP `--config` override also applies to the read bridge. Configuration responses
exclude credentials. Restart the MCP connection after configuration changes.

`memory_maintenance({action:"embed"})` warms the derived index. Markdown remains
authoritative. Changed records and model/endpoint changes receive new cache keys;
damaged vectors rebuild. Automatic injection never uses lexical fallback scores.

See [memory](memory.md) for agent usage and automatic recall. Songya is Clara’s
only long-term memory engine. Conversation notes and chat history remain separate.
