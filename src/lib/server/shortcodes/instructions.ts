import { llmString } from "../llm/strings"
import type { RecipeSnapshot } from "./recipes"
export function shortcodeInstructions(
	snapshots: readonly RecipeSnapshot[],
	errors: readonly string[] = [],
	managementAvailable = true,
): string {
	const lines = [
		llmString("shortcodes.instructions"),
		llmString(managementAvailable ? "shortcodes.management" : "shortcodes.management_unavailable"),
	]
	if (!snapshots.length) lines.push(llmString("shortcodes.empty"))
	for (const { recipe: r } of snapshots) {
		if (r.usage) {
			lines.push(`\n${r.usage}`)
			continue
		}
		lines.push(
			`\n<${r.name}> — ${r.description}`,
			`Minimal: ${r.has_content ? `<${r.name}>your content</${r.name}>` : `<${r.name}/>`}`,
			`Continuation after result: ${r.continue_on_result ? "yes" : "no; receipt is available on the next generation"}.`,
			`Content: ${r.has_content ? "text inside the element" : "none"}. Display: ${r.show_content ? "content remains visible" : "content is hidden; results may be attached"}.`,
		)
		for (const [name, p] of Object.entries(r.props))
			lines.push(
				`  ${name}: ${p.type}; default=${JSON.stringify(p.default)}${p.omit_if_default ? "; default omits mapped arguments so the target supplies its default" : ""}${p.valid_options ? `; allowed=${JSON.stringify(p.valid_options)}` : ""}${p.description ? `; ${p.description}` : ""}`,
			)
		for (const example of r.examples) lines.push(`Example: ${example}`)
	}
	if (errors.length)
		lines.push("\nUnavailable/invalid recipes (use ordinary tools or repair the definition):", ...errors)
	return lines.join("\n")
}
