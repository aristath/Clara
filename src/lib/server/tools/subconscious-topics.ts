import { deleteTopic, listTopics, readTopic, topicPath, writeTopic } from "../autonomy/topics"
import { requiredStringArg, stringArg, type BuiltinTool } from "./types"

export const subconsciousTopicTools: BuiltinTool[] = [
	{
		name: "subconscious_topics",
		definition: {
			type: "function",
			function: {
				name: "subconscious_topics",
				description: "",
				parameters: {
					type: "object",
					properties: {
						action: {
							type: "string",
							enum: ["list", "read", "create", "update", "delete"],
							description: "",
						},
						name: { type: "string", description: "" },
						content: { type: "string", description: "" },
					},
					required: ["action"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args) => {
			const action = requiredStringArg(args.action, "action")
			if (action === "list") {
				const topics = listTopics().map((name) => ({ name, path: topicPath(name) }))
				return { ok: true, text: `${topics.length} subconscious topics.`, data: { topics } }
			}
			const name = requiredStringArg(args.name, "name")
			const path = topicPath(name)
			if (action === "read") {
				const content = readTopic(name)
				if (content === null) throw new Error(`Subconscious topic '${name}' does not exist`)
				return { ok: true, text: content, data: { name, path } }
			}
			if (action === "create" || action === "update") {
				writeTopic(name, stringArg(args.content, "content"), action === "create")
			} else if (action === "delete") {
				const deleted = deleteTopic(name)
				const { reloadAutonomyTimers } = await import("../autonomy/service")
				await reloadAutonomyTimers()
				return {
					ok: true,
					text: deleted ? `Deleted topic '${name}'.` : `Topic '${name}' does not exist.`,
					data: { name, path, deleted },
				}
			} else throw new Error("Unknown subconscious topic action")
			const { reloadAutonomyTimers } = await import("../autonomy/service")
			await reloadAutonomyTimers()
			return {
				ok: true,
				text: `Saved topic '${name}'. Its current Markdown will be used on its next turn.`,
				data: { name, path },
			}
		},
	},
]
