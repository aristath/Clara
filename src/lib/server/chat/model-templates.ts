import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { responseCall } from "../llm/response-engine"

interface ModelTemplate {
	model: string
	template: string
	enabled: boolean
	path: string
	revision: string
}
const directory = () => join(CLARA_DIR, "model-templates")
export function readModelTemplate(model: string, root = directory()): ModelTemplate {
	return responseCall("template-read", [model, root])
}
export function saveModelTemplate(
	model: string,
	template: string,
	enabled: boolean,
	revision: string,
	root = directory(),
): ModelTemplate {
	return responseCall("template-save", [model, template, enabled, revision, root])
}
export function activeModelTemplates(root = directory()): Record<string, string> {
	return responseCall("templates", [root])
}
export function withModelTemplates<T extends object>(request: T): T {
	if ("chat_template" in request || "chat_template_overrides" in request) return request
	const templates = activeModelTemplates()
	return Object.keys(templates).length ? { ...request, chat_template_overrides: templates } : request
}
