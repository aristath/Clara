import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { responseCall } from "../llm/response-engine"

export function withModelTemplates<T extends object>(request: T): T {
	if ("chat_template" in request || "chat_template_overrides" in request) return request
	const templates = responseCall<Record<string, string>>("templates", [join(CLARA_DIR, "model-templates")])
	return Object.keys(templates).length ? { ...request, chat_template_overrides: templates } : request
}
