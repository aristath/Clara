import { createHash } from "node:crypto"
import type {
	MediaGenerationCatalog,
	MediaGenerationModel,
	MediaGenerationField,
	MediaGenerationRequest,
	MediaGenerationJob,
} from "@clara/shared"
import { IMAGE_MODELS } from "../integrations/image-config"
import { VIDEO_MODELS, WAN_NUMBERS, WAN_STRINGS, readVideoRecipe } from "../integrations/video-config"
import { readImageRecipe } from "../integrations/image-recipes"
import { readFolderPlaybookFile } from "../playbooks/folder-files"
import { imageTools } from "../tools/images"
import { videoTools } from "../tools/videos"
import { dispatchToolJob, cancelToolJob } from "../tools/jobs/service"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { executionResources } from "../tools/execution-policy"
import { loadSettings } from "../core/settings"
import { expandSettings } from "../core/workspace"
import { currentUserId } from "../core/users"
import { mediaRegenerationInput } from "./media-regeneration"
import { invocationFingerprint } from "../tools/jobs/invocation"
import { requestedMediaPrompt } from "./media-records"
import { visibleMediaRecord, visibleMediaRecords } from "./media-catalog"
import { getAsset, getAssetLocalPath } from "./assets"

const PREFIX = "media-library:"
const labels: Record<string, string> = {
	width: "Width",
	height: "Height",
	steps: "Steps",
	guidance: "Guidance",
	seed: "Seed",
	negative_prompt: "Negative prompt",
	style: "Style",
	style_strength: "Style strength",
	reid_strength: "Identity reference strength",
	explicit: "Anatomy adapters",
	transparent_background: "Transparent background",
	sampler: "Sampler",
	scheduler: "Scheduler",
	duration_seconds: "Duration (seconds)",
	fps: "Frames per second",
	frames: "Exact frame count",
	include_audio: "Generate audio",
	include_reference_video_audio: "Keep reference video audio",
	reference_image_size: "Reference image sizing",
	tiled_vae: "Tiled decoding",
	switch_step: "High/low transition step",
	guidance_high: "High-noise guidance",
	guidance_low: "Low-noise guidance",
	shift_high: "High-noise shift",
	shift_low: "Low-noise shift",
	sampler_high: "High-noise sampler",
	sampler_low: "Low-noise sampler",
	scheduler_high: "High-noise scheduler",
	scheduler_low: "Low-noise scheduler",
	tile_size: "Tile size",
	tile_overlap: "Tile overlap",
	temporal_size: "Temporal tile size",
	temporal_overlap: "Temporal overlap",
}
const imageKeys = ["width", "height", "steps", "guidance", "seed", "negative_prompt", "sampler", "scheduler"]
const videoKeys = [...imageKeys, "duration_seconds"]
function definitions(kind: "image" | "video"): Record<string, Record<string, unknown>> {
	const tool = (kind === "image" ? imageTools : videoTools).find(
		(t) => t.name === (kind === "image" ? "generate_image" : "generate_video"),
	)!
	return (tool.definition.type === "function" ? tool.definition.function.parameters?.properties : {}) as Record<
		string,
		Record<string, unknown>
	>
}
function fields(kind: "image" | "video", id: string, samplers: string[], schedulers: string[]): MediaGenerationField[] {
	const schema = definitions(kind),
		wan = id === "wan-remix",
		krea = kind === "image" && id !== "qwen-image-2.1"
	const keys =
		kind === "image"
			? [
					...imageKeys,
					...(krea ? ["style", "style_strength", "reid_strength", "explicit"] : ["transparent_background"]),
				]
			: [
					...videoKeys,
					...(wan
						? [...Object.keys(WAN_NUMBERS), ...WAN_STRINGS, "tiled_vae"]
						: ["include_audio", "include_reference_video_audio", "reference_image_size"]),
				]
	return [...new Set(keys)].map((key) => {
		const s = schema[key] ?? {},
			type = (s.type ?? "string") as MediaGenerationField["type"]
		const field: MediaGenerationField = { key, label: labels[key] ?? key.replaceAll("_", " "), type }
		if (typeof s.minimum === "number") field.min = s.minimum
		if (typeof s.maximum === "number") field.max = s.maximum
		if (Array.isArray(s.enum)) field.options = s.enum as string[]
		if (key.startsWith("sampler") && samplers.length) field.options = samplers
		if (key.startsWith("scheduler") && schedulers.length) field.options = schedulers
		if (["width", "height"].includes(key)) {
			field.min = kind === "image" ? 64 : wan ? 16 : 32
			field.max = kind === "image" ? 4096 : 16384
			field.step = wan ? 16 : 32
		}
		if (key === "seed") {
			field.min = -1
			field.max = Number.MAX_SAFE_INTEGER
		}
		if (key === "steps") field.min = wan ? 2 : 1
		if (["style_strength", "reid_strength"].includes(key)) {
			field.min = 0
			field.max = 2
			field.step = 0.05
		}
		if (key === "guidance") field.min = 0
		if (key === "duration_seconds") {
			field.min = wan ? 0.001 : 1
			field.max = wan ? 10000 : 15
			field.step = 0.25
		}
		if (key === "frames") field.description = "Optional. Overrides duration; WAN requires 4k+1 frames."
		return field
	})
}
interface ImageCapabilities {
	models?: { model?: { name?: string }; samplers?: string[]; schedulers?: string[]; ready?: boolean }[]
}
interface VideoCapabilities {
	models?: Record<string, { ready?: boolean; samplers?: string[]; schedulers?: string[] }>
	capabilities?: { samplers?: string[]; schedulers?: string[] }
}
async function capabilities<T>(url: string): Promise<T> {
	const r = await fetch(url, { signal: AbortSignal.timeout(4000) })
	if (!r.ok) throw new Error(`HTTP ${r.status}`)
	return (await r.json()) as T
}
function identityCatalog() {
	const source = readFolderPlaybookFile("visual-identity", "recipe.json").content
	const value = JSON.parse(source) as { identities?: { subject: string; description: string }[] }
	return (value.identities ?? [])
		.filter((i) => typeof i.subject === "string" && typeof i.description === "string")
		.map((i) => ({ ...i, recipe_sha256: createHash("sha256").update(source).digest("hex") }))
}
export async function mediaGenerationCatalog(): Promise<MediaGenerationCatalog> {
	const image = readImageRecipe(),
		video = readVideoRecipe(),
		warnings: string[] = []
	const [images, videos] = await Promise.allSettled([
		capabilities<ImageCapabilities>(
			(process.env.IMAGEGEN_BASE_URL ?? "http://127.0.0.1:1234").replace(/\/$/, "") + "/sdcpp/v1/capabilities",
		),
		capabilities<VideoCapabilities>(
			(process.env.VIDEOGEN_BASE_URL ?? "http://127.0.0.1:8896").replace(/\/$/, "") + "/health",
		),
	])
	if (images.status === "rejected") warnings.push("Image service availability could not be checked.")
	if (videos.status === "rejected") warnings.push("Video service availability could not be checked.")
	const models: MediaGenerationModel[] = []
	for (const [id, info] of Object.entries(IMAGE_MODELS)) {
		const live =
			images.status === "fulfilled" ? images.value.models?.find((m) => m.model?.name === info.name) : undefined
		const krea = id !== "qwen-image-2.1"
		const defaults = {
			...image.recipe.models[id as keyof typeof IMAGE_MODELS],
			...(krea
				? {
						style: image.recipe.default_style ?? "none",
						style_strength: image.recipe.style_strength,
						reid_strength: image.recipe.reid_strength,
						explicit: image.recipe.explicit ?? false,
					}
				: { transparent_background: false }),
		}
		models.push({
			id,
			name: { krea: "Krea", "krea-lusty": "Krea Lusty", "qwen-image-2.1": "Qwen Image 2.1" }[id] ?? id,
			kind: "image",
			defaults,
			fields: fields("image", id, live?.samplers ?? [], live?.schedulers ?? []),
			references: { images: info.references, videos: 0, audios: 0, total: info.references },
			available: images.status === "fulfilled" ? Boolean(live && live.ready !== false) : null,
		})
	}
	for (const id of Object.keys(VIDEO_MODELS)) {
		const live = videos.status === "fulfilled" ? videos.value.models?.[id] : undefined,
			wan = id === "wan-remix"
		const defaults = { ...video.recipe.models[id as keyof typeof VIDEO_MODELS] } as Record<
			string,
			string | number | boolean
		>
		if (wan) {
			defaults.duration_seconds = Number(defaults.frames ?? 49) / Number(defaults.fps ?? 16)
			delete defaults.frames
		}
		models.push({
			id,
			name: wan ? "WAN Remix" : "MiniMax H3",
			kind: "video",
			defaults,
			fields: fields(
				"video",
				id,
				live?.samplers ?? (videos.status === "fulfilled" ? videos.value.capabilities?.samplers : []) ?? [],
				live?.schedulers ?? (videos.status === "fulfilled" ? videos.value.capabilities?.schedulers : []) ?? [],
			),
			references: {
				images: wan ? 0 : 9,
				videos: wan ? 0 : 3,
				audios: wan ? 0 : 3,
				total: wan ? 2 : 12,
				startFrame: wan,
				endFrame: wan,
			},
			available: videos.status === "fulfilled" ? Boolean(live && live.ready !== false) : null,
		})
	}
	let identities: string[] = []
	try {
		identities = identityCatalog().map((i) => i.subject)
	} catch {
		warnings.push("Saved visual identities could not be read.")
	}
	return {
		models,
		defaults: { image: image.recipe.default_model, video: video.recipe.default_model },
		styles: image.styles.map((s) => ({
			id: s.id,
			name: s.name,
			defaultStrength: s.default_strength ?? image.recipe.style_strength,
		})),
		identities,
		warnings,
	}
}
function libraryJob(id: string) {
	const job = getToolJobStore().get(id)
	if (
		job?.owner.userId !== currentUserId() ||
		job.owner.sessionId ||
		!job.owner.runId.startsWith(PREFIX) ||
		!["generate_image", "generate_video"].includes(job.name)
	)
		throw new Error("Creation not found")
	return job
}

