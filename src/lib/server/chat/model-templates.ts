import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic"

const directory = () => join(CLARA_DIR, "model-templates")
export function templateFile(model: string, root = directory()): string {
	if (!model.trim() || model.length > 512) throw new Error("A model ID is required")
	return join(root, `${encodeURIComponent(model)}.jinja`)
}
function read(path: string): string | null {
	assertRealDirectory(join(path, ".."))
	if (!existsSync(path)) return null
	const stat = lstatSync(path)
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Model templates must be regular files")
	return readFileSync(path, "utf8")
}
export function readModelTemplate(model: string, root = directory()) {
	const path = templateFile(model, root)
	const active = read(path),
		disabled = read(`${path}.disabled`)
	const template = active ?? disabled ?? ""
	const enabled = active !== null
	return {
		model,
		template,
		enabled,
		path,
		revision:
			active === null && disabled === null
				? "missing"
				: createHash("sha256")
						.update(JSON.stringify([enabled, template]))
						.digest("hex"),
	}
}
export function saveModelTemplate(
	model: string,
	template: string,
	enabled: boolean,
	revision: string,
	root = directory(),
) {
	const current = readModelTemplate(model, root)
	if (revision !== current.revision) throw new Error("Template changed; reload before saving")
	const target = current.path + (enabled ? "" : ".disabled")
	writeAtomicFile(target, template)
	rmSync(current.path + (enabled ? ".disabled" : ""), { force: true })
	return readModelTemplate(model, root)
}
export function activeModelTemplates(root = directory()): Record<string, string> {
	assertRealDirectory(root)
	if (!existsSync(root)) return {}
	return Object.fromEntries(
		readdirSync(root)
			.filter((name) => name.endsWith(".jinja"))
			.map((name) => {
				const model = decodeURIComponent(name.slice(0, -6))
				return [model, read(templateFile(model, root))!]
			}),
	)
}
export function withModelTemplates<T extends object>(request: T): T {
	if ("chat_template" in request || "chat_template_overrides" in request) return request
	const overrides = activeModelTemplates()
	return Object.keys(overrides).length ? { ...request, chat_template_overrides: overrides } : request
}
