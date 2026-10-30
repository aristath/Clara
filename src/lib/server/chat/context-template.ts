import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import type { ContextTemplateSource } from "@clara/shared"

/** Values are strings or presence flags; section guards never evaluate expressions. */
export const CONTEXT_PLACEHOLDERS = [
	"IS_CHAT",
	"PRIVATE_WORKER",
	"NEW_THOUGHT",
	"FOLLOW_UP",
	"RUNTIME_CONTEXT",
	"TOOLS_ENABLED",
	"SPEECH_AVAILABLE",
	"SOUL",
	"USER",
	"SHORTCODES",
	"SOUND_CATALOG",
	"SHORTCODE_ERRORS",
	"SHORTCODE_MANAGEMENT_AVAILABLE",
	"WORKSPACE",
	"SESSION_ID",
	"RECENT_MESSAGES",
	"AGENT_INSTRUCTIONS",
	"ADDITIONAL_INSTRUCTIONS",
	"SKILL_NAME",
	"SKILL",
	"USER_AUTONOMY",
	"INNER_THOUGHT",
	"TODOS",
	"TODOS_AVAILABLE",
	"EVENTS_AVAILABLE",
	"WORKING_MEMORY_AVAILABLE",
	"VOICE_PREFERENCES",
	"MEMORY_ENABLED",
	"EVENTS",
	"ROOM",
	"DISCOVERY_TOOL_NAMES",
	"MEMORY_TAXONOMIES",
	"OMITTED_MESSAGES",
	"PLAYBOOK_ID",
	"PLAYBOOK_CWD",
	"WORKING_MEMORY",
	"CHAT_MESSAGES",
] as const
export type ContextPlaceholder = (typeof CONTEXT_PLACEHOLDERS)[number]
export type ContextValues = Partial<Record<ContextPlaceholder, string | boolean | number>>

export interface ContextTemplate {
	source: ContextTemplateSource
	render: (values: ContextValues, part?: "header" | "runtime" | "newThought") => string
}

export class ContextTemplateError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = "ContextTemplateError"
	}
}

export function compileContextTemplate(text: string, source: ContextTemplateSource): ContextTemplate {
	const known = new Set<string>(CONTEXT_PLACEHOLDERS)
	const tokens = [...text.matchAll(/\{\{([\s\S]*?)\}\}/g)]
	const stack: string[] = []
	let boundary = -1
	const fail = (message: string, index: number): never => {
		throw new ContextTemplateError(
			`Invalid context template ${source.path}:${text.slice(0, index).split("\n").length}: ${message}`,
		)
	}
	for (const token of tokens) {
		const raw = token[1]
		const marker = /^[!#^/]/.test(raw) ? raw[0] : ""
		const name = marker ? raw.slice(1) : raw
		if (!/^[A-Z][A-Z0-9_]*$/.test(name)) fail(`Invalid placeholder ${token[0]}`, token.index)
		if (marker === "!") continue
		if (!known.has(name)) fail(`Unknown placeholder ${token[0]}; read docs/context.md`, token.index)
		if (name === "CHAT_MESSAGES") {
			if (marker || stack.length || boundary >= 0)
				fail("CHAT_MESSAGES must appear exactly once, outside sections", token.index)
			boundary = token.index
			if (text.slice(token.index + token[0].length).trim())
				fail("CHAT_MESSAGES must be the last content in the file", token.index)
		} else if (marker === "#" || marker === "^") stack.push(name)
		else if (marker === "/" && stack.pop() !== name) fail(`Unmatched section ${token[0]}`, token.index)
	}
	if (stack.length) fail(`Unclosed section ${stack.at(-1)}`, text.length)
	if (boundary < 0) fail("Missing final {{CHAT_MESSAGES}} boundary", text.length)
	const remainder = text.replace(/\{\{[\s\S]*?\}\}/g, "")
	if (remainder.includes("{{") || remainder.includes("}}")) fail("Unclosed placeholder delimiters", 0)
	return {
		source,
		render(values, part = "header") {
			const enabled = [true]
			const sections: ("runtime" | "newThought" | undefined)[] = []
			const outputParts: ("header" | "runtime" | "newThought")[] = ["header"]
			const include = () => enabled.at(-1) && outputParts.at(-1) === part
			let cursor = 0,
				output = ""
			for (const token of tokens) {
				if (include()) output += text.slice(cursor, token.index)
				cursor = token.index + token[0].length
				const raw = token[1],
					marker = /^[!#^/]/.test(raw) ? raw[0] : "",
					name = marker ? raw.slice(1) : raw
				const value = values[name as ContextPlaceholder] ?? ""
				if (marker === "#" || marker === "^") {
					const section =
						marker !== "#"
							? undefined
							: name === "NEW_THOUGHT"
								? "newThought"
								: name === "RUNTIME_CONTEXT"
									? "runtime"
									: undefined
					sections.push(section)
					if (section) outputParts.push(section)
					enabled.push(!!enabled.at(-1) && (marker === "^" ? !value : !!value))
				} else if (marker === "/") {
					if (sections.pop()) outputParts.pop()
					enabled.pop()
				} else if (include() && (marker === "!" || name !== "CHAT_MESSAGES"))
					output += marker === "!" ? `{{${name}}}` : String(value)
			}
			return output.trim()
		},
	}
}

export const CONTEXT_TEMPLATE_FILES = {
	chat: "CONTEXT.md",
	subconscious: "CONTEXT_SUBCONSCIOUS.md",
	autonomy: "CONTEXT_SUBCONSCIOUS_AUTONOMY.md",
} as const
export type ContextMode = keyof typeof CONTEXT_TEMPLATE_FILES

/** Read exactly once per assembly. Only an absent mode-specific override selects its shipped default. */
export function loadContextTemplate(
	dataRoot = CLARA_DIR,
	applicationRoot = appRoot(),
	mode: ContextMode = "chat",
): ContextTemplate {
	const filename = CONTEXT_TEMPLATE_FILES[mode]
	const override = join(dataRoot, filename)
	let text: string,
		path = override,
		kind: "default" | "override" = "override"
	try {
		text = readFileSync(override, "utf8")
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			throw new ContextTemplateError(`Cannot read context template ${override}`, { cause: error })
		path = join(applicationRoot, "data", filename)
		kind = "default"
		try {
			text = readFileSync(path, "utf8")
		} catch (cause) {
			throw new ContextTemplateError(`Cannot read default context template ${path}`, { cause })
		}
	}
	return compileContextTemplate(text, { kind, path, sha256: createHash("sha256").update(text).digest("hex") })
}
