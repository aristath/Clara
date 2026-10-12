import { errorMessage } from "@clara/shared"
import type { ToolJob, ToolJobStore } from "../jobs/store"
import { terminalJobStatuses } from "../jobs/store"
import { executionResources } from "../execution-policy"
import type { ToolResult } from "../types"
import { parseComicRequest, parseComicPlan, type ComicPlan } from "./spec"
import { ComicStore, type ComicRecord, type ComicTask } from "./store"

export const COMIC_AGENT_TOOLS = new Set(["comic_story_plan", "comic_scene_review"])
export interface ComicReview {
	accepted: boolean
	reason: string
	retry_prompt?: string
	drop_references?: string[]
	characters?: string[]
}
export function parseComicReview(value: unknown): ComicReview {
	if (!value || typeof value !== "object") throw new Error("Review must be an object")
	const data = value as Record<string, unknown>
	if (
		typeof data.accepted !== "boolean" ||
		typeof data.reason !== "string" ||
		!data.reason.trim() ||
		data.reason.length > 1600
	)
		throw new Error("Review requires accepted:boolean and a short reason")
	if (
		!data.accepted &&
		(typeof data.retry_prompt !== "string" || !data.retry_prompt.trim() || data.retry_prompt.length > 8000)
	)
		throw new Error("Rejected review requires a complete corrected retry_prompt")
	for (const field of ["drop_references", "characters"] as const)
		if (
			data[field] !== undefined &&
			(!Array.isArray(data[field]) ||
				data[field].length > 12 ||
				data[field].some((value) => typeof value !== "string" || value.length > 100))
		)
			throw new Error(`Review ${field} must be a short string list`)
	return {
		accepted: data.accepted,
		reason: data.reason,
		...(!data.accepted
			? {
					retry_prompt: data.retry_prompt as string,
					drop_references: data.drop_references as string[] | undefined,
					characters: data.characters as string[] | undefined,
				}
			: {}),
	}
}
export interface ComicBackend {
	compile(
		this: void,
		plan: ComicPlan,
		profile?: Record<string, unknown>,
	): Promise<Omit<ComicRecord, "id" | "asset_id" | "status">>
	resolve(this: void, record: ComicRecord, task: ComicTask, signal: AbortSignal): Promise<Record<string, unknown>>
	inspect(
		this: void,
		id: string,
		kind: "picture" | "animation" | "narration",
	): Promise<{ asset_id: string; duration_seconds?: number; include_audio?: boolean }>
	publish(this: void, record: ComicRecord): Promise<ToolResult>
}
/** One durable story job. Only visually accepted scenes can advance or become references. */
export class ComicCoordinator {
	readonly strips: ComicStore
	constructor(
		private jobs: ToolJobStore,
		private backend: ComicBackend,
	) {
		this.strips = new ComicStore(jobs)
	}
	async start(job: ToolJob): Promise<ToolResult> {
		await Promise.resolve()
		if (!this.strips.get(job.id)) {
			const request = parseComicRequest(job.args)
			this.strips.create(job.id, {
				version: 2,
				request,
				phase: "planning",
				plan: { title: request.title ?? "Comic strip", characters: [], scenes: [] },
				tasks: [],
				scenes: [],
				completed_tasks: [],
				reviews: {},
			})
		}
		return {
			ok: true,
			text: "Story accepted. Planning, generation and visual review run in the background.",
			data: { comic_strip_id: job.id },
		}
	}
	private child(job: ToolJob, name: string, args: Record<string, unknown>, key: string) {
		const existing = this.jobs.children(job.id).find((item) => item.callId === key)
		return (
			existing ??
			this.jobs.create({
				name,
				args,
				callId: key,
				mode: "wait",
				owner: { ...job.owner, runId: job.id, parentJobId: job.id, messageId: undefined },
				resources: executionResources(name, args, job.owner.userId),
				dependencies: [],
			})
		)
	}
	private ready(child: ToolJob, record: ComicRecord): boolean {
		if (!terminalJobStatuses.includes(child.status)) {
			this.progress(record)
			return false
		}
		if (child.status !== "succeeded" || !child.result?.ok) {
			record.status =
				child.status === "unknown" ? "unknown" : child.status === "cancelled" ? "cancelled" : "failed"
			record.error = `${child.name}: ${child.result?.text ?? child.status}`
			this.strips.save(record)
			return false
		}
		return true
	}
	async poll(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
		const record = this.strips.get(job.id)
		if (!record)
			return {
				ok: false,
				text: "Story checkpoint missing; inspect accepted jobs before repeating work.",
				data: { outcomeUnknown: true },
			}
		if (record.status !== "generating")
			return record.status === "succeeded" ? this.backend.publish(record) : this.failure(record)
		if (job.cancelRequested) {
			if (this.jobs.children(job.id).some((child) => !terminalJobStatuses.includes(child.status))) return null
			record.status = "cancelled"
			this.strips.save(record)
			return this.failure(record)
		}
		if (record.version !== 2) {
			record.status = "failed"
			record.error =
				"This strip used the old unreviewed renderer. Start a story with reuse_from to retain its saved assets."
			this.strips.save(record)
			return this.failure(record)
		}
		try {
			signal.throwIfAborted()
			if (record.phase === "planning") {
				const planner = this.child(job, "comic_story_plan", { strip_id: job.id }, "story:plan")
				if (!this.ready(planner, record)) return record.status === "generating" ? null : this.failure(record)
				const plan = parseComicPlan(planner.result!.data!.plan as Record<string, unknown>)
				const compiled = await this.backend.compile(
					plan,
					planner.result!.data!.profile as Record<string, unknown> | undefined,
				)
				Object.assign(record, compiled, { phase: "generating", reviews: {} })
				this.strips.save(record)
			}
			for (const scene of record.plan.scenes) {
				record.current_scene = scene.id
				signal.throwIfAborted()
				const visual = record.tasks.find((task) => task.scene_id === scene.id && task.role === "visual")
				const output = record.scenes.find((item) => item.id === scene.id)!
				const visualKey = `scene:${scene.id}:visual`
				if (!record.completed_tasks.includes(visualKey)) {
					record.phase = "generating"
					const attempt = visual?.attempt ?? 1
					if (visual) {
						if (visual.references?.length && !visual.references_resolved) {
							visual.args = await this.backend.resolve(record, visual, signal)
							visual.references_resolved = true
							this.strips.save(record)
						}
						const generated = this.child(job, visual.tool, visual.args, `${visualKey}:${attempt}`)
						if (!this.ready(generated, record))
							return record.status === "generating" ? null : this.failure(record)
						const assetId = generated.result!.attachments?.[0]?.assetId ?? generated.result!.data?.asset_id
						if (typeof assetId !== "string")
							throw new Error(
								`Scene ${scene.id} has no saved visual asset; do not repeat its accepted job`,
							)
						output.asset_id = assetId
					}
					if (!output.asset_id) throw new Error(`Scene ${scene.id} has no candidate asset`)
					const metadata = await this.backend.inspect(output.asset_id, scene.type)
					if (metadata.duration_seconds)
						output.duration_seconds = Math.max(output.duration_seconds ?? 0, metadata.duration_seconds)
					if (scene.type === "animation") {
						output.include_audio =
							scene.asset_id && record.request?.include_audio === false ? false : metadata.include_audio
						if (scene.include_audio === true && !metadata.include_audio)
							throw new Error(`Scene ${scene.id} requested sound but its video has no audio track`)
						if (scene.include_audio === false && metadata.include_audio)
							throw new Error(
								`Scene ${scene.id} requested silent generation but its video contains audio`,
							)
					}
					record.phase = "reviewing"
					this.strips.save(record)
					const reviewer = this.child(
						job,
						"comic_scene_review",
						{ strip_id: job.id, scene_id: scene.id, asset_id: output.asset_id },
						`scene:${scene.id}:review:${attempt}`,
					)
					if (!this.ready(reviewer, record))
						return record.status === "generating" ? null : this.failure(record)
					const review = parseComicReview(reviewer.result!.data!.review)
					record.reviews![scene.id] = { ...review, asset_id: output.asset_id }
					if (!review.accepted) {
						if (!visual || attempt >= 3) {
							record.status = "failed"
							record.error = `Scene ${scene.id} did not pass visual review: ${review.reason}. Saved candidates remain available; reuse_from can repair the unfinished story.`
							this.strips.save(record)
							return this.failure(record)
						}
						const replacement = parseComicPlan({
							...record.plan,
							scenes: record.plan.scenes.map((item) =>
								item.id === scene.id
									? {
											...item,
											prompt: review.retry_prompt,
											...(review.characters !== undefined
												? { character: undefined, characters: review.characters }
												: {}),
											references: item.references?.filter(
												(ref) =>
													!review.drop_references?.includes(ref.scene_id ?? ref.asset_id!),
											),
										}
									: item,
							),
						})
						const next = (await this.backend.compile(replacement, record.profile)).tasks.find(
							(task) => task.scene_id === scene.id && task.role === "visual",
						)!
						record.plan = replacement
						record.tasks[record.tasks.indexOf(visual)] = {
							...next,
							attempt: attempt + 1,
							references_resolved: false,
						}
						delete output.asset_id
						record.phase = "generating"
						this.strips.save(record)
						this.progress(record)
						return null
					}
					record.completed_tasks.push(visualKey)
					this.strips.save(record)
				}
				const narration = record.tasks.find((task) => task.scene_id === scene.id && task.role === "narration")
				const narrationKey = `scene:${scene.id}:narration`
				if (narration && !record.completed_tasks.includes(narrationKey)) {
					record.phase = "narrating"
					this.strips.save(record)
					const spoken = this.child(job, narration.tool, narration.args, narrationKey)
					if (!this.ready(spoken, record)) return record.status === "generating" ? null : this.failure(record)
					const assetId = spoken.result!.attachments?.[0]?.assetId ?? spoken.result!.data?.asset_id
					if (typeof assetId !== "string") throw new Error(`Scene ${scene.id} has no saved narration`)
					const metadata = await this.backend.inspect(assetId, "narration")
					output.narration_asset_id = assetId
					output.duration_seconds = Math.max(output.duration_seconds ?? 0, metadata.duration_seconds!)
					record.completed_tasks.push(narrationKey)
					this.strips.save(record)
				}
			}
			record.phase = "publishing"
			this.strips.save(record)
			const result = await this.backend.publish(record)
			record.status = "succeeded"
			this.strips.save(record)
			return result
		} catch (error) {
			if (signal.aborted) throw error
			record.status = "failed"
			record.error = errorMessage(error)
			this.strips.save(record)
			return this.failure(record)
		}
	}
	private failure(record: ComicRecord): ToolResult {
		return {
			ok: false,
			text: `Story ${record.status}. ${record.error ?? ""}`,
			data: {
				comic_strip_id: record.id,
				cancelled: record.status === "cancelled",
				outcomeUnknown: record.status === "unknown",
				recovery_tool: "comic_strip_get",
			},
		}
	}
	private progress(record: ComicRecord) {
		this.jobs.progress(record.id, {
			ok: true,
			text: `Story ${record.phase}; ${Object.values(record.reviews ?? {}).filter((review) => review.accepted).length}/${record.scenes.length} scenes accepted.`,
			data: {
				comic_strip_id: record.id,
				phase: record.phase,
				current_scene: record.current_scene,
				accepted_scenes: Object.values(record.reviews ?? {}).filter((review) => review.accepted).length,
				total_scenes: record.scenes.length,
			},
		})
	}
}