function generatedOutput(
	match: (provenance: import("./media-records").MediaProvenance) => boolean,
): MediaGenerationJob | null {
	const outputs = visibleMediaRecords().filter(
		({ record, shared }) =>
			!shared &&
			record.provenance &&
			typeof record.provenance.invocation_id === "string" &&
			record.provenance.invocation_id.startsWith(PREFIX) &&
			((record.provenance.tool === "generate_image" && record.mimeType.startsWith("image/")) ||
				(record.provenance.tool === "generate_video" && record.mimeType.startsWith("video/"))) &&
			match(record.provenance),
	)
	if (!outputs.length) return null
	const record = outputs[0].record,
		provenance = record.provenance!,
		p = provenance.parameters ?? {}
	const kind = record.mimeType.startsWith("video/") ? "video" : "image"
	return {
		id: String(provenance.job_id),
		kind,
		model: typeof p.model_id === "string" ? p.model_id : typeof p.model === "string" ? p.model : "",
		prompt: requestedMediaPrompt(provenance) ?? "",
		status: "succeeded",
		createdAt: record.createdAt,
		updatedAt: record.createdAt,
		assetIds: outputs.map((item) => item.record.id),
		error: null,
	}
}
export function mediaGenerationJob(id: string): MediaGenerationJob {
	const job = getToolJobStore().get(id)
	if (job) return creationView(libraryJob(id))
	const output = generatedOutput((p) => p.job_id === id)
	if (!output) throw new Error("Creation is no longer pending")
	return output
}
function creationView(job: import("../tools/jobs/store").ToolJob): MediaGenerationJob {
	return {
		id: job.id,
		kind: job.name === "generate_image" ? "image" : "video",
		model: typeof job.args.model === "string" ? job.args.model : "",
		prompt: typeof job.args.prompt === "string" ? job.args.prompt : "",
		status: job.status,
		createdAt: job.createdAt,
		updatedAt: job.updatedAt,
		assetIds: [...new Set((job.result?.attachments ?? []).filter((a) => !a.speech).map((a) => a.assetId))],
		error: job.result?.ok === false ? job.result.text : null,
	}
}
export function mediaGenerationJobs(): MediaGenerationJob[] {
	return getToolJobStore()
		.listMetadata(["queued", "running", "pending"])
		.filter(
			(j) =>
				j.owner.userId === currentUserId() &&
				!j.owner.sessionId &&
				j.owner.runId.startsWith(PREFIX) &&
				["generate_image", "generate_video"].includes(j.name),
		)
		.sort((a, b) => b.createdAt - a.createdAt)
		.map((j) => mediaGenerationJob(j.id))
}
export async function stopMediaGeneration(id: string) {
	if (!getToolJobStore().getMetadata(id)) return mediaGenerationJob(id)
	libraryJob(id)
	return creationView(await cancelToolJob(id))
}
export async function createMediaGeneration(input: MediaGenerationRequest): Promise<MediaGenerationJob> {
	if (!input || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.requestId))
		throw new Error("A valid request ID is required")
	if (
		!["image", "video"].includes(input.kind) ||
		typeof input.prompt !== "string" ||
		!input.prompt.trim() ||
		input.prompt.length > 16000
	)
		throw new Error("Enter a prompt of at most 16000 characters")
	const catalog = await mediaGenerationCatalog(),
		model = catalog.models.find((m) => m.id === input.model && m.kind === input.kind)
	if (!model) throw new Error("Select a supported model")
	if (input.parameters === null || typeof input.parameters !== "object" || Array.isArray(input.parameters))
		throw new Error("Invalid generation options")
	const args: Record<string, unknown> = { model: model.id, prompt: input.prompt }
	for (const [key, value] of Object.entries(input.parameters ?? {})) {
		const field = model.fields.find((f) => f.key === key)
		if (!field) throw new Error(`Unsupported option: ${key}`)
		if (field.type === "number" || field.type === "integer") {
			if (
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				(field.type === "integer" && !Number.isSafeInteger(value)) ||
				(field.min !== undefined && value < field.min) ||
				(field.max !== undefined && value > field.max)
			)
				throw new Error(`Invalid ${field.label.toLowerCase()}`)
		} else if (typeof value !== field.type) throw new Error(`Invalid ${field.label.toLowerCase()}`)
		if (field.options && key !== "style" && !field.options.includes(String(value)))
			throw new Error(`Unsupported ${field.label.toLowerCase()}`)
		if (["width", "height"].includes(key) && Number(value) % (field.step ?? 1))
			throw new Error(`${field.label} must be a multiple of ${field.step}`)
		args[key] = value
	}
	if (args.style !== undefined && args.style !== "none" && !catalog.styles.some((s) => s.id === args.style))
		throw new Error("Unknown style")
	if (input.nsfw !== undefined) {
		if (typeof input.nsfw !== "boolean") throw new Error("Invalid sensitive-content marking")
		args.nsfw = input.nsfw
	}
	if (input.identities !== undefined) {
		if (!Array.isArray(input.identities) || input.identities.some((i) => typeof i !== "string"))
			throw new Error("Invalid identities")
		const all = identityCatalog()
		args.identities = input.identities.map((subject) => {
			const i = all.find((v) => v.subject === subject)
			if (!i) throw new Error("Unknown identity")
			return i
		})
	}
	if (
		input.references !== undefined &&
		(!input.references ||
			typeof input.references !== "object" ||
			Array.isArray(input.references) ||
			Object.keys(input.references).some(
				(key) => !["images", "videos", "audios", "startFrame", "endFrame"].includes(key),
			))
	)
		throw new Error("Invalid reference files")
	const refs = input.references ?? {}
	function owned(ids: unknown, kind: "image" | "video" | "audio", max: number): string[] {
		if (ids === undefined) return []
		if (!Array.isArray(ids) || ids.length > max || ids.some((id) => typeof id !== "string"))
			throw new Error(`Choose at most ${max} ${kind} references`)
		return ids.map((id) => {
			const asset = getAsset(id as string)
			if (!asset?.mimeType.startsWith(kind + "/")) throw new Error(`Reference ${kind} not found`)
			return id as string
		})
	}
	const images = owned(refs.images, "image", model.references.images),
		videos = owned(refs.videos, "video", model.references.videos),
		audios = owned(refs.audios, "audio", model.references.audios)
	if (images.length + videos.length + audios.length > model.references.total)
		throw new Error(`Choose at most ${model.references.total} reference files`)
	if (input.kind === "image") {
		if (refs.startFrame || refs.endFrame) throw new Error("Images use reference files instead of start/end frames")
		if (images.length) args.reference_paths = images.map(getAssetLocalPath)
	} else if (model.references.startFrame) {
		const start = owned(refs.startFrame ? [refs.startFrame] : [], "image", 1)[0]
		if (!start) throw new Error("WAN Remix needs a starting image")
		args.start_frame = start
		if (refs.endFrame) args.end_frame = owned([refs.endFrame], "image", 1)[0]
	} else {
		if (refs.startFrame || refs.endFrame)
			throw new Error("This model uses reference images instead of start/end frames")
		if (images.length) args.reference_images = images
		if (videos.length) args.reference_videos = videos
		if (audios.length) args.reference_audios = audios
	}
	return dispatchMediaGeneration(input.kind === "image" ? "generate_image" : "generate_video", args, input.requestId)
}

