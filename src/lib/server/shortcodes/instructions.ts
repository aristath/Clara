import type { RecipeSnapshot } from "./recipes"
export function shortcodeInstructions(snapshots: readonly RecipeSnapshot[]): string {
	const lines: string[] = []
	for (const { recipe: r } of snapshots) {
		if (r.usage) {
			lines.push(`\n${r.usage}`)
			continue
		}
		lines.push(
			`\n<${r.name}> — ${r.description}`,
			`Minimal: ${r.has_content ? `<${r.name}>your content</${r.name}>` : `<${r.name}/>`}`,
			`Continuation after result: ${r.continue_on_result ? "yes" : "no; receipt is available on the next generation"}.`,
			`Content: ${r.has_content ? "text inside the element" : "none"}. Display: ${r.show_content ? `content remains visible${r.hide_content_prop ? ` unless ${r.hide_content_prop}=true` : ""}` : "content is hidden; results may be attached"}.`,
		)
		for (const [name, p] of Object.entries(r.props))
			lines.push(
				`  ${name}: ${p.type}; default=${JSON.stringify(p.default)}${p.omit_if_default ? "; default omits mapped arguments so the target supplies its default" : ""}${p.valid_options ? `; allowed=${JSON.stringify(p.valid_options)}` : ""}${p.description ? `; ${p.description}` : ""}`,
			)
		for (const example of r.examples) lines.push(`Example: ${example}`)
	}
	return lines.join("\n")
}
