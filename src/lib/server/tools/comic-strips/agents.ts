import type OpenAI from "openai"
import { getAsset, getAssetDataUrl } from "../../chat/assets"
import { loadSettings } from "../../core/settings"
import { createLLMClient } from "../../integrations/llm"
import type { ToolJobStore, ToolJob } from "../jobs/store"
import type { ToolResult } from "../types"
import { publishedComic } from "./published"
import { ComicStore, type ComicRecord } from "./store"
import { parseComicPlan, numberedSceneCount } from "./spec"
import { parseComicReview } from "./coordinator"
import { extractComicFrame } from "./frames"
import { inspectComicAsset } from "./media"

const PLAN_PROMPT = `Plan separate scene assets, never a comic page. Preserve every requested event, order, framing, sound and narration choice. Each prompt describes ONLY its scene. Style describes visual technique, not story events.
Return JSON: {"title":"...","style":"...","characters":[{"id":"cat","description":"appearance"}],"scenes":[{"id":"s1","type":"picture","prompt":"ONE scene","use_clara_reference":true,"characters":[]},{"id":"s2","type":"picture","prompt":"Close-up of her hand opening the same door, no face visible","use_clara_reference":false,"characters":[],"references":[{"scene_id":"s1","purpose":"same sleeve and door"}]}]}.
use_clara_reference is true when Clara's face/identity is visible, false when absent or a hand-only shot. True attaches her canonical portrait; do not define Clara in the character list. characters lists OTHER visible recurring characters; define those once. Omit style unless the user requests a style; Clara's anime illustration style is supplied automatically. References need a concrete visible feature to preserve (clothing, location, animal); never add the previous scene just for a transition. A new room with no shared visible features needs no previous-room reference. When two different earlier scenes carry relevant features, reference both.
For reused media use asset_id plus description instead of prompt. Reuse only supplied IDs. Optional caption stays outside the image. Narration is optional {text,instructions} or {asset_id}; never invent unrequested speech. Animations use type:"animation", duration_seconds:1-10, include_audio:true unless silence requested. References select one earlier scene_id or supplied asset_id, optional purpose and video frame:"first"/"last". Picture scenes need a frame for video references. Limits including identity: pictures 10 images; animations 9 images,3 videos,12 files. Video references: 2-15 seconds each,15 seconds total; use a frame otherwise. No other fields.`

const REVIEW_PROMPT = `You are the visual reviewer for ONE story scene. Inspect the candidate pixels against the intended scene and supplied references. Reject wrong action, setting, framing, identity, outfit, duplicated subjects, serious anatomy errors, or unintended characters/events. A picture must be ONE full-frame illustration: reject grids, multiple panels, borders or collages even if one panel depicts the right action. References guide identity/continuity; they must not be copied as extra panels or force their portrait pose. For animation compare the ordered candidate frames for coherent identity, setting and the requested action. Style must remain consistent. Judge visual content, not filenames, successful job status or captions. Return JSON only: {"accepted":true,"reason":"what matches"} or {"accepted":false,"reason":"concrete visible problems","retry_prompt":"Complete replacement prompt for only this scene, fixing those problems"}. Check the original story scene at scene_number too; reject a planner prompt that changed the requested event. If a reference forces the wrong composition, include drop_references:["scene ID or asset ID"]. If the framing has no visible face, include characters:[] to omit identity portraits on the retry. Do not claim to have heard audio.`

