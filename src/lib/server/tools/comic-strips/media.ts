import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { appRoot } from "../../core/app-root"
import { getAsset, getAssetLocalPath, getAssetWithSha256, saveAssetBuffer } from "../../chat/assets"
import type { ComicPlan, ComicReference, ComicScene } from "./spec"
import type { ComicTask, ComicManifestScene, ComicRecord } from "./store"
import { extractComicFrame } from "./frames"
import { SPEECH_RECIPE_MIME } from "@clara/shared/speech"

const exec = promisify(execFile)
export async function inspectComicAsset(id: string, kind: "picture" | "animation" | "narration") {
	const asset = getAsset(id)
	const prefix = kind === "picture" ? "image/" : kind === "animation" ? "video/" : "audio/"
	if (!asset?.mimeType.startsWith(prefix)) throw new Error(`Asset ${id} is not an owned ${kind} asset`)
	const path = getAssetLocalPath(id)
	if (!(await stat(path)).isFile()) throw new Error(`Asset ${id} has no media file`)
	if (kind === "picture") return { asset_id: id }
	// A narration recipe streams at playback; duration is known at EOF.
	if (kind === "narration" && asset.mimeType === SPEECH_RECIPE_MIME) return { asset_id: id }
	const { stdout } = await exec(
		process.env.MEDIA_FFPROBE ?? "ffprobe",
		["-v", "error", "-show_streams", "-show_format", "-of", "json", getAssetLocalPath(id)],
		{ timeout: 15_000, maxBuffer: 1024 * 1024 },
	)
	const probe = JSON.parse(stdout) as {
		format?: { duration?: string }
		streams?: { codec_type: string; duration?: string }[]
	}
	const stream = probe.streams?.find((item) => item.codec_type === (kind === "animation" ? "video" : "audio"))
	const duration = Number(stream?.duration ?? probe.format?.duration)
	if (!stream || !Number.isFinite(duration) || duration <= 0)
		throw new Error(`Asset ${id} has no valid media duration`)
	return {
		asset_id: id,
		duration_seconds: duration,
		include_audio: probe.streams!.some((item) => item.codec_type === "audio"),
	}
}
async function referenceAsset(id: string): Promise<string> {
	const asset = getAsset(id)
	if (
		!asset ||
		!["image/png", "image/jpeg", "image/webp"].includes(asset.mimeType) ||
		asset.sizeBytes > 20 * 1024 * 1024
	)
		throw new Error("Character reference must be an owned PNG, JPEG or WebP of at most 20 MiB")
	const path = getAssetLocalPath(id)
	if (!(await stat(path)).isFile()) throw new Error("Reference image file is missing")
	return path
}
function referenceKind(scene: ComicScene, ref: ComicReference, source: "picture" | "animation") {
	if (ref.frame && source !== "animation") throw new Error("Frame selection requires a video reference")
	if (scene.type === "picture" && source === "animation" && !ref.frame)
		throw new Error("Picture scenes require frame=first or last for video references")
	return source === "picture" || ref.frame ? "image" : "video"
}
function ownedReferenceKind(assetId: string): "picture" | "animation" {
	const asset = getAsset(assetId)
	if (asset && ["image/png", "image/jpeg", "image/webp"].includes(asset.mimeType)) return "picture"
	if (asset?.mimeType.startsWith("video/")) return "animation"
	throw new Error("Reference must be an owned PNG, JPEG, WebP or video asset")
}
function checkReferenceCounts(scene: ComicScene, kinds: string[]) {
	const images = kinds.filter((kind) => kind === "image").length
	const videos = kinds.filter((kind) => kind === "video").length
	if (scene.type === "picture" ? images > 10 || videos > 0 : images > 9 || videos > 3 || kinds.length > 12)
		throw new Error(`Scene ${scene.id} exceeds the model reference limits (including its character reference)`)
}
export async function compileComic(
	plan: ComicPlan,
	savedProfile?: Record<string, unknown>,
): Promise<Omit<ComicRecord, "id" | "asset_id" | "status">> {
	for (const character of plan.characters)
		if (character.reference_asset_id) await referenceAsset(character.reference_asset_id)
	let profile: Record<string, unknown> | undefined
	let claraReference: string | undefined
	if (plan.scenes.some((scene) => scene.character === "clara" || scene.characters?.includes("clara"))) {
		const folder = join(appRoot(), "data/video")
		profile =
			savedProfile ??
			(JSON.parse(await readFile(join(folder, "clara-visual-profile.json"), "utf8")) as Record<string, unknown>)
		if (
			profile.reference !== "clara-reference.webp" ||
			!Number.isInteger(profile.version) ||
			Number(profile.version) < 1
		)
			throw new Error("Invalid Clara visual profile")
		for (const key of ["identity", "style", "anatomy", "motion"])
			if (typeof profile[key] !== "string" || !profile[key])
				throw new Error("Invalid Clara visual profile instructions")
		const bytes = savedProfile ? undefined : await readFile(join(folder, "clara-reference.webp"))
		const sha = bytes ? createHash("sha256").update(bytes).digest("hex") : String(profile.reference_sha256)
		if (bytes && sha !== profile.reference_sha256)
			throw new Error("Clara reference does not match her visual profile")
		claraReference = "comic-reference-" + sha
		const stored = getAssetWithSha256(claraReference)
		if (stored && stored.sha256 !== sha) throw new Error("Clara snapshot asset does not match her reference")
		if (!stored && !bytes)
			throw new Error("Saved Clara reference snapshot is unavailable; do not change the story's identity")
		if (!stored && bytes)
			await saveAssetBuffer(bytes, {
				id: claraReference,
				filename: "clara-reference.webp",
				mimeType: "image/webp",
				source: "tool",
			})
	}
	const tasks: ComicTask[] = []
	const scenes: ComicManifestScene[] = []
	for (const scene of plan.scenes) {
		const output: ComicManifestScene = {
			id: scene.id,
			type: scene.type,
			caption: scene.caption,
			duration_seconds: scene.duration_seconds,
			advance: scene.duration_seconds
				? "duration"
				: scene.type === "animation" || scene.narration
					? "media_end"
					: "manual",
		}
		if (scene.asset_id) {
			const asset = await inspectComicAsset(scene.asset_id, scene.type)
			Object.assign(output, asset, {
				duration_seconds: Math.max(output.duration_seconds ?? 0, asset.duration_seconds ?? 0) || undefined,
			})
		} else {
			const names = [...new Set(scene.characters ?? (scene.character ? [scene.character] : []))].sort((a, b) =>
				a === "clara" ? -1 : b === "clara" ? 1 : 0,
			)
			const identities = names.flatMap((name) => {
				const asset_id =
					name === "clara"
						? claraReference
						: plan.characters.find((item) => item.id === name)?.reference_asset_id
				return asset_id ? [{ asset_id, character: name }] : []
			})
			const ref = identities[0]?.asset_id
			const kinds = identities.map(() => "image")
			for (const reference of scene.references ?? []) {
				const source = reference.asset_id
					? ownedReferenceKind(reference.asset_id)
					: plan.scenes.find((item) => item.id === reference.scene_id)!.type
				kinds.push(referenceKind(scene, reference, source))
				if (reference.asset_id) await inspectComicAsset(reference.asset_id, source)
			}
			checkReferenceCounts(scene, kinds)
			const label = (index: number) =>
				scene.type === "picture" ? `<image${index + 1}>` : `<Picture ${index + 1}>`
			const prompt = [
				"Create ONE full-frame scene. No comic page, panels, grid, collage, borders, inset portraits or text. References guide appearance and continuity; do not reproduce their layout or pose as additional images.",
				`Scene only: ${scene.prompt!}`,
				...names.map((name) =>
					name === "clara"
						? String(profile!.identity)
								.replaceAll(
									"<Picture 1>",
									label(identities.findIndex((item) => item.character === name)),
								)
								.replaceAll("throughout the clip", "in this scene")
								.replaceAll("opening frame", "composition")
						: `${name}: ${plan.characters.find((item) => item.id === name)!.description}`,
				),
				...identities.map(
					(identity, index) =>
						`${label(index)}: ${identity.character} identity only. Change pose, expression and camera framing to match this scene.`,
				),
				profile?.style ??
					(plan.style
						? undefined
						: "Contemporary anime illustration: variable-width ink linework, flat colors, crisp cel shading and a consistent hand-drawn finish. Render only the requested subjects and composition."),
				plan.style?.replace(/comic(?: book)? panels?/gi, "illustration"),
				names.includes("clara") ? profile!.anatomy : undefined,
				scene.type === "animation" ? profile?.motion : undefined,
			]
				.filter(Boolean)
				.join("\n\n")
			if (prompt.length > 12000)
				throw new Error(
					`Compiled prompt for scene ${scene.id} exceeds 12000 characters; shorten shared instructions`,
				)
			let tool: string
			let args: Record<string, unknown>
			if (scene.type === "animation") {
				if (ref) await referenceAsset(ref)
				tool = "generate_video"
				args = {
					prompt,
					duration_seconds: scene.duration_seconds ?? 4,
					width: 1024,
					height: 608,
					steps: 5,
					include_audio: scene.include_audio,
					...(ref ? { reference_image: ref } : {}),
					...(identities.length > 1
						? { reference_images: identities.slice(1).map((item) => item.asset_id) }
						: {}),
					...(scene.include_reference_video_audio !== undefined
						? { include_reference_video_audio: scene.include_reference_video_audio }
						: {}),
				}
			} else {
				tool = ref || scene.references?.length ? "edit_image" : "generate_image"
				args = {
					width: 1024,
					height: 608,
					...(tool === "edit_image"
						? {
								instruction: prompt,
								...(ref ? { input_path: await referenceAsset(ref) } : {}),
								...(identities.length > 1
									? {
											reference_paths: await Promise.all(
												identities.slice(1).map((item) => referenceAsset(item.asset_id)),
											),
										}
									: {}),
							}
						: { prompt }),
				}
			}
			tasks.push({
				scene_id: scene.id,
				role: "visual",
				tool,
				args,
				identity_assets: identities,
				...(scene.references?.length ? { references: scene.references } : {}),
			})
		}
		if (scene.narration?.asset_id) {
			const narration = await inspectComicAsset(scene.narration.asset_id, "narration")
			output.narration_asset_id = narration.asset_id
			output.duration_seconds = Math.max(output.duration_seconds ?? 0, narration.duration_seconds!)
		} else if (scene.narration?.text) {
			tasks.push({
				scene_id: scene.id,
				role: "narration",
				tool: "generate_speech",
				args: {
					text: scene.narration.text,
					instructions: scene.narration.instructions,
					voice_description: scene.narration.voice_description,
					voice: scene.narration.voice,
					mode: scene.narration.mode,
				},
			})
		}
		scenes.push(output)
	}
	return { plan, tasks, scenes, profile, completed_tasks: [] }
}

