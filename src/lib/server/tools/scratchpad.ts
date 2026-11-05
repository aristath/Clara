import { executeDomainTool } from "../core/domain-tools.ts"
import type { BuiltinTool } from "./types"

export const scratchpadTools: BuiltinTool[] = [
	{
		name: "scratchpad_read",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_read",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						max_bytes: { type: "number", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_read", args, ctx),
	},

	{
		name: "scratchpad_write",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_write",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						content: { type: "string", description: "" },
						mode: { type: "string", enum: ["overwrite", "append"], description: "" },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_write", args, ctx),
	},

	{
		name: "scratchpad_list",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_list",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						recursive: { type: "boolean", description: "" },
						limit: { type: "number", description: "" },
					},
				},
			},
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_list", args, ctx),
	},

	{
		name: "scratchpad_json_read",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_json_read",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_json_read", args, ctx),
	},

	{
		name: "scratchpad_json_write",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_json_write",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						value: { description: "" },
					},
					required: ["path", "value"],
				},
			},
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_json_write", args, ctx),
	},
]