async function image(content: OpenAI.Chat.ChatCompletionContentPart[], id: string, label: string) {
	const asset = getAsset(id)
	if (!asset?.mimeType.startsWith("image/")) throw new Error(`Visual review image ${id} is not owned`)
	content.push({ type: "text", text: label }, { type: "image_url", image_url: { url: await getAssetDataUrl(id) } })
}
/** Focused subagents use fresh bounded contexts, native vision, no discovery or tool guessing. Their results live in the existing child-job ledger. */
export async function executeComicAgent(job: ToolJob, jobs: ToolJobStore, signal: AbortSignal): Promise<ToolResult> {
	const parent = job.owner.parentJobId ? jobs.get(job.owner.parentJobId) : null
	if (
		parent?.name !== "generate_comic_strip" ||
		parent.owner.userId !== job.owner.userId ||
		job.args.strip_id !== parent.id
	)
		throw new Error("Comic stage requires its owning story job")
	const record = new ComicStore(jobs).get(parent.id)
	if (!record?.request) throw new Error("Story request checkpoint is missing")
	const content: OpenAI.Chat.ChatCompletionContentPart[] = []
	const inspectedImageIds: string[] = []
	const observe = async (id: string, label: string) => {
		await image(content, id, label)
		inspectedImageIds.push(id)
	}
	let prompt: string
	let decode: (value: Record<string, unknown>) => Record<string, unknown>
	if (job.name === "comic_story_plan") {
		let previous: ComicRecord | null = null
		if (record.request.reuse_from)
			previous = new ComicStore(jobs).get(record.request.reuse_from) ?? publishedComic(record.request.reuse_from)
		if (
			previous?.version === 2 &&
			previous.request?.story === record.request.story &&
			previous.request.style === record.request.style &&
			previous.request.include_audio === record.request.include_audio
		) {
			const plan = parseComicPlan({
				...previous.plan,
				title: record.request.title ?? previous.plan.title,
				scenes: previous.plan.scenes.map((scene) => {
					const output = previous.scenes.find((item) => item.id === scene.id)
					if (
						!output?.asset_id ||
						previous.reviews?.[scene.id]?.accepted !== true ||
						!getAsset(output.asset_id)
					)
						return scene
					return {
						...scene,
						prompt: undefined,
						description: scene.prompt ?? scene.description,
						asset_id: output.asset_id,
						character: undefined,
						references: undefined,
						include_audio: undefined,
						include_reference_video_audio: undefined,
						...(output.narration_asset_id ? { narration: { asset_id: output.narration_asset_id } } : {}),
					}
				}),
			})
			return {
				ok: true,
				text: "Saved story plan restored with approved assets; unfinished scenes retain their original intent.",
				data: { plan, profile: previous.profile },
			}
		}
		const approved =
			previous?.version === 2 ? previous.scenes.filter((scene) => previous.reviews?.[scene.id]?.accepted) : []
		const ids = [
			...new Set([
				...(record.request.asset_ids ?? []),
				...approved.flatMap((scene) =>
					[scene.asset_id, scene.narration_asset_id].filter((id): id is string => !!id),
				),
			]),
		]
		const assets = ids.map((id) => {
			const asset = getAsset(id)
			if (!asset) throw new Error(`Saved media ${id} is unavailable`)
			return { id, filename: asset.filename, mime_type: asset.mimeType }
		})
		content.push({
			type: "text",
			text: JSON.stringify({
				story: record.request.story,
				title: record.request.title,
				style: record.request.style,
				include_audio: record.request.include_audio,
				available_assets: assets,
				approved_previous_scenes: approved,
			}),
		})
		for (const asset of assets.filter((asset) => asset.mime_type.startsWith("image/")))
			await observe(asset.id, `Available asset ${asset.id} (${asset.filename})`)
		prompt = PLAN_PROMPT
		decode = (value) => {
			const plan = parseComicPlan({
				...value,
				scenes: Array.isArray(value.scenes)
					? value.scenes.map((scene: unknown) => {
							if (!scene || typeof scene !== "object" || Array.isArray(scene)) return scene
							const { use_clara_reference, ...rest } = scene as Record<string, unknown>
							if (use_clara_reference !== undefined && typeof use_clara_reference !== "boolean")
								throw new Error("use_clara_reference must be true or false")
							const names = Array.isArray(rest.characters) ? (rest.characters as unknown[]) : []
							return {
								...rest,
								...(use_clara_reference !== undefined
									? {
											characters: [
												...(use_clara_reference ? ["clara"] : []),
												...names.filter((name) => name !== "clara"),
											],
										}
									: {}),
							}
						})
					: value.scenes,
				...(record.request!.title ? { title: record.request!.title } : {}),
				...(record.request!.style ? { style: record.request!.style } : {}),
			})
			const available = new Set(ids)
			for (const character of plan.characters)
				if (character.reference_asset_id && !available.has(character.reference_asset_id))
					throw new Error("Character references may use only supplied asset IDs")
			const count = numberedSceneCount(record.request!.story)
			if (count !== undefined && plan.scenes.length !== count)
				throw new Error(`The user requested ${count} scenes in order; the plan returned ${plan.scenes.length}`)
			for (const scene of plan.scenes) {
				if (scene.asset_id && (!available.has(scene.asset_id) || !scene.description))
					throw new Error("Reused scenes require a supplied asset_id and a description of the intended scene")
				if (scene.narration?.asset_id && !available.has(scene.narration.asset_id))
					throw new Error("Narration may reuse only supplied audio assets")
				for (const ref of scene.references ?? [])
					if (ref.asset_id && !available.has(ref.asset_id))
						throw new Error("References may use only supplied assets or earlier scene IDs")
				if (scene.type === "animation" && !scene.asset_id && record.request!.include_audio !== undefined)
					scene.include_audio = record.request!.include_audio
			}
			return { plan }
		}
	} else if (job.name === "comic_scene_review") {
		const scene = record.plan.scenes.find((scene) => scene.id === job.args.scene_id)
		const output = record.scenes.find((scene) => scene.id === job.args.scene_id)
		if (!scene || !output?.asset_id || output.asset_id !== job.args.asset_id)
			throw new Error("Review must inspect the current saved scene candidate")
		content.push({
			type: "text",
			text: JSON.stringify({
				intended_scene: scene.prompt ?? scene.description,
				scene_number: record.plan.scenes.indexOf(scene) + 1,
				story: record.request.story,
				visual_style: record.plan.style ?? record.profile?.style,
				characters: scene.characters ?? (scene.character ? [scene.character] : []),
				character_definitions: record.plan.characters.filter((character) =>
					(scene.characters ?? (scene.character ? [scene.character] : [])).includes(character.id),
				),
				caption: scene.caption,
			}),
		})
		if (scene.type === "picture") await observe(output.asset_id, "CANDIDATE: this is the one image to judge")
		else {
			const meta = await inspectComicAsset(output.asset_id, "animation")
			for (const frame of ["first", "middle", "last"] as const) {
				const id = await extractComicFrame(record.id, output.asset_id, frame, meta.duration_seconds!, signal)
				await observe(id, `CANDIDATE video ${frame} frame (ordered)`)
			}
		}
		const task = record.tasks.find((task) => task.scene_id === scene.id && task.role === "visual")
		const identities =
			task?.identity_assets ??
			(scene.characters ?? (scene.character ? [scene.character] : [])).flatMap((name) => {
				const asset_id =
					name === "clara" && typeof record.profile?.reference_sha256 === "string"
						? "comic-reference-" + String(record.profile.reference_sha256)
						: record.plan.characters.find((item) => item.id === name)?.reference_asset_id
				return asset_id ? [{ asset_id, character: name }] : []
			})
		// A retry may omit portraits from generation for framing, but review still knows the canonical identity.
		if (
			typeof record.profile?.reference_sha256 === "string" &&
			!identities.some((identity) => identity.character === "clara")
		)
			identities.push({ asset_id: "comic-reference-" + record.profile.reference_sha256, character: "clara" })
		for (const identity of identities)
			await observe(
				identity.asset_id,
				`IDENTITY REFERENCE for ${identity.character}: appearance only, not pose/composition`,
			)
		for (const ref of task?.reference_assets ?? []) {
			if (ref.kind === "image")
				await observe(
					ref.asset_id,
					`CONTINUITY REFERENCE ${ref.label}: ${task?.references?.find((item) => item.asset_id === ref.asset_id)?.purpose ?? "Use for this scene's stated continuity"}`,
				)
			else {
				const meta = await inspectComicAsset(ref.asset_id, "animation")
				const id = await extractComicFrame(record.id, ref.asset_id, "last", meta.duration_seconds!, signal)
				await observe(id, `CONTINUITY REFERENCE ${ref.label}: last frame`)
			}
		}
		prompt = REVIEW_PROMPT
		decode = (value) => ({ review: parseComicReview(value) })
	} else throw new Error("Unknown comic stage")
	const settings = await loadSettings(),
		client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	if (!settings.defaultModel) throw new Error("No model configured for the story worker")
	let correction = ""
	for (let attempt = 0; attempt < 2; attempt++) {
		signal.throwIfAborted()
		const response = await client.chat.completions.create(
			{
				model: settings.defaultModel,
				temperature: 0.2,
				max_tokens: 8192,
				response_format: { type: "json_object" },
				messages: [
					{ role: "system", content: prompt + correction },
					{ role: "user", content },
				],
				...{ chat_template_kwargs: { enable_thinking: false } },
			},
			{ signal },
		)
		const raw = response.choices[0]?.message.content ?? ""
		try {
			const value = JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")) as Record<string, unknown>
			return {
				ok: true,
				text: job.name === "comic_story_plan" ? "Scene plan saved." : "Visual review saved.",
				data: { ...decode(value), inspected_image_ids: inspectedImageIds },
			}
		} catch (error) {
			if (attempt === 1) throw error
			correction = `\nYour last JSON did not validate: ${String(error).slice(0, 500)}. Return corrected JSON using only the documented fields.`
		}
	}
	throw new Error("Comic agent did not return a validated result")
}
