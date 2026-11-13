import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import type { ContextTemplateSource } from "../../../../apps/clara-ui/src/browser/index.js"
import registry from "../../../../packages/chat-context/context-templates.json" with { type: "json" }
import { contextCall } from "./context-engine"

export const CONTEXT_PLACEHOLDERS = registry.placeholders
export type ContextPlaceholder = (typeof CONTEXT_PLACEHOLDERS)[number]
export type ContextValues = Partial<Record<ContextPlaceholder, string | boolean | number>>
export const CONTEXT_TEMPLATE_FILES = registry.files
export type ContextMode = keyof typeof CONTEXT_TEMPLATE_FILES

export interface ContextTemplate {
	text: string
	source: ContextTemplateSource
	render: (values: ContextValues, part?: "header" | "runtime" | "conversationNote" | "newThought") => string
}
export class ContextTemplateError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = "ContextTemplateError"
	}
}
function templateCall<T>(op: string, args: unknown[]): T {
	try {
		return contextCall<T>(op, args)
	} catch (error) {
		if (
			error instanceof Error &&
			/^(Invalid context template|Cannot read (default )?context template)/.test(error.message)
		)
			throw new ContextTemplateError(error.message, { cause: error })
		throw error
	}
}
function templateSnapshot(text: string, source: ContextTemplateSource): ContextTemplate {
	return {
		text,
		source,
		render: (values, part = "header") => templateCall("context-template-render", [text, source, values, part]),
	}
}
export function compileContextTemplate(text: string, source: ContextTemplateSource): ContextTemplate {
	templateCall("context-template-compile", [text, source])
	return templateSnapshot(text, source)
}
export function loadContextTemplate(
	dataRoot = CLARA_DIR,
	applicationRoot = appRoot(),
	mode: ContextMode = "chat",
): ContextTemplate {
	const { text, source } = templateCall<{ text: string; source: ContextTemplateSource }>("context-template-load", [
		dataRoot,
		applicationRoot,
		mode,
	])
	return templateSnapshot(text, source)
}
