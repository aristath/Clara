import manifest from "../../../../data/himalaya/commands.json"
import { readFileSync } from "node:fs"
import {
	runHimalaya,
	himalayaProcessStatus,
	himalayaProcessInput,
	himalayaProcessCancel,
	type HimalayaRunOptions,
} from "../integrations/himalaya"
import { requiredStringArg, type BuiltinTool } from "./types"

export interface HimalayaArgument {
	property: string
	type: string
	multiple: boolean
	required: boolean
	flag?: string
	position?: number
	choices?: string[]
	minItems?: number
	switch?: boolean
}
export interface HimalayaCommand {
	name: string
	path: string[]
	arguments: HimalayaArgument[]
}
export const himalayaCommands: HimalayaCommand[] = manifest.commands
const transportProperties = {
	stdin: { type: "string", description: "" },
	stdin_base64: { type: "string", description: "" },
	timeout_seconds: { type: "number", minimum: 0, description: "" },
	background: { type: "boolean", description: "" },
	cwd: { type: "string", description: "" },
}

/** Keep positional IDs opaque and pass every option as argv, including embedded shell syntax. */
export function himalayaArgv(command: HimalayaCommand, input: Record<string, unknown>): string[] {
	const allowed = new Set([...command.arguments.map((a) => a.property), ...Object.keys(transportProperties)])
	for (const key of Object.keys(input)) if (!allowed.has(key)) throw new Error(`Unknown argument ${key}`)
	const flags: string[] = []
	const positional: { index: number; values: string[] }[] = []
	for (const arg of command.arguments) {
		const value = input[arg.property] ?? (arg.property === "json" ? true : undefined)
		if (value === undefined || value === null) {
			if (arg.required) throw new Error(`${arg.property} is required`)
			continue
		}
		if (arg.switch) {
			if (typeof value !== "boolean") throw new Error(`${arg.property} must be a boolean`)
			if (value && arg.flag) flags.push(arg.flag)
			continue
		}
		const values = arg.multiple ? value : [value]
		if (!Array.isArray(values)) throw new Error(`${arg.property} must be an array`)
		if (arg.required && !values.length) throw new Error(`${arg.property} must not be empty`)
		const encoded = values.map((item: unknown) => {
			const valid =
				arg.type === "integer"
					? (typeof item === "number" && Number.isSafeInteger(item)) ||
						(typeof item === "string" && /^[+-]?\d+$/.test(item))
					: typeof item === arg.type && (typeof item !== "number" || Number.isFinite(item))
			if (!valid) throw new Error(`${arg.property} must contain ${arg.type} values`)
			const text = String(item)
			if (text.includes("\0")) throw new Error(`${arg.property} must not contain NUL`)
			if (arg.choices && !arg.choices.includes(text))
				throw new Error(`${arg.property} must be one of ${arg.choices.join(", ")}`)
			return text
		})
		if (arg.flag) for (const item of encoded) flags.push(`${arg.flag}=${item}`)
		else positional.push({ index: arg.position ?? 0, values: encoded })
	}
	const tail = positional.sort((a, b) => a.index - b.index).flatMap((a) => a.values)
	return [...command.path, ...flags, ...(tail.length ? ["--", ...tail] : [])]
}

function argumentSchema(argument: HimalayaArgument): Record<string, unknown> {
	const scalar =
		argument.type === "integer"
			? { anyOf: [{ type: "integer" }, { type: "string", pattern: "^[+-]?\\d+$" }] }
			: {
					type: argument.type,
					...(argument.choices
						? {
								enum:
									argument.type === "boolean"
										? argument.choices.map((value) => value === "true")
										: argument.choices,
							}
						: {}),
				}
	return argument.multiple
		? {
				type: "array",
				items: scalar,
				minItems: argument.required ? Math.max(1, argument.minItems ?? 0) : 0,
				description: "",
			}
		: { ...scalar, description: "" }
}

function commandTool(command: HimalayaCommand): BuiltinTool {
	return {
		name: command.name,
		definition: {
			type: "function",
			function: {
				name: command.name,
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						...Object.fromEntries(command.arguments.map((a) => [a.property, argumentSchema(a)])),
						...transportProperties,
					},
					required: command.arguments.filter((a) => a.required).map((a) => a.property),
				},
			},
		},
		execute: (input, ctx) =>
			runHimalaya(
				himalayaArgv(command, input),
				{
					...(input as HimalayaRunOptions),
					interactive: command.path[0] === "configure",
				},
				ctx?.signal,
			),
	}
}

