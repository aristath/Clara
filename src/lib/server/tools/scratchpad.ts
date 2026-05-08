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
import { optionalBooleanArg, optionalFiniteNumberArg, optionalStringArg, requiredStringArg, stringArg, type BuiltinTool } from "./types"

export const scratchpadTools: BuiltinTool[] = [
	{
		name: "scratchpad_read",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_read",
				description: "Read a UTF-8 file from this profile's scratchpad. Paths are relative to ~/.assistant/users/<user>/scratchpad; use tasks/<task-id>/... for task artifacts.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path, such as tasks/my-task/articles/pending.jsonl." },
						max_bytes: { type: "number", description: "Maximum bytes to return. Defaults to 200000 and is capped at 5000000." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, max_bytes }) => {
			const result = await readScratchpadFile(requiredStringArg(path, "path"), {
				maxBytes: optionalFiniteNumberArg(max_bytes, "max_bytes"),
			})
			const suffix = result.truncated ? `\n\n[truncated: ${result.bytes - Buffer.byteLength(result.content)} bytes not shown]` : ""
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
				description: "Write a UTF-8 file in this profile's scratchpad. Overwrites atomically by default; append mode is useful for markdown logs and JSONL files. Do not use this to modify managed queue files; use scratchpad_queue_* tools instead.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path." },
						content: { type: "string", description: "Content to write." },
						mode: { type: "string", enum: ["overwrite", "append"], description: "Write mode. Defaults to overwrite." },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: async ({ path, content, mode }) => {
			const targetPath = requiredStringArg(path, "path")
			const writeMode = optionalStringArg(mode, "mode") ?? "overwrite"
			if (writeMode !== "overwrite" && writeMode !== "append") throw new Error("mode must be overwrite or append")
			const result = await writeScratchpadFile(targetPath, stringArg(content, "content"), {
				mode: writeMode,
			})
			return {
				ok: true,
				text: `Wrote ${result.bytes} bytes to scratchpad:${targetPath}`,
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
				description: "List files and directories under this profile's scratchpad.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad directory path. Defaults to the scratchpad root." },
						recursive: { type: "boolean", description: "Whether to list recursively." },
						limit: { type: "number", description: "Maximum entries. Defaults to 200 and is capped at 1000." },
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
					: "(empty)",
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
				description: "Read and parse a JSON file from the scratchpad. Returns null if the file does not exist.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path to a JSON file." },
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
				text: value === null ? "null" : JSON.stringify(value, null, 2),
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
				description: "Atomically write a JSON value to the scratchpad with pretty formatting.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path to a JSON file." },
						value: { description: "JSON value to write." },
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
				text: `Wrote JSON to scratchpad:${targetPath}`,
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
				description: "Append one or more items to a managed JSONL scratchpad queue. Entries are given ids/status metadata. Optional dedupe_key is a dot path on each item, such as url or symbol.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad queue path, usually ending in .jsonl." },
						items: { type: "array", items: {}, description: "Items to enqueue." },
						dedupe_key: { type: "string", description: "Optional dot-path used to skip items already present in the queue." },
					},
					required: ["path", "items"],
				},
			},
		},
		execute: async ({ path, items, dedupe_key }) => {
			if (!Array.isArray(items)) throw new Error("scratchpad_queue_push requires items to be an array")
			const targetPath = requiredStringArg(path, "path")
			const result = await pushScratchpadQueue(targetPath, items, {
				dedupeKey: optionalStringArg(dedupe_key, "dedupe_key")?.trim() || undefined,
			})
			return {
				ok: true,
				text: `Queued ${result.added} item${result.added === 1 ? "" : "s"} in scratchpad:${targetPath}${result.skipped ? ` (${result.skipped} duplicate skipped)` : ""}.`,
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
				description: "Claim pending or expired items from a managed JSONL scratchpad queue. Claimed items receive a lease and must be completed with id plus claim_id.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad queue path." },
						limit: { type: "number", description: "Maximum items to claim. Defaults to 10 and is capped at 100." },
						lease_seconds: { type: "number", description: "Claim lease duration. Defaults to 3600 and is capped at 86400." },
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
					: "No queue items available to claim.",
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
				description: "Complete, fail, or release claimed scratchpad queue items. Use id and claim_id returned by scratchpad_queue_claim; claimed entries require a matching claim_id.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad queue path." },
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
							description: "Claim descriptors returned by scratchpad_queue_claim.",
						},
						status: { type: "string", enum: ["done", "failed", "pending"], description: "done marks complete, failed records failure, pending releases back to the queue." },
						result: { description: "Optional result payload to store on done/failed entries." },
						error: { type: "string", description: "Optional error text for failed entries." },
					},
					required: ["path", "claims", "status"],
				},
			},
		},
		execute: async ({ path, claims, status, result, error }) => {
			if (!Array.isArray(claims)) throw new Error("scratchpad_queue_complete requires claims to be an array")
			const normalizedClaims = claims.map((claim, index) => {
				if (!claim || typeof claim !== "object" || Array.isArray(claim)) {
					throw new Error(`claims[${index}] must be an object`)
				}
				const raw = claim as Record<string, unknown>
				return {
					id: requiredStringArg(raw.id, `claims[${index}].id`),
					claim_id: optionalStringArg(raw.claim_id, `claims[${index}].claim_id`),
				}
			})
			const finalStatus = requiredStringArg(status, "status")
			if (!["done", "failed", "pending"].includes(finalStatus)) {
				throw new Error("scratchpad_queue_complete status must be done, failed, or pending")
			}
			const completed = await completeScratchpadQueue(requiredStringArg(path, "path"), normalizedClaims, finalStatus as "done" | "failed" | "pending", {
				result,
				error: optionalStringArg(error, "error"),
			})
			return {
				ok: completed.updated === normalizedClaims.length,
				text: `Updated ${completed.updated}/${normalizedClaims.length} queue item${normalizedClaims.length === 1 ? "" : "s"} as ${finalStatus}.`,
				data: completed,
			}
		},
	},
]
