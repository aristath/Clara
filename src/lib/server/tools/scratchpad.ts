import {
	claimScratchpadQueue,
	completeScratchpadQueue,
	listScratchpad,
	pushScratchpadQueue,
	readScratchpadFile,
	readScratchpadJson,
	scratchpadRoot,
	writeScratchpadFile,
	writeScratchpadJson,
} from "../scratchpad"
import { llmString } from "../llm/strings"
import { optionalBooleanArg, optionalFiniteNumberArg, optionalStringArg, requiredStringArg, stringArg, type BuiltinTool } from "./types"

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
		execute: async ({ path, max_bytes }) => {
			const result = await readScratchpadFile(requiredStringArg(path, "path"), {
				maxBytes: optionalFiniteNumberArg(max_bytes, "max_bytes"),
			})
			const suffix = result.truncated
				? llmString("tool_results.scratchpad.truncated_suffix", { bytes: result.bytes - Buffer.byteLength(result.content) })
				: ""
			return {
				ok: true,
				text: `${result.content}${suffix}`,
				data: { path: result.path, bytes: result.bytes, truncated: result.truncated },
			}
		},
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
		execute: async ({ path, content, mode }) => {
			const targetPath = requiredStringArg(path, "path")
			const writeMode = optionalStringArg(mode, "mode") ?? "overwrite"
			if (writeMode !== "overwrite" && writeMode !== "append") throw new Error(llmString("tool_errors.scratchpad.mode"))
			const result = await writeScratchpadFile(targetPath, stringArg(content, "content"), {
				mode: writeMode,
			})
			return {
				ok: true,
				text: llmString("tool_results.scratchpad.wrote_file", { bytes: result.bytes, path: targetPath }),
				data: result,
			}
		},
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
		execute: async ({ path, recursive, limit }) => {
			const entries = await listScratchpad(optionalStringArg(path, "path") ?? "", {
				recursive: optionalBooleanArg(recursive, "recursive") === true,
				limit: optionalFiniteNumberArg(limit, "limit"),
			})
			return {
				ok: true,
				text: entries.length
					? entries.map((entry) => `${entry.type} ${entry.path}${entry.bytes !== undefined ? ` ${entry.bytes} bytes` : ""}`).join("\n")
					: llmString("tool_results.scratchpad.empty"),
				data: { root: scratchpadRoot(), entries },
			}
		},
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
		execute: async ({ path }) => {
			const targetPath = requiredStringArg(path, "path")
			const value = await readScratchpadJson(targetPath)
			return {
				ok: true,
				text: value === null ? llmString("tool_results.scratchpad.null") : JSON.stringify(value, null, 2),
				data: { path: targetPath, value },
			}
		},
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
		execute: async ({ path, value }) => {
			const targetPath = requiredStringArg(path, "path")
			const result = await writeScratchpadJson(targetPath, value)
			return {
				ok: true,
				text: llmString("tool_results.scratchpad.wrote_json", { path: targetPath }),
				data: result,
			}
		},
	},

	{
		name: "scratchpad_queue_push",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_queue_push",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						items: { type: "array", items: {}, description: "" },
						dedupe_key: { type: "string", description: "" },
					},
					required: ["path", "items"],
				},
			},
		},
		execute: async ({ path, items, dedupe_key }) => {
			if (!Array.isArray(items)) throw new Error(llmString("tool_errors.scratchpad.items_array"))
			const targetPath = requiredStringArg(path, "path")
			const result = await pushScratchpadQueue(targetPath, items, {
				dedupeKey: optionalStringArg(dedupe_key, "dedupe_key")?.trim() || undefined,
			})
			return {
				ok: true,
				text: llmString("tool_results.scratchpad.queued", {
					added: result.added,
					path: targetPath,
					duplicate_suffix: result.skipped
						? llmString("tool_results.scratchpad.duplicate_suffix", { skipped: result.skipped })
						: "",
				}),
				data: result,
			}
		},
	},

	{
		name: "scratchpad_queue_claim",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_queue_claim",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						limit: { type: "number", description: "" },
						lease_seconds: { type: "number", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, limit, lease_seconds }) => {
			const result = await claimScratchpadQueue(requiredStringArg(path, "path"), {
				limit: optionalFiniteNumberArg(limit, "limit"),
				leaseSeconds: optionalFiniteNumberArg(lease_seconds, "lease_seconds"),
			})
			return {
				ok: true,
				text: result.claimed.length
					? JSON.stringify(result.claimed, null, 2)
					: llmString("tool_results.scratchpad.no_queue_items"),
				data: result as unknown as Record<string, unknown>,
			}
		},
	},

	{
		name: "scratchpad_queue_complete",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_queue_complete",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						claims: {
							type: "array",
							items: {
								type: "object",
								properties: {
									id: { type: "string" },
									claim_id: { type: "string" },
								},
								required: ["id"],
							},
							description: "",
						},
						status: { type: "string", enum: ["done", "failed", "pending"], description: "" },
						result: { description: "" },
						error: { type: "string", description: "" },
					},
					required: ["path", "claims", "status"],
				},
			},
		},
		execute: async ({ path, claims, status, result, error }) => {
			if (!Array.isArray(claims)) throw new Error(llmString("tool_errors.scratchpad.claims_array"))
			const normalizedClaims = claims.map((claim, index) => {
				if (!claim || typeof claim !== "object" || Array.isArray(claim)) {
					throw new Error(llmString("tool_errors.scratchpad.claim_object", { index }))
				}
				const raw = claim as Record<string, unknown>
				return {
					id: requiredStringArg(raw.id, `claims[${index}].id`),
					claim_id: optionalStringArg(raw.claim_id, `claims[${index}].claim_id`),
				}
			})
			const finalStatus = requiredStringArg(status, "status")
			if (!["done", "failed", "pending"].includes(finalStatus)) {
				throw new Error(llmString("tool_errors.scratchpad.status"))
			}
			const completed = await completeScratchpadQueue(requiredStringArg(path, "path"), normalizedClaims, finalStatus as "done" | "failed" | "pending", {
				result,
				error: optionalStringArg(error, "error"),
			})
			return {
				ok: completed.updated === normalizedClaims.length,
				text: llmString("tool_results.scratchpad.updated_queue", {
					updated: completed.updated,
					total: normalizedClaims.length,
					status: finalStatus,
				}),
				data: completed,
			}
		},
	},
]
