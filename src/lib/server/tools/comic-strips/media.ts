import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { appRoot } from "../../core/app-root"
import { getAsset, getAssetLocalPath, getAssetWithSha256, saveAssetBuffer } from "../../chat/assets"
import type { ComicPlan } from "./spec"
import type { ComicTask, ComicManifestScene, ComicRecord } from "./store"

const exec = promisify(execFile)
export async function inspectComicAsset(id: string, kind: "picture" | "animation" | "narration") {
	const asset = getAsset(id)
	const prefix = kind === "picture" ? "image/" : kind === "animation" ? "video/" : "audio/"
	if (!asset?.mimeType.startsWith(prefix)) throw new Error(`Asset ${id} is not an owned ${kind} asset`)
	const path = getAssetLocalPath(id)
	if (!(await stat(path)).isFile()) throw new Error(`Asset ${id} has no media file`)
	if (kind === "picture") return { asset_id: id }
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
export async function compileComic(plan: ComicPlan): Promise<Omit<ComicRecord, "id" | "asset_id" | "status">> {
	for (const character of plan.characters)
		if (character.reference_asset_id) await referenceAsset(character.reference_asset_id)
	let profile: Record<string, unknown> | undefined
	let claraReference: string | undefined
	if (plan.scenes.some((scene) => scene.character === "clara")) {
		const folder = join(appRoot(), "data/video")
		profile = JSON.parse(await readFile(join(folder, "clara-visual-profile.json"), "utf8")) as Record<
			string,
			unknown
		>
		if (
			profile.reference !== "clara-reference.webp" ||
			!Number.isInteger(profile.version) ||
			Number(profile.version) < 1
		)
			throw new Error("Invalid Clara visual profile")
		for (const key of ["identity", "style", "anatomy", "motion"])
			if (typeof profile[key] !== "string" || !profile[key])
				throw new Error("Invalid Clara visual profile instructions")
		const bytes = await readFile(join(folder, "clara-reference.webp"))
		const sha = createHash("sha256").update(bytes).digest("hex")
		if (sha !== profile.reference_sha256) throw new Error("Clara reference does not match her visual profile")
		claraReference = "comic-reference-" + sha
		const stored = getAssetWithSha256(claraReference)
		if (stored && stored.sha256 !== sha) throw new Error("Clara snapshot asset does not match her reference")
		if (!stored)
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
			const character = plan.characters.find((item) => item.id === scene.character)
			const ref = scene.character === "clara" ? claraReference : character?.reference_asset_id
			const prompt = [
				scene.character === "clara" ? profile!.identity : character?.description,
				`Scene: ${scene.prompt!}`,
				plan.setting ? `Shared setting: ${plan.setting}` : undefined,
				plan.characters.length
					? "Story character definitions: " +
						plan.characters.map((item) => `${item.id}: ${item.description}`).join("; ")
					: undefined,
				scene.character === "clara" ? profile!.style : undefined,
				plan.style,
				scene.character === "clara" ? profile!.anatomy : undefined,
				scene.character === "clara" && scene.type === "animation" ? profile!.motion : undefined,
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
				}
			} else {
				tool = ref ? "edit_image" : "generate_image"
				args = {
					width: 1024,
					height: 608,
					...(ref ? { input_path: await referenceAsset(ref), instruction: prompt } : { prompt }),
				}
			}
			tasks.push({ scene_id: scene.id, role: "visual", tool, args })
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
					mode: "custom",
					voice: "Sohee",
					instructions: scene.narration.instructions,
					language: scene.narration.language ?? "Auto",
				},
			})
		}
		scenes.push(output)
	}
	return { plan, tasks, scenes, profile, completed_tasks: [] }
}
export async function publishComic(record: ComicRecord) {
	const manifest = {
		schema: "clara.comic-strip",
		version: 1,
		id: record.id,
		title: record.plan.title,
		scenes: record.scenes,
		recipe: record.plan,
		...(record.profile ? { clara_profile: record.profile } : {}),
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
			provenance: { tool: "generate_comic_strip", job_id: record.id, parameters: { recipe: record.plan } },
		}))
	return {
		ok: true,
		text: `Comic strip completed: [Play ${record.plan.title.replaceAll("[", "").replaceAll("]", "")}](/app/comic-strip?asset=${encodeURIComponent(asset.id)}) · [Download JSON](${asset.url})`,
		data: { comic_strip_id: record.id, asset_id: asset.id, manifest },
		artifacts: [{ type: "comic_strip", id: asset.id, url: asset.url }],
	}
}
