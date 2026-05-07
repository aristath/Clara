/**
 * Decides whether a tool's result can be safely deduplicated within a single
 * streamWithTools session. The previous implementation cached every tool —
 * including read_file (returns stale content after a write), db_query (data
 * changes), run_shell (side effects), and MCP calls (opaque semantics).
 *
 * Allow-list only tools whose result is a pure function of arguments and the
 * external network state for the duration of the call. fetch_url is the only
 * built-in that fits today; everything else falls through uncached.
 */
const CACHEABLE_TOOLS = new Set<string>(["fetch_url"])

export function isToolCacheable(toolName: string): boolean {
	return CACHEABLE_TOOLS.has(toolName)
}
