import { randomUUID } from "node:crypto"
import { currentUserId } from "../core/users"
import { defaultWorkspace } from "../core/workspace"
import { getToolJobExecutor, dispatchToolJob } from "./jobs/service"
import { ComicStore } from "./comic-strips/store"
import { parseComicPlan } from "./comic-strips/spec"
import { requiredStringArg, type BuiltinTool } from "./types"

const narration = {
	type: "object",
	additionalProperties: false,
	properties: {
		text: { type: "string", maxLength: 2000 },
		asset_id: { type: "string" },
		instructions: { type: "string", maxLength: 1000 },
		language: { type: "string" },
	},
	oneOf: [
		{ required: ["text"], not: { required: ["asset_id"] } },
		{ required: ["asset_id"], not: { required: ["text"] } },
	],
}
export const comicStripTools: BuiltinTool[] = [
	{
		name: "generate_comic_strip",
		definition: {
			type: "function",
			function: {
				name: "generate_comic_strip",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["title", "scenes"],
					properties: {
						title: { type: "string", maxLength: 200, description: "" },
						style: { type: "string", maxLength: 4000, description: "" },
						setting: { type: "string", maxLength: 2000, description: "" },
						characters: {
							type: "array",
							maxItems: 12,
							description: "",
							items: {
								type: "object",
								additionalProperties: false,
								required: ["id", "description"],
								properties: {
									id: { type: "string" },
									description: { type: "string", maxLength: 2000 },
									reference_asset_id: { type: "string" },
								},
							},
						},
						scenes: {
							type: "array",
							minItems: 1,
							maxItems: 32,
							description: "",
							items: {
								type: "object",
								additionalProperties: false,
								required: ["id", "type"],
								properties: {
									id: { type: "string", description: "Stable, unique scene ID." },
									type: { type: "string", enum: ["picture", "animation"] },
									prompt: {
										type: "string",
										maxLength: 8000,
										description:
											"Generation prompt; mutually exclusive with asset_id. Include desired animation sounds or dialogue here.",
									},
									asset_id: {
										type: "string",
										description: "Reuse an owned image or video asset instead of generating it.",
									},
									character: {
										type: "string",
										description:
											"clara for automatic identity/style/reference, or a character ID from characters.",
									},
									references: {
										type: "array",
										maxItems: 12,
										description:
											"Ordered references to earlier scenes or owned assets. Character identity is supplied first automatically. Reference purposes are mapped to the actual model labels before generation.",
										items: {
											type: "object",
											additionalProperties: false,
											properties: {
												scene_id: {
													type: "string",
													description:
														"Visual output of an earlier scene in this strip. Self, forward and unknown scene references are rejected.",
												},
												asset_id: {
													type: "string",
													description:
														"Existing owned PNG/JPEG/WebP image or video asset. Mutually exclusive with scene_id.",
												},
												frame: {
													type: "string",
													enum: ["first", "last"],
													description:
														"Extract a saved image from a video reference. Required when a picture scene references a video; optional for animations.",
												},
												purpose: {
													type: "string",
													maxLength: 1000,
													description:
														"What to preserve or borrow from this reference, such as setting, pose or clothing. Defaults to visual continuity.",
												},
											},
											oneOf: [
												{ required: ["scene_id"], not: { required: ["asset_id"] } },
												{ required: ["asset_id"], not: { required: ["scene_id"] } },
											],
										},
									},
									caption: {
										type: "string",
										maxLength: 2000,
										description: "Caption stored as text, never painted onto the artwork.",
									},
									duration_seconds: {
										type: "number",
										minimum: 1,
										maximum: 300,
										description:
											"Picture display time (1-300 seconds), or animation generation duration (1-10 seconds, default 4, whole frames at 24 fps). Narration can extend display time.",
									},
									include_audio: {
										type: "boolean",
										default: true,
										description:
											"Animations only: default true includes generated H3 sound; false generates a silent clip. Unavailable for reused assets.",
									},
									narration,
									include_reference_video_audio: {
										type: "boolean",
										default: true,
										description:
											"Generated animations only: whether referenced video soundtracks condition generation. Independent of include_audio, which controls output sound.",
									},
								},
								oneOf: [
									{ required: ["prompt"], not: { required: ["asset_id"] } },
									{ required: ["asset_id"], not: { required: ["prompt"] } },
								],
							},
						},
					},
				},
			},
		},
		execute: async (args, ctx) => {
			parseComicPlan(args)
			return dispatchToolJob({
				name: "generate_comic_strip",
				args,
				callId: randomUUID(),
				mode: "async",
				owner: {
					userId: currentUserId(),
					sessionId: ctx?.sessionId,
					parentJobId: ctx?.parentJobId,
					runId: randomUUID(),
					workspace: defaultWorkspace(),
				},
				resources: [],
				dependencies: [],
				signal: ctx?.signal,
			})
		},
	},
	{
		name: "comic_strip_get",
		definition: {
			type: "function",
			function: {
				name: "comic_strip_get",
				description: "",
				parameters: {
					type: "object",
					required: ["strip_id"],
					additionalProperties: false,
					properties: { strip_id: { type: "string", description: "" } },
				},
			},
		},
		execute: (args) => {
			const id = requiredStringArg(args.strip_id, "strip_id")
			const store = getToolJobExecutor().store
			const job = store.get(id)
			if (job?.owner.userId !== currentUserId() || job.name !== "generate_comic_strip")
				throw new Error("Comic strip not found")
			const record = new ComicStore(store).get(id)
			return {
				ok: true,
				text: `Comic strip ${job.status}.`,
				data: {
					comic_strip_id: id,
					status: job.status,
					...(record
						? {
								plan: record.plan,
								scenes: record.scenes,
								error: record.error,
								manifest_asset_id: record.status === "succeeded" ? record.asset_id : undefined,
							}
						: {}),
					jobs: store
						.children(id)
						.map((child) => ({ id: child.id, step: child.callId, status: child.status })),
					...(record
						? {
								resolved_references: record.tasks
									.filter((task) => task.references_resolved)
									.map((task) => ({
										scene_id: task.scene_id,
										assets: task.reference_assets,
										reference_paths: task.args.reference_paths,
										reference_images: task.args.reference_images,
										reference_videos: task.args.reference_videos,
									})),
							}
						: {}),
				},
			}
		},
	},
]