/** Resolve only when all earlier visual outputs exist; the coordinator saves these exact arguments before admission. */
export async function resolveComicReferences(record: ComicRecord, task: ComicTask, signal: AbortSignal) {
	const scene = record.plan.scenes.find((item) => item.id === task.scene_id)!
	const args = { ...task.args }
	const images: string[] = []
	const videos: string[] = []
	const labels: string[] = []
	const referenceAssets: NonNullable<ComicTask["reference_assets"]> = []
	const identityCount =
		task.identity_assets?.length ??
		(typeof args.input_path === "string" || typeof args.reference_image === "string" ? 1 : 0)
	const identity = identityCount > 0
	if (identity)
		labels.push(
			`${scene.type === "picture" ? "<image1>" : "<Picture 1>"}: Primary character identity and appearance.`,
		)
	let videoDuration = 0
	for (const ref of task.references ?? []) {
		signal.throwIfAborted()
		const assetId = ref.asset_id ?? record.scenes.find((item) => item.id === ref.scene_id)?.asset_id
		if (!assetId)
			throw new Error(`Reference scene ${ref.scene_id} has no proven visual output; do not regenerate it`)
		const source = ownedReferenceKind(assetId)
		const kind = referenceKind(scene, ref, source)
		const asset = await inspectComicAsset(assetId, source)
		const resolvedId = ref.frame
			? await extractComicFrame(record.id, assetId, ref.frame, asset.duration_seconds!, signal)
			: assetId
		let label: string
		if (kind === "image") {
			images.push(resolvedId)
			const index = images.length + identityCount
			label = scene.type === "picture" ? `<image${index}>` : `<Picture ${index}>`
		} else {
			if (asset.duration_seconds! < 2 || asset.duration_seconds! > 15)
				throw new Error(
					`Video reference ${assetId} must be 2-15 seconds; select a frame for shorter or longer clips`,
				)
			videoDuration += asset.duration_seconds!
			videos.push(resolvedId)
			label = `<Video ${videos.length}>`
		}
		referenceAssets.push({ asset_id: resolvedId, label, kind })
		labels.push(
			`${label}: ${ref.scene_id ? `Scene ${ref.scene_id}` : `Asset ${ref.asset_id}`}${ref.frame ? ` (${ref.frame} frame)` : ""}. ${ref.purpose ?? "Visual continuity with this reference."}`,
		)
	}
	checkReferenceCounts(scene, [
		...Array.from({ length: identityCount }, () => "image"),
		...images.map(() => "image"),
		...videos.map(() => "video"),
	])
	if (videoDuration > 15) throw new Error("Combined video references exceed 15 seconds")
	if (scene.type === "picture")
		args.reference_paths = [
			...(Array.isArray(args.reference_paths) ? (args.reference_paths as unknown[]) : []),
			...images.map((id) => getAssetLocalPath(id)),
		]
	else {
		if (images.length)
			args.reference_images = [
				...(Array.isArray(args.reference_images) ? (args.reference_images as unknown[]) : []),
				...images,
			]
		if (videos.length) args.reference_videos = videos
	}
	const field = scene.type === "picture" ? "instruction" : "prompt"
	args[field] = `${String(args[field])}\n\nReference roles:\n${labels.join("\n")}`
	if (String(args[field]).length > 12000)
		throw new Error(`Resolved prompt for scene ${scene.id} exceeds 12000 characters; shorten reference purposes`)
	task.reference_assets = referenceAssets
	return args
}
export async function publishComic(record: ComicRecord) {
	if (
		record.version === 2 &&
		record.scenes.some(
			(scene) =>
				!scene.asset_id ||
				record.reviews?.[scene.id]?.accepted !== true ||
				record.reviews[scene.id].asset_id !== scene.asset_id,
		)
	)
		throw new Error("A story cannot publish until every saved scene has passed visual review")
	const manifest = {
		schema: "clara.comic-strip",
		version: 1,
		id: record.id,
		title: record.plan.title,
		scenes: record.scenes,
		recipe: record.plan,
		...(record.profile ? { clara_profile: record.profile } : {}),
		...(record.request ? { request: record.request, visual_reviews: record.reviews } : {}),
	}
	const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n")
	const existing = getAssetWithSha256(record.asset_id)
	if (existing && existing.sha256 !== createHash("sha256").update(bytes).digest("hex"))
		throw new Error("Stored comic manifest does not match the completed strip")
	const asset =
		existing ??
		(await saveAssetBuffer(bytes, {
			id: record.asset_id,
			filename: "comic-strip.json",
			mimeType: "application/vnd.clara.comic-strip+json",
			source: "tool",
			ownedAssetIds: record.scenes.flatMap((scene) => {
				const intent = record.plan.scenes.find((item) => item.id === scene.id)
				return [
					...(!intent?.asset_id && scene.asset_id ? [scene.asset_id] : []),
					...(!intent?.narration?.asset_id && scene.narration_asset_id ? [scene.narration_asset_id] : []),
				]
			}),
			provenance: {
				tool: "generate_comic_strip",
				job_id: record.id,
				parameters: { recipe: record.plan, request: record.request, visual_reviews: record.reviews },
			},
		}))
	return {
		ok: true,
		text: `Comic strip completed: [Play ${record.plan.title.replaceAll("[", "").replaceAll("]", "")}](/app/comic-strip?asset=${encodeURIComponent(asset.id)}) · [Download JSON](${asset.url})`,
		data: { comic_strip_id: record.id, asset_id: asset.id, manifest },
		artifacts: [{ type: "comic_strip", id: asset.id, url: asset.url }],
	}
}
