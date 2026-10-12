import { randomUUID } from "node:crypto"
import { currentUserId } from "../core/users"
import { defaultWorkspace } from "../core/workspace"
import { sessionGoalStore } from "../chat/goals"
import { getAsset } from "../chat/assets"
import { getToolJobExecutor, dispatchToolJob } from "./jobs/service"
import { ComicStore } from "./comic-strips/store"
import { parseComicRequest } from "./comic-strips/spec"
import { requiredStringArg, type BuiltinTool } from "./types"

/** Runtime admission, not a request for the model to remember extra bookkeeping. */
export function prepareComicGoal(args: Record<string, unknown>, sessionId?: string, callId?: string) {
	const request = parseComicRequest(args)
	for (const id of request.asset_ids ?? [])
		if (!getAsset(id)) throw new Error(`Media asset ${id} does not belong to this user`)
	if (request.reuse_from) {
		const jobs = getToolJobExecutor().store
		const source = jobs.get(request.reuse_from)
		if (source?.name !== "generate_comic_strip" || source.owner.userId !== currentUserId())
			throw new Error("reuse_from must name this user's existing strip")
		if (
			!["failed", "cancelled", "succeeded"].includes(source.status) ||
			jobs.children(source.id).some((job) => ["queued", "running", "pending", "unknown"].includes(job.status))
		)
			throw new Error(
				"Inspect unfinished or unknown source jobs before repairing; accepted work will not be repeated",
			)
	}
	if (!sessionId) return null
	const store = sessionGoalStore(),
		existing = store.get(sessionId)
	return existing && !["completed", "cancelled"].includes(existing.status)
		? existing
		: store.create(
				sessionId,
				`Create the requested comic story: ${(request.title ?? request.story).slice(0, 1500)}`,
				"Every requested scene is generated or reused, visually inspected and accepted; narration and animation sound match the request; a playable story manifest is delivered.",
				callId,
			)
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
					required: ["story"],
					properties: {
						story: { type: "string", maxLength: 16000, description: "" },
						title: { type: "string", maxLength: 200, description: "" },
						style: { type: "string", maxLength: 4000, description: "" },
						asset_ids: { type: "array", items: { type: "string" }, maxItems: 32, description: "" },
						reuse_from: { type: "string", description: "" },
						include_audio: { type: "boolean", description: "", default: true },
					},
				},
			},
		},
		execute: async (args, ctx) => {
			const goal = prepareComicGoal(args, ctx?.sessionId)
			return dispatchToolJob({
				name: "generate_comic_strip",
				args,
				callId: randomUUID(),
				mode: "async",
				owner: {
					userId: currentUserId(),
					sessionId: ctx?.sessionId,
					goalId: goal?.id,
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
					additionalProperties: false,
					required: ["strip_id"],
					properties: {
						strip_id: { type: "string", description: "" },
						scene_id: { type: "string", description: "" },
					},
				},
			},
		},
		execute: (args) => {
			const id = requiredStringArg(args.strip_id, "strip_id"),
				store = getToolJobExecutor().store,
				job = store.get(id)
			if (job?.owner.userId !== currentUserId() || job.name !== "generate_comic_strip")
				throw new Error("Comic strip not found")
			const record = new ComicStore(store).get(id)
			const selected = args.scene_id === undefined ? undefined : requiredStringArg(args.scene_id, "scene_id")
			if (selected && !record?.scenes.some((scene) => scene.id === selected))
				throw new Error("scene_id must name a scene shown in this strip's status")
			const scenes = (record?.scenes ?? [])
				.filter((scene) => !selected || scene.id === selected)
				.map((scene) => ({
					...scene,
					review: record?.reviews?.[scene.id],
					...(selected
						? {
								intent: record?.plan.scenes.find((item) => item.id === scene.id),
								references: record?.tasks.find(
									(task) => task.scene_id === scene.id && task.role === "visual",
								)?.reference_assets,
							}
						: {}),
				}))
			return {
				ok: true,
				text: `Story ${job.status}; ${record?.phase ?? "legacy"}.`,
				data: {
					comic_strip_id: id,
					status: job.status,
					phase: record?.phase,
					current_scene: record?.current_scene,
					accepted_scenes: Object.values(record?.reviews ?? {}).filter((review) => review.accepted).length,
					total_scenes: record?.scenes.length ?? 0,
					failure_reason: record?.error,
					manifest_asset_id: record?.status === "succeeded" ? record.asset_id : undefined,
					scenes,
					...(selected
						? {
								jobs: store
									.children(id)
									.filter((child) => child.callId.includes(`scene:${selected}:`))
									.map((child) => ({ id: child.id, step: child.callId, status: child.status })),
							}
						: {}),
				},
			}
		},
	},
]
