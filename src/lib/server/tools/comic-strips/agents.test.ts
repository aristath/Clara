import { testJobStore } from "../jobs/test-support"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import Database from "better-sqlite3"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ToolJobStore } from "../jobs/store"
import { ComicStore } from "./store"
import { executeComicAgent } from "./agents"

const mocks = vi.hoisted(() => ({
	baseUrl: "",
	model: "fixture",
	apiKey: "test",
	pixels: new Map<string, string>(),
	assets: new Map<string, { id: string; mimeType: string; filename: string; url: string; sizeBytes: number }>(),
}))
vi.mock("../../core/settings", () => ({
	loadSettings: () =>
		Promise.resolve({ defaultModel: mocks.model, llmBaseUrl: mocks.baseUrl, llmApiKey: mocks.apiKey }),
}))
vi.mock("../../chat/assets", () => ({
	getAsset: (id: string) => mocks.assets.get(id) ?? null,
	getAssetDataUrl: (id: string) =>
		Promise.resolve(mocks.pixels.get(id) ?? `data:image/png;base64,${Buffer.from(id).toString("base64")}`),
}))
vi.mock("./media", () => ({ inspectComicAsset: () => Promise.resolve({ duration_seconds: 4, include_audio: true }) }))
vi.mock("./frames", () => ({
	extractComicFrame: (_strip: string, _asset: string, frame: string) => Promise.resolve("frame-" + frame),
}))
let db: Database.Database
let server: Server | undefined
let jobs: ToolJobStore
let root: ReturnType<ToolJobStore["create"]>
const requests: { messages: { role: string; content: unknown }[]; tools?: unknown; response_format?: unknown }[] = []
const replies: unknown[] = []
beforeEach(async () => {
	db = new Database(":memory:")
	jobs = testJobStore()
	root = jobs.create({
		name: "generate_comic_strip",
		args: { story: "1. Clara walks in rain.\n2. Close-up of her hand opening a door." },
		callId: "root",
		mode: "async",
		owner: { userId: "test", sessionId: "chat", runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	new ComicStore(jobs).create(root.id, {
		version: 2,
		request: { story: root.args.story as string },
		phase: "planning",
		plan: { title: "Story", characters: [], scenes: [] },
		tasks: [],
		scenes: [],
		completed_tasks: [],
		reviews: {},
	})
	mocks.model = "fixture"
	mocks.apiKey = "test"
	mocks.pixels.clear()
	requests.length = 0
	replies.length = 0
	mocks.assets.clear()
	for (const id of ["candidate", "identity", "prior", "frame-first", "frame-middle", "frame-last"])
		mocks.assets.set(id, {
			id,
			mimeType: "image/png",
			filename: id + ".png",
			url: "/api/assets/" + id,
			sizeBytes: 100,
		})
	mocks.assets.set("video", {
		id: "video",
		mimeType: "video/mp4",
		filename: "video.mp4",
		url: "/api/assets/video",
		sizeBytes: 100,
	})
	server = createServer((req, res) => {
		void (async () => {
			let body = ""
			for await (const chunk of req) body += String(chunk)
			requests.push(JSON.parse(body) as (typeof requests)[number])
			res.writeHead(200, { "content-type": "application/json" })
			res.end(
				JSON.stringify({
					id: "fixture",
					object: "chat.completion",
					created: 1,
					model: "fixture",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: JSON.stringify(replies.shift()) },
							finish_reason: "stop",
						},
					],
				}),
			)
		})()
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	mocks.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
})
afterEach(async () => {
	server?.close()
	if (server) await once(server, "close")
	server = undefined
	db.close()
})
function stage(name: string, args: Record<string, unknown> = {}) {
	return jobs.create({
		name,
		args: { strip_id: root.id, ...args },
		callId: name + crypto.randomUUID(),
		mode: "wait",
		owner: { ...root.owner, parentJobId: root.id },
		resources: [],
		dependencies: [],
	})
}
it("plans in a fresh small context and corrects an incomplete scene sequence before any render", async () => {
	replies.push(
		{ title: "Incomplete", characters: [], scenes: [{ id: "s1", type: "picture", prompt: "rain" }] },
		{
			title: "Story",
			characters: [],
			scenes: [
				{ id: "s1", type: "picture", prompt: "Clara walks in rain", use_clara_reference: true, characters: [] },
				{
					id: "s2",
					type: "picture",
					prompt: "Close-up of the hand opening the door",
					use_clara_reference: false,
					references: [{ scene_id: "s1", purpose: "sleeve continuity" }],
				},
			],
		},
	)
	const result = await executeComicAgent(stage("comic_story_plan"), jobs, new AbortController().signal)
	expect(result.ok).toBe(true)
	expect((result.data?.plan as { scenes: unknown[] }).scenes).toHaveLength(2)
	expect(
		(result.data?.plan as { scenes: { characters?: string[] }[] }).scenes.map((scene) => scene.characters),
	).toEqual([["clara"], []])
	expect(requests).toHaveLength(2)
	expect(requests[1].messages[0].content).toContain("requested 2 scenes")
	expect(requests[0].messages).toHaveLength(2)
	expect(requests[0].tools).toBeUndefined()
	expect(requests[0].response_format).toEqual({ type: "json_object" })
})
it("passes actual candidate and reference pixels to the reviewer, and stores a rejection as a successful inspection", async () => {
	const store = new ComicStore(jobs),
		record = store.get(root.id)!
	record.plan = {
		title: "Story",
		characters: [],
		scenes: [{ id: "s1", type: "picture", prompt: "Close-up of a hand opening the door" }],
	}
	record.scenes = [{ id: "s1", type: "picture", asset_id: "candidate", advance: "manual" }]
	record.tasks = [
		{
			scene_id: "s1",
			role: "visual",
			tool: "edit_image",
			args: {},
			identity_assets: [{ asset_id: "identity", character: "clara" }],
			references: [{ asset_id: "prior", purpose: "same door" }],
			reference_assets: [{ asset_id: "prior", kind: "image", label: "<image2>" }],
		},
	]
	store.save(record)
	replies.push({
		accepted: false,
		reason: "The image is a collage with an unwanted portrait",
		retry_prompt: "One hand close-up, no face or collage",
		characters: [],
	})
	const result = await executeComicAgent(
		stage("comic_scene_review", { scene_id: "s1", asset_id: "candidate" }),
		jobs,
		new AbortController().signal,
	)
	expect(result).toMatchObject({ ok: true, data: { review: { accepted: false, characters: [] } } })
	const parts = requests[0].messages[1].content as { type: string; image_url?: { url: string } }[]
	expect(parts.filter((part) => part.type === "image_url").map((part) => part.image_url?.url)).toEqual(
		["candidate", "identity", "prior"].map((id) => `data:image/png;base64,${Buffer.from(id).toString("base64")}`),
	)
	expect(requests[0].messages[0].content).toContain("reject grids")
})
it("reviews ordered first, middle and last animation frames rather than pretending filenames prove motion", async () => {
	const store = new ComicStore(jobs),
		record = store.get(root.id)!
	record.plan = {
		title: "Motion",
		characters: [],
		scenes: [{ id: "s1", type: "animation", prompt: "Clara raises her arm" }],
	}
	record.scenes = [{ id: "s1", type: "animation", asset_id: "video", advance: "media_end" }]
	store.save(record)
	replies.push({ accepted: true, reason: "The ordered frames show the requested action" })
	await executeComicAgent(
		stage("comic_scene_review", { scene_id: "s1", asset_id: "video" }),
		jobs,
		new AbortController().signal,
	)
	const parts = requests[0].messages[1].content as { type: string; image_url?: { url: string } }[]
	expect(parts.filter((part) => part.type === "image_url").map((part) => part.image_url?.url)).toEqual(
		["frame-first", "frame-middle", "frame-last"].map(
			(id) => `data:image/png;base64,${Buffer.from(id).toString("base64")}`,
		),
	)
})
it("refuses manufactured assets and unrelated or stale review jobs before any model call", async () => {
	const unrelated = stage("comic_scene_review", { scene_id: "s1", asset_id: "private" })
	await expect(executeComicAgent(unrelated, jobs, new AbortController().signal)).rejects.toThrow(
		"current saved scene",
	)
	expect(requests).toHaveLength(0)
	replies.push(
		{
			title: "Bad",
			characters: [],
			scenes: [
				{ id: "s1", type: "picture", asset_id: "private", description: "rain" },
				{ id: "s2", type: "picture", prompt: "door" },
			],
		},
		{
			title: "Bad",
			characters: [],
			scenes: [
				{ id: "s1", type: "picture", asset_id: "private", description: "rain" },
				{ id: "s2", type: "picture", prompt: "door" },
			],
		},
	)
	await expect(executeComicAgent(stage("comic_story_plan"), jobs, new AbortController().signal)).rejects.toThrow(
		"supplied asset_id",
	)
})
it("repairs the same request by restoring its saved plan and approved assets without asking the model to reinvent it", async () => {
	const store = new ComicStore(jobs),
		source = store.get(root.id)!
	source.plan = {
		title: "Story",
		characters: [],
		scenes: [
			{ id: "s1", type: "picture", prompt: "Clara walks in rain", characters: ["clara"] },
			{
				id: "s2",
				type: "picture",
				prompt: "A hand opens the door",
				references: [{ scene_id: "s1", purpose: "same sleeve" }],
			},
		],
	}
	source.scenes = [
		{ id: "s1", type: "picture", asset_id: "candidate", advance: "manual" },
		{ id: "s2", type: "picture", advance: "manual" },
	]
	source.profile = { reference_sha256: "original-identity", style: "Original anime style" }
	source.reviews = { s1: { asset_id: "candidate", accepted: true, reason: "Correct" } }
	store.save(source)
	const next = jobs.create({
		...root,
		args: { ...root.args, reuse_from: root.id },
		callId: "repair",
		owner: root.owner,
	})
	store.create(next.id, {
		version: 2,
		request: { ...source.request!, reuse_from: root.id },
		phase: "planning",
		plan: { title: "Story", characters: [], scenes: [] },
		tasks: [],
		scenes: [],
		completed_tasks: [],
		reviews: {},
	})
	const job = jobs.create({
		name: "comic_story_plan",
		args: { strip_id: next.id },
		callId: "plan",
		mode: "wait",
		owner: { ...root.owner, parentJobId: next.id },
		resources: [],
		dependencies: [],
	})
	const result = await executeComicAgent(job, jobs, new AbortController().signal)
	expect(result.data?.profile).toEqual(source.profile)
	expect(result.data?.plan).toMatchObject({
		scenes: [{ asset_id: "candidate", description: "Clara walks in rain" }, { prompt: "A hand opens the door" }],
	})
	expect(requests).toHaveLength(0)
})

// Explicitly opt in: this checks the existing vision model with saved pixels, never the image/video GPU.
it.skipIf(!process.env.COMIC_VISION_EVAL_CONFIG)(
	"recognizes historical collage failures and a matching single-scene control using the configured vision model",
	async () => {
		const config = JSON.parse(readFileSync(process.env.COMIC_VISION_EVAL_CONFIG!, "utf8")) as {
			llmBaseUrl: string
			llmApiKey: string
			defaultModel: string
		}
		mocks.baseUrl = config.llmBaseUrl
		mocks.model = config.defaultModel
		mocks.apiKey = config.llmApiKey
		const folder = process.env.COMIC_VISION_EVAL_ASSETS!
		for (const [id, file, mime] of [
			["candidate", "scene-1.png", "image/png"],
			["prior", "scene-4.png", "image/png"],
			["identity", "identity.webp", "image/webp"],
		]) {
			mocks.pixels.set(id, `data:${mime};base64,${readFileSync(folder + "/" + file).toString("base64")}`)
		}
		const store = new ComicStore(jobs),
			record = store.get(root.id)!
		const outcomes = []
		for (const [id, intent, style, accepted] of [
			[
				"candidate",
				"ONE full-frame scene of Clara alone on a rainy street carrying a yellow umbrella. No club, cat, bathroom, borders, panels or collage.",
				"Contemporary anime illustration",
				false,
			],
			[
				"prior",
				"ONE full-frame wide photographic view of a nightclub interior with a crowd dancing under colored lights.",
				"Photographic",
				true,
			],
		] as const) {
			record.request = { story: "1. " + intent }
			record.plan = {
				title: "Scene",
				style,
				characters: [],
				scenes: [{ id: "s1", type: "picture", prompt: intent }],
			}
			record.scenes = [{ id: "s1", type: "picture", asset_id: id, advance: "manual" }]
			record.tasks =
				id === "candidate"
					? [
							{
								scene_id: "s1",
								role: "visual",
								tool: "edit_image",
								args: {},
								identity_assets: [{ asset_id: "identity", character: "clara" }],
							},
						]
					: []
			store.save(record)
			const result = await executeComicAgent(
				stage("comic_scene_review", { scene_id: "s1", asset_id: id }),
				jobs,
				AbortSignal.timeout(120000),
			)
			outcomes.push({ id, result })
			writeFileSync(folder + "/new-reviewer-evaluation.json", JSON.stringify(outcomes, null, 2))
			expect(result.data?.review).toMatchObject({ accepted })
		}
	},
	250000,
)

it.skipIf(!process.env.COMIC_VISION_EVAL_CONFIG)(
	"plans a synthetic eleven-scene story with individual prompts and deliberate references on the configured model",
	async () => {
		const config = JSON.parse(readFileSync(process.env.COMIC_VISION_EVAL_CONFIG!, "utf8")) as {
			llmBaseUrl: string
			llmApiKey: string
			defaultModel: string
		}
		mocks.baseUrl = config.llmBaseUrl
		mocks.model = config.defaultModel
		mocks.apiKey = config.llmApiKey
		const folder = process.env.COMIC_VISION_EVAL_ASSETS!
		// Synthetic storyboard; no private transcript or message identifiers are required.
		const story = [
			"1. Clara walks along a rainy street holding a yellow umbrella.",
			"2. Clara pauses beside a library door.",
			"3. Close-up of her hand opening the same door; preserve the sleeve and door from scene two, with no face visible.",
			"4. Wide view of the library interior with bookshelves and tables, without a foreground portrait.",
			"5. Clara enters the library carrying the folded yellow umbrella.",
			"6. Close-up of a hand choosing a blue book from a shelf.",
			"7. Wide view of a reading table beside the window.",
			"8. Close-up of a reading lamp on that table.",
			"9. A small blue bird rests outside the window.",
			"10. Clara closes the blue book at the reading table.",
			"11. Clara leaves the library after the rain stops.",
		].join("\n") + " Use separate anime pictures with no narration."
		const store = new ComicStore(jobs),
			record = store.get(root.id)!
		record.request = { story }
		store.save(record)
		const result = await executeComicAgent(stage("comic_story_plan"), jobs, AbortSignal.timeout(120000))
		writeFileSync(folder + "/new-planner-evaluation.json", JSON.stringify(result, null, 2))
		const plan = result.data!.plan as {
			scenes: {
				id: string
				type: string
				prompt: string
				characters?: string[]
				references?: { scene_id?: string; purpose?: string }[]
			}[]
		}
		expect(plan.scenes).toHaveLength(11)
		expect(plan.scenes.every((s) => s.type === "picture")).toBe(true)
		expect(plan.scenes[0].characters).toContain("clara")
		expect(plan.scenes[4].characters).toContain("clara")
		expect(plan.scenes[2].characters ?? []).not.toContain("clara")
		expect(plan.scenes[3].characters ?? []).not.toContain("clara")
		expect(plan.scenes[2].references?.length).toBeGreaterThan(0)
		expect(plan.scenes[0].prompt).toMatch(/umbrella/i)
		expect(plan.scenes.slice(0, 8).some((s) => /\bcat\b/i.test(s.prompt))).toBe(false)
	},
	130000,
)

it("keeps canonical identity available for review when a framing correction omitted generation portraits", async () => {
	const store = new ComicStore(jobs),
		record = store.get(root.id)!
	record.profile = { reference_sha256: "known" }
	const identity = mocks.assets.get("identity")!
	mocks.assets.set("comic-reference-known", { ...identity, id: "comic-reference-known" })
	record.plan = {
		title: "Frame",
		characters: [],
		scenes: [{ id: "s1", type: "picture", prompt: "Hand-only close-up", characters: [] }],
	}
	record.scenes = [{ id: "s1", type: "picture", asset_id: "candidate", advance: "manual" }]
	record.tasks = [{ scene_id: "s1", role: "visual", tool: "generate_image", args: {}, identity_assets: [] }]
	store.save(record)
	replies.push({ accepted: true, reason: "The requested hand-only composition matches" })
	const result = await executeComicAgent(
		stage("comic_scene_review", { scene_id: "s1", asset_id: "candidate" }),
		jobs,
		new AbortController().signal,
	)
	expect(result.data?.inspected_image_ids).toEqual(["candidate", "comic-reference-known"])
})