async function dispatchMediaGeneration(
	name: "generate_image" | "generate_video",
	args: Record<string, unknown>,
	requestId: string,
): Promise<MediaGenerationJob> {
	const invocation = `${PREFIX}${requestId}:create`
	const output = generatedOutput((p) => p.invocation_id === invocation)
	if (output) {
		const source = visibleMediaRecord(output.assetIds[0])!.record.provenance!
		if (source.request_sha256 !== invocationFingerprint(args))
			throw new Error("Request ID already used for different generation options")
		return output
	}
	const settings = await loadSettings()
	const result = await dispatchToolJob({
		name,
		args,
		callId: "create",
		mode: "async",
		owner: {
			userId: currentUserId(),
			runId: PREFIX + requestId,
			workspace: expandSettings(settings).workspace,
		},
		resources: executionResources(name, args, currentUserId()),
		dependencies: [],
	})
	const id = result.execution?.jobId
	if (!id) throw new Error("Creation returned no job receipt")
	const job = getToolJobStore().get(id)
	return job
		? creationView(job)
		: {
				id,
				kind: name === "generate_image" ? "image" : "video",
				model: String(args.model),
				prompt: String(args.prompt),
				status: "queued",
				createdAt: Date.now(),
				updatedAt: Date.now(),
				assetIds: [],
				error: null,
			}
}

export async function regenerateMedia(id: string, requestId: unknown): Promise<MediaGenerationJob> {
	if (
		typeof requestId !== "string" ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)
	)
		throw new Error("A valid request ID is required")
	const visible = visibleMediaRecord(id)
	if (!visible) throw new Error("Regeneration is unavailable for this file")
	const asset = visible.record
	// Copy only generation inputs; private source session/job context stays with its owner.
	const { name, args } = mediaRegenerationInput(asset.mimeType, asset.provenance)
	args.nsfw = asset.nsfw ?? false
	return dispatchMediaGeneration(name, args, requestId)
}
