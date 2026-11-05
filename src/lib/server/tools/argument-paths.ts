import { expandPaths, type PathExpansionContext } from "../core/workspace"
import { getPlaybookByName } from "../playbooks/definitions"

/** Memory content and query values are literal data, never destination paths. */

export function expandToolArguments(
	name: string,
	args: Record<string, unknown>,
	context: string | PathExpansionContext,
): Record<string, unknown> {
	if (name.startsWith("mcp__songya__")) return args
	const mediaPlaybook =
		name === "generate_video"
			? "generate-clara-video"
			: ["generate_image", "edit_image"].includes(name)
				? "generate-clara-image"
				: null
	if (mediaPlaybook)
		return expandToolArguments("run_playbook", { playbook_id: mediaPlaybook, inputs: args }, context)
			.inputs as Record<string, unknown>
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
