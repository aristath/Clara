import { calculationQuery } from "./agenda-engine"
import { notifyEventChange } from "../events/store"
import type { ToolContext, ToolResult } from "../tools/types"

/** Definitions stay with the legacy registry until M3; Go owns tool policy. */
export async function executeAgendaTool(
	name: string,
	args: Record<string, unknown>,
	source: { directory?: string; handle?: string },
	ctx?: ToolContext,
): Promise<ToolResult> {
	const signal = name === "event_query" || name.startsWith("cooking_") ? ctx?.signal : undefined
	signal?.throwIfAborted()
	const result = await calculationQuery<ToolResult>(
		"agenda-tool",
		{
			op: name,
			args: name.startsWith("cooking_")
				? args
				: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, value ?? null])),
			...source,
			...(name.startsWith("todo_") ? { now: Date.now() } : {}),
		},
		signal,
	)
	if (
		result.ok &&
		[
			"event_item_add",
			"event_item_change",
			"event_item_remove",
			"todo_add",
			"todo_change",
			"todo_complete",
			"todo_remove",
		].includes(name)
	)
		notifyEventChange()
	return result
}