function helper(
	name: string,
	properties: Record<string, unknown>,
	required: string[],
	execute: BuiltinTool["execute"],
): BuiltinTool {
	return {
		name,
		definition: {
			type: "function",
			function: {
				name,
				description: "",
				parameters: { type: "object", properties, required, additionalProperties: false },
			},
		},
		execute,
	}
}
export const himalayaTools: BuiltinTool[] = [
	...himalayaCommands.map(commandTool),
	helper("himalaya_version", {}, [], (_args, ctx) => runHimalaya(["--version"], {}, ctx?.signal)),
	helper(
		"himalaya_help",
		{ command: { type: "array", items: { type: "string" }, description: "" } },
		[],
		(args, ctx) => {
			const path = args.command ?? []
			if (
				!Array.isArray(path) ||
				!path.every((item) => typeof item === "string" && /^[a-z][a-z0-9-]*$/.test(item))
			)
				throw new Error("command must contain command names")
			if (!himalayaCommands.some((c) => path.every((item, index) => c.path[index] === item)))
				throw new Error("Unknown Himalaya command")
			return runHimalaya([...(path as string[]), "--help"], {}, ctx?.signal)
		},
	),
	helper("himalaya_process_status", { process_id: { type: "string", description: "" } }, ["process_id"], (args) =>
		himalayaProcessStatus(requiredStringArg(args.process_id, "process_id")),
	),
	helper(
		"himalaya_process_input",
		{
			process_id: { type: "string", description: "" },
			input: { type: "string", description: "" },
			close: { type: "boolean", description: "" },
		},
		["process_id", "input"],
		(args) => {
			if (args.close !== undefined && typeof args.close !== "boolean") throw new Error("close must be a boolean")
			if (typeof args.input !== "string") throw new Error("input must be a string")
			return himalayaProcessInput(
				requiredStringArg(args.process_id, "process_id"),
				args.input,
				args.close === true,
			)
		},
	),
	helper("himalaya_process_cancel", { process_id: { type: "string", description: "" } }, ["process_id"], (args) =>
		himalayaProcessCancel(requiredStringArg(args.process_id, "process_id")),
	),
]

const replyCommand = himalayaCommands.find((c) => c.name === "himalaya_message_reply")!
const replyAll = commandTool({ ...replyCommand, name: "himalaya_message_reply_all" })
if (replyAll.definition.type === "function") {
	const properties = replyAll.definition.function.parameters?.properties as Record<string, unknown>
	properties.self_addresses = { type: "array", items: { type: "string" }, description: "" }
}
replyAll.execute = async (input, ctx) => {
	const { self_addresses: selfAddresses = [], ...args } = input
	if (!Array.isArray(selfAddresses) || !selfAddresses.every((a) => typeof a === "string"))
		throw new Error("self_addresses must be an array of addresses")
	// Validate the original request before the supporting read calls.
	himalayaArgv(replyCommand, args)
	const routing = Object.fromEntries(
		["config", "account", "backend", "cwd", "timeout_seconds"]
			.filter((key) => args[key] !== undefined)
			.map((key) => [key, args[key]]),
	)
	const readCommand = himalayaCommands.find((c) => c.name === "himalaya_message_read")!
	const read = await runHimalaya(
		himalayaArgv(readCommand, { ...routing, id: args.id, ...(args.mailbox ? { mailbox: args.mailbox } : {}) }),
		routing,
		ctx?.signal,
	)
	if (!read.ok) return read
	const original = (read.data?.output ?? JSON.parse(readFileSync(read.data?.stdoutPath as string, "utf8"))) as {
		parts?: { headers?: { name: string; value: unknown }[] }[]
	}
	const headers = original.parts?.[0]?.headers ?? []
	const addresses = (name: string): string[] => {
		const value = headers.find((h) => h.name === name)?.value as
			| { Address?: { List?: { address?: string }[]; Group?: { addresses?: { address?: string }[] }[] } }
			| undefined
		return [
			...(value?.Address?.List ?? []),
			...(value?.Address?.Group ?? []).flatMap((group) => group.addresses ?? []),
		].flatMap((a) => (a.address ? [a.address] : []))
	}
	const composeCommand = himalayaCommands.find((c) => c.name === "himalaya_message_compose")!
	const identity = await runHimalaya(
		himalayaArgv(composeCommand, { ...routing, ...(args.from ? { from: args.from } : {}), body: "" }),
		routing,
		ctx?.signal,
	)
	if (!identity.ok) return identity
	const from = (identity.data?.output as { from?: string }).from ?? ""
	const self = new Set([...selfAddresses, /<([^>]+)>/.exec(from)?.[1] ?? from].map((a) => a.toLowerCase()))
	const seen = new Set(self)
	const unique = (values: string[]) =>
		values.filter((value) => {
			const key = value.toLowerCase()
			if (seen.has(key)) return false
			seen.add(key)
			return true
		})
	const source = addresses("reply_to").length ? addresses("reply_to") : addresses("from")
	const to = args.to ?? unique([...source, ...addresses("to")])
	if (Array.isArray(to)) for (const value of to) seen.add(String(value).toLowerCase())
	const cc = args.cc ?? unique(addresses("cc"))
	return runHimalaya(himalayaArgv(replyCommand, { ...args, to, cc }), args, ctx?.signal)
}
himalayaTools.push(replyAll)

export function himalayaCategory(name: string): string {
	const command = himalayaCommands.find((c) => c.name === name)
	const family = name === "himalaya_message_reply_all" ? "message" : (command?.path[0] ?? "utilities")
	if (["mailbox", "envelope", "flag", "message", "attachment"].includes(family)) return "Email"
	return `Email ${family.toUpperCase()}`
}
