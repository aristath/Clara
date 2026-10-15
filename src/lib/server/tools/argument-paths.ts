import { expandPaths, type PathExpansionContext } from "../core/workspace"
import { getPlaybookByName } from "../playbooks/definitions"

/** Memory content and query values are literal data, never destination paths. */
const VERBATIM_TOOLS = new Set([
	"legacy_memory_prepare",
	"legacy_memory_store",
	"memory_record",
	"memory_query",
	"memory_vocabulary",
	"memory_graph",
	"remember_memory",
	"search_memories",
	"list_memories",
	"query_memory_ids",
	"update_memory",
	"delete_memory",
])

export function expandToolArguments(
	name: string,
	args: Record<string, unknown>,
	context: string | PathExpansionContext,
): Record<string, unknown> {
	if (VERBATIM_TOOLS.has(name)) return args
	if (
		name !== "run_playbook" ||
		typeof args.playbook_id !== "string" ||
		!args.inputs ||
		typeof args.inputs !== "object" ||
		Array.isArray(args.inputs)
	)
		return expandPaths(args, context)
	const verbatim = getPlaybookByName(args.playbook_id)?.verbatimInputs ?? []
	if (!verbatim.length) return expandPaths(args, context)
	const inputs = args.inputs as Record<string, unknown>
	const preserved: Record<string, unknown> = {},
		expandable: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(inputs)) (verbatim.includes(key) ? preserved : expandable)[key] = value
	const expanded = expandPaths({ ...args, inputs: expandable }, context)
	return { ...expanded, inputs: { ...expanded.inputs, ...preserved } }
}
