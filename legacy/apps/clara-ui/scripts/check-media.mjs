/* global document,window,innerWidth,getComputedStyle */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA0cAAAAASUVORK5CYII=",
	"base64",
)
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = [],
		lists = [],
		generated = [],
		jobs = []
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
	})
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
	let profile = "user-1",
		failList = false,
		failDetails = false,
		failPreview = false,
		failCancel = false,
		loseDelete = false,
		loseRegeneration = false,
		jobReads = 0,
		failEdit = false,
		loseEdit = false,
		failCatalog = false,
		failJobs = false,
		loseCreation = false,
		loseUpload = false,
		failUpload = "",
		switchOnWrite = false,
		switchAfterWrite = false,
		socket,
		sequence = 0,
		holdDetails = null,
		holdJobs = false,
		heldJobs = Promise.withResolvers(),
		releaseJobs = Promise.withResolvers(),
		held = Promise.withResolvers(),
		release = Promise.withResolvers()
	const asset = (id, filename, mimeType, extra = {}) => ({
		id,
		filename,
		mimeType,
		sizeBytes: png.length,
		url: "/api/assets/" + encodeURIComponent(id),
		source: "upload",
		createdAt: 1700000000000,
		description: "Description " + id,
		people: ["John"],
		tags: ["tag,with,commas"],
		...extra,
	})
	const assets = [
		asset("image", "sample.png", "image/png", { canRegenerate: true, width: 640, height: 480 }),
		asset("second-image", "second.png", "image/png", {}),
		asset("video", "clip.mp4", "video/mp4"),
		asset("audio", "sound.wav", "audio/wav"),
		asset("text", "note.json", "application/json"),
		asset("speech", "spoken.json", "audio/vnd.clara.speech+json"),
		asset("binary", "data.bin", "application/octet-stream"),
		asset("breathing", "Breathe", "audio/wav", { source: "breathing" }),
		asset("shared:one", "Clara.png", "image/png", { origin: "clara-subconscious", source: "tool" }),
	]
	for (let i = 0; i < 48; i++) assets.push(asset("extra-" + i, "extra-" + i + ".png", "image/png"))
	const contents = new Map(assets.map((item) => [item.id, png]))
	const imageModel = {
		id: "image-model",
		name: "Image model",
		kind: "image",
		available: true,
		defaults: {
			width: 512,
			height: 512,
			steps: 20,
			guidance: 0,
			sampler: "euler",
			enabled: false,
			modes: ["fast"],
			presets: [{ id: "watercolor" }],
		},
		fields: [
			{ key: "width", label: "Width", type: "integer", min: 32, max: 4096, step: 32 },
			{ key: "height", label: "Height", type: "integer", min: 32, max: 4096, step: 32 },
			{ key: "steps", label: "Steps", type: "integer", min: 1 },
			{ key: "guidance", label: "Guidance", type: "number", min: 0, step: 0.5, description: "Fixture guidance" },
			{
				key: "sampler",
				label: "Sampler",
				type: "string",
				options: ["euler", "dpm"],
				optionLabels: { dpm: "DPM" },
			},
			{ key: "negative_prompt", label: "Negative prompt", type: "string" },
			{ key: "enabled", label: "Enhance", type: "boolean" },
			{
				key: "modes",
				label: "Modes",
				type: "array",
				options: ["fast", "quality"],
				optionLabels: { quality: "Quality mode" },
			},
			{
				key: "presets",
				label: "Presets",
				type: "array",
				min: 0,
				max: 2,
				step: 0.05,
				choices: [
					{ id: "watercolor", name: "Watercolor", kind: "style", strength: 1 },
					{ id: "detail", name: "Detail", kind: "content", strength: 0.8 },
					{ id: "evening", name: "Evening", kind: "scene", strength: 0.6 },
				],
			},

			{
				key: "adapters",
				label: "Styles",
				type: "array",
				min: 0,
				max: 2,
				step: 0.05,
				choices: [
					{ id: "style1", name: "Painter", description: "Paint brush style", tags: ["color"], strength: 0.8 },
					{ id: "style2", name: "Film", description: "Film look", tags: ["cinema"], strength: 1 },
				],
			},
		],
		references: { images: 0, videos: 0, audios: 0, total: 0 },
	}
	const wan = {
		id: "wan-remix",
		name: "WAN Remix",
		kind: "video",
		available: true,
		defaults: { width: 512, height: 512, steps: 20, switch_step: 15, duration_seconds: 4 },
		fields: [
			{ key: "width", label: "Width", type: "integer", min: 16, step: 16 },
			{ key: "height", label: "Height", type: "integer", min: 16, step: 16 },
			{ key: "duration_seconds", label: "Duration", type: "number", min: 0.25, step: 0.25 },
			{ key: "steps", label: "Steps", type: "integer", min: 2 },
			{ key: "switch_step", label: "Switch step", type: "integer", min: 1 },
		],
		references: { images: 0, videos: 0, audios: 0, total: 0, startFrame: true, endFrame: true },
	}
	const video = {
		...wan,
		id: "video-model",
		name: "Video model",
		defaults: { width: 512, height: 512, steps: 10, duration_seconds: 4 },
		fields: wan.fields.filter((field) => field.key !== "switch_step"),
		references: { images: 2, videos: 1, audios: 1, total: 3 },
	}
	const catalog = {
		models: [imageModel, wan, video, { ...imageModel, id: "offline", name: "Unavailable model", available: false }],
		defaults: { image: "image-model", video: "wan-remix" },
		warnings: ["Fixture catalog warning"],
	}
	await page.routeWebSocket("**/api/live/ws", (remote) => {
		socket = remote
		remote.send(JSON.stringify({ type: "hello", instance: "media-fixture" }))
		remote.onMessage(() => {})
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({
				authenticated: !!profile,
				activeUserId: profile,
				users: profile ? [{ id: profile, label: profile }] : [],
			})
		if (method !== "GET" && switchOnWrite) {
			profile = "user-2"
			switchOnWrite = false
		}
		const expected = request.headers()["x-clara-expected-user"]
		if (expected && expected !== profile)
			return json({ message: "Profile changed. Refresh media before continuing." }, 409)
		if (method !== "GET")
			writes.push({
				path,
				method,
				body: request.headers()["content-type"]?.includes("application/json") ? request.postDataJSON() : null,
			})
		if (path === "/api/media-generations") {
			if (method === "GET") {
				if (!url.searchParams.has("catalog")) {
					jobReads++
					if (holdJobs) {
						holdJobs = false
						const snapshot = structuredClone(jobs)
						heldJobs.resolve()
						await releaseJobs.promise
						return json({ jobs: snapshot })
					}
				}
				return url.searchParams.has("catalog")
					? failCatalog
						? json({ message: "Catalog unavailable" }, 503)
						: json(catalog)
					: failJobs
						? json({ message: "Jobs unavailable" }, 503)
						: json({ jobs })
			}
			const body = request.postDataJSON()
			generated.push(body)
			let job = jobs.find((job) => job.requestId === body.requestId)
			if (!job) {
				job = {
					id: "job-" + body.requestId,
					requestId: body.requestId,
					kind: body.kind,
					model: body.model,
					prompt: body.prompt,
					status: "queued",
					createdAt: Date.now(),
					updatedAt: Date.now(),
					assetIds: [],
					error: null,
				}
				jobs.unshift(job)
			}
			return loseCreation ? json({ message: "Receipt interrupted" }, 503) : json(job, 202)
		}
		if (path.startsWith("/api/media-generations/")) {
			const job = jobs.find((job) => job.id === decodeURIComponent(path.split("/").at(-1)))
			if (!job) return json({ message: "Creation not found" }, 404)
			if (method === "DELETE" && failCancel) return json({ message: "Cancel unavailable" }, 503)
			if (method === "DELETE") job.status = "cancelled"
			return json(job)
		}
		if (path === "/api/media") {
			lists.push(Object.fromEntries(url.searchParams))
			if (failList) return json({ message: "Library unavailable" }, 503)
			let items = profile === "user-1" ? assets : []
			const search = (url.searchParams.get("search") ?? "").toLowerCase(),
				kind = url.searchParams.get("kind"),
				source = url.searchParams.get("source")
			if (search)
				items = items.filter((asset) =>
					[asset.filename, asset.description, ...asset.people, ...asset.tags]
						.join(" ")
						.toLowerCase()
						.includes(search),
				)
			if (kind && kind !== "all")
				items = items.filter(
					(asset) =>
						(asset.mimeType.startsWith("image/")
							? "image"
							: asset.mimeType.startsWith("audio/")
								? "audio"
								: asset.mimeType.startsWith("video/")
									? "video"
									: "other") === kind,
				)
			if (source === "uploaded") items = items.filter((asset) => asset.source === "upload")
			if (source === "generated") items = items.filter((asset) => asset.source === "tool")
			const total = items.length,
				limit = Number(url.searchParams.get("limit") ?? 48),
				offset = Number(url.searchParams.get("offset") ?? 0)
			return json({
				items: items.slice(offset, offset + limit),
				total,
				sizeBytes: items.reduce((sum, asset) => sum + asset.sizeBytes, 0),
			})
		}
		if (path === "/api/assets" && method === "POST") {
			const form = await new Request(request.url(), {
					method: "POST",
					headers: request.headers(),
					body: request.postDataBuffer(),
				}).formData(),
				file = form.get("file")
			if (file.name === failUpload) return json({ message: "Upload unavailable" }, 503)
			const id = "upload-" + writes.length,
				item = asset(id, file.name, file.type, { sizeBytes: file.size })
			contents.set(id, Buffer.from(await file.arrayBuffer()))
			assets.unshift(item)
			return loseUpload ? json({ message: "Upload receipt interrupted" }, 503) : json(item, 201)
		}
		if (path.startsWith("/api/assets/")) {
			const id = decodeURIComponent(path.slice("/api/assets/".length)),
				item = assets.find((asset) => asset.id === id)
			if (!item || profile !== "user-1") return json({ message: "Not found" }, 404)
			return url.searchParams.has("meta")
				? json(item)
				: route.fulfill({ body: contents.get(id) ?? png, contentType: item.mimeType })
		}
		if (path.startsWith("/api/media/")) {
			const id = decodeURIComponent(path.slice("/api/media/".length).replace(/\/regenerate$/, "")),
				item = assets.find((asset) => asset.id === id)
			if (!item || profile !== "user-1") return json({ message: "Not found" }, 404)
			if (path.endsWith("/regenerate")) {
				const body = request.postDataJSON()
				const job = {
					id: "regen-" + body.requestId,
					kind: "image",
					model: "image-model",
					prompt: "Regenerated",
					status: "queued",
					createdAt: Date.now(),
					updatedAt: Date.now(),
					assetIds: [],
					error: null,
				}
				if (!jobs.some((row) => row.id === job.id)) jobs.unshift(job)
				return loseRegeneration ? json({ message: "Regeneration receipt interrupted" }, 503) : json(job, 202)
			}
			if (method === "PATCH") {
				if (failEdit) return json({ message: "Edit unavailable" }, 503)
				Object.assign(item, request.postDataJSON())
				if (switchAfterWrite) {
					profile = "user-2"
					switchAfterWrite = false
				}
				return loseEdit ? json({ message: "Edit receipt interrupted" }, 503) : json(item)
			}
			if (method === "DELETE") {
				assets.splice(assets.indexOf(item), 1)
				return loseDelete ? json({ message: "Delete receipt interrupted" }, 503) : json({ ok: true })
			}
			if (holdDetails === id && method === "GET") {
				holdDetails = null
				held.resolve()
				await release.promise
			}
			if (failDetails) return json({ message: "Details unavailable" }, 503)
			if (url.searchParams.has("preview") && failPreview) return json({ message: "Preview unavailable" }, 503)
			if (url.searchParams.has("preview")) return json({ text: '{"hello":"media"}', truncated: true })
			return json({
				...item,
				generationRequest: {
					prompt: "Submitted prompt <script>untrusted</script>",
					model: "chosen-model",
					seed: 42,
					width: 1024,
					height: 1024,
					adapters: [{ filename: "chosen-adapter.safetensors", strength: 1 }],
				},
			})
		}
		if (path.startsWith("/api/audio/speech/"))
			return route.fulfill({
				body:
					JSON.stringify({ type: "audio", pcm: Buffer.alloc(4800).toString("base64") }) +
					"\n" +
					JSON.stringify({ type: "done" }) +
					"\n",
				contentType: "application/x-ndjson",
			})
		if (path === "/api/display") return json({ ok: true })
		return json([])
	})
	await page.clock.install()
	await page.goto(`http://127.0.0.1:${port}/media`)
	const root = page.locator(".media-library"),
		viewer = page.getByRole("dialog", { name: "Media preview", exact: true }),
		creator = page.getByRole("dialog", { name: "Create media", exact: true })
	const options = async (action) => {
		await page.getByRole("button", { name: "Library options", exact: true }).click()
		await page
			.getByRole("dialog", { name: "Library options", exact: true })
			.getByRole("button", { name: action, exact: true })
			.click()
	}
	const action = async (name, label) => {
		await page.getByRole("button", { name: "Actions for " + name, exact: true }).click()
		await page
			.getByRole("dialog", { name: "Media actions", exact: true })
			.getByRole("button", { name: label, exact: true })
			.click()
	}
	const closeViewer = () => viewer.getByRole("button", { name: "Close media preview", exact: true }).click()
	const expand = async (label) => {
		const panel = creator.locator("details").filter({ has: page.locator("summary", { hasText: label }) })
		if ((await panel.getAttribute("open")) === null) await panel.locator("summary").click()
	}
	const creatorReady = async () => {
		await creator.waitFor()
		await page.waitForFunction(
			() => !document.querySelector('.media-create-dialog [aria-label="Prompt"]').matches(":disabled"),
		)
	}
	await page.getByRole("button", { name: "Preview sample.png", exact: true }).waitFor()
	assert.equal(lists[0].limit, "48")
	// Preview arrows follow the filtered order across pages, retaining the current item on failure.
	const previewName = (name) => viewer.getByRole("heading", { name, exact: true }).waitFor()
	await page.getByRole("button", { name: "Preview sample.png", exact: true }).click()
	await previewName("sample.png")
	const initialReads = lists.length
	await page.keyboard.press("ArrowLeft")
	assert.equal(lists.length, initialReads)
	await page.keyboard.press("ArrowRight")
	await previewName("second.png")
	failList = true
	await page.keyboard.press("ArrowRight")
	await viewer.getByText("Library unavailable", { exact: true }).waitFor()
	await previewName("second.png")
	failList = false
	await page.keyboard.press("ArrowRight")
	await previewName("clip.mp4")
	await viewer.locator("video").focus()
	const videoReads = lists.length
	await page.keyboard.press("ArrowRight")
	assert.equal(lists.length, videoReads)
	await viewer.getByRole("button", { name: "Close media preview", exact: true }).focus()
	await page.keyboard.press("ArrowLeft")
	await previewName("second.png")
	await viewer.getByRole("button", { name: "Edit details", exact: true }).click()
	await viewer.getByRole("textbox", { name: "Filename", exact: true }).press("ArrowLeft")
	assert.equal(await viewer.getByRole("textbox", { name: "Filename", exact: true }).inputValue(), "second.png")
	await closeViewer()
	await root.getByRole("searchbox", { name: "Search media", exact: true }).fill("extra-")
	await page.getByRole("button", { name: "Preview extra-0.png", exact: true }).waitFor()
	await page.getByRole("button", { name: "Preview extra-47.png", exact: true }).click()
	await previewName("extra-47.png")
	const lastReads = lists.length
	await page.keyboard.press("ArrowRight")
	assert.equal(lists.length, lastReads)
	await page.keyboard.press("ArrowLeft")
	await previewName("extra-46.png")
	assert.equal(lists.at(-1).search, "extra-")
	await closeViewer()
	await root.getByRole("searchbox", { name: "Search media", exact: true }).fill("")
	await page.getByRole("button", { name: "Preview sample.png", exact: true }).waitFor()
	await page.getByRole("button", { name: "Preview extra-38.png", exact: true }).waitFor()
	const acrossPage = page.getByRole("button", { name: "Preview extra-38.png", exact: true })
	await acrossPage.click()
	await previewName("extra-38.png")
	await page.keyboard.press("ArrowRight")
	await previewName("extra-39.png")
	assert.equal(lists.at(-1).offset, "48")
	await page.keyboard.press("ArrowLeft")
	await previewName("extra-38.png")
	await closeViewer()
	assert.equal(await acrossPage.evaluate((node) => node === document.activeElement), true)
	await root.getByRole("button", { name: "Next", exact: true }).click()
	await root.getByText("Page 2 of 2", { exact: true }).waitFor()
	await root.getByRole("button", { name: "Previous", exact: true }).click()
	await root.getByRole("searchbox", { name: "Search media", exact: true }).fill("no matches")
	await root.getByText("No matching files", { exact: true }).waitFor()
	await root.getByRole("searchbox", { name: "Search media", exact: true }).fill("")
	await page.getByRole("button", { name: "Preview sample.png", exact: true }).waitFor()
	await page.getByRole("button", { name: "Preview second.png", exact: true }).click()
	await viewer.getByRole("img", { name: "second.png", exact: true }).waitFor()
	assert.equal(await viewer.getByRole("link", { name: "Download", exact: true }).isVisible(), true)
	await viewer.getByRole("button", { name: "Show on display", exact: true }).click()
	await viewer.getByText("Shown on display.", { exact: true }).waitFor()
	assert.equal(writes.at(-1).path, "/api/display")
	await closeViewer()
	await action("sample.png", "Copy Markdown")
	await root
		.getByRole("status")
		.filter({ hasText: /^Copied$/ })
		.waitFor()
	assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "![sample.png](/api/assets/image)")
	await action("sample.png", "Edit details")
	await viewer.getByRole("textbox", { name: "Filename", exact: true }).waitFor()
	await viewer.getByRole("textbox", { name: "Filename", exact: true }).fill("changed.png")
	await viewer.getByRole("textbox", { name: "Tags", exact: true }).fill("tag,with,commas\nnew")
	failEdit = true
	await viewer.getByRole("button", { name: "Save details", exact: true }).click()
	await viewer.getByText("Edit unavailable", { exact: true }).waitFor()
	assert.equal(await viewer.getByRole("textbox", { name: "Filename", exact: true }).inputValue(), "changed.png")
	failEdit = false
	loseEdit = true
	await viewer.getByRole("button", { name: "Save details", exact: true }).click()
	await viewer.getByRole("heading", { name: "changed.png", exact: true }).waitFor()
	assert.deepEqual(assets.find((asset) => asset.id === "image").tags, ["tag,with,commas", "new"])
	loseEdit = false
	const request = viewer.getByRole("region", { name: "Generator settings", exact: true })
	await request.waitFor()
	assert.deepEqual(JSON.parse(await request.locator("pre").innerText()), {
		prompt: "Submitted prompt <script>untrusted</script>",
		model: "chosen-model",
		seed: 42,
		width: 1024,
		height: 1024,
		adapters: [{ filename: "chosen-adapter.safetensors", strength: 1 }],
	})
	await closeViewer()
	await page.evaluate(() => sessionStorage.setItem("clara-ui-media-regenerate:user-1:image", "damaged request ID"))
	loseRegeneration = true
	await action("changed.png", "Regenerate with new seed")
	await viewer.getByText("Regeneration receipt interrupted", { exact: true }).waitFor()
	const regenerationId = writes.at(-1).body.requestId
	assert.match(regenerationId, /^[0-9a-f-]{36}$/)
	assert.ok(
		await page.evaluate(() =>
			Object.keys(sessionStorage).some((key) => key.startsWith("clara-ui-media-regenerate:user-1:image:recovery:")),
		),
	)
	await closeViewer()
	await page.reload()
	loseRegeneration = false
	const regenerationWrites = writes.filter((write) => write.path.endsWith("/regenerate")).length
	await page.evaluate(() => {
		window.mediaStorageGet = Storage.prototype.getItem
		Storage.prototype.getItem = function (key) {
			if (key === "clara-ui-media-regenerate:user-1:image") throw Error("Read unavailable")
			return window.mediaStorageGet.call(this, key)
		}
	})
	await action("changed.png", "Regenerate with new seed")
	await viewer.getByText(/Saved regeneration receipt could not be read/).waitFor()
	assert.equal(writes.filter((write) => write.path.endsWith("/regenerate")).length, regenerationWrites)
	await page.evaluate(() => {
		Storage.prototype.getItem = window.mediaStorageGet
	})
	await viewer.getByRole("button", { name: "Regenerate with new seed", exact: true }).click()
	await viewer.getByText("Regeneration queued. The original is unchanged.", { exact: true }).waitFor()
	assert.equal(writes.at(-1).body.requestId, regenerationId)
	assert.equal(jobs.length, 1)
	await closeViewer()
	await page.getByRole("button", { name: "Preview note.json", exact: true }).click()
	await viewer.getByText('{"hello":"media"}', { exact: true }).waitFor()
	await viewer.getByText("Showing the first 64 KB. Download for the complete file.", { exact: true }).waitFor()
	await closeViewer()
	await options("Create media")
	await creatorReady()
	await creator.getByRole("combobox", { name: "Model", exact: true }).waitFor()
	await creator.getByRole("textbox", { name: "Prompt", exact: true }).fill("An image")
	await expand("Generation options")
	await creator.getByRole("spinbutton", { name: "Steps", exact: true }).fill("12")
	await creator.getByRole("checkbox", { name: "Enhance", exact: true }).check()
	await creator.getByRole("checkbox", { name: "Quality mode", exact: true }).check()
	const presetSelect = creator.getByRole("combobox", { name: "Add presets", exact: true })
	// The selected default is listed above; all remaining kinds have separate groups.
	assert.deepEqual(
		await presetSelect.locator("optgroup").evaluateAll((groups) => groups.map((group) => group.label)),
		["Content presets", "Scene presets"],
	)
	await presetSelect.selectOption("detail")
	await presetSelect.selectOption("evening")
	await creator.getByRole("spinbutton", { name: "Watercolor strength", exact: true }).fill("0.7")
	await creator.getByRole("button", { name: "Move Evening up", exact: true }).click()
	assert.deepEqual(await creator.locator(".adapter-row > span").allTextContents(), [
		"Watercolor",
		"Evening",
		"Detail",
	])
	await creator.getByRole("button", { name: "Remove Evening", exact: true }).click()
	await creator.getByRole("button", { name: "Remove Detail", exact: true }).click()
	await creator.getByRole("button", { name: "Remove Watercolor", exact: true }).click()
	assert.deepEqual(
		await presetSelect.locator("optgroup").evaluateAll((groups) => groups.map((group) => group.label)),
		["Style presets", "Content presets", "Scene presets"],
	)
	await presetSelect.selectOption("watercolor")

	await creator.getByRole("searchbox", { name: "Search styles", exact: true }).fill("brush")
	await creator.getByRole("combobox", { name: "Add styles", exact: true }).selectOption("style1")
	await creator.getByRole("spinbutton", { name: "Painter strength", exact: true }).fill("0.7")
	loseCreation = true
	await creator.getByRole("button", { name: "Create image", exact: true }).click()
	await creator.getByText("Creation was not confirmed.", { exact: false }).waitFor()
	const first = generated[0]
	assert.equal(first.parameters.steps, 12)
	assert.equal(first.parameters.enabled, true)
	assert.deepEqual(first.parameters.modes, ["fast", "quality"])
	assert.deepEqual(first.parameters.adapters, [{ id: "style1", strength: 0.7 }])
	assert.equal(first.parameters.presets, undefined)
	await creator.getByRole("button", { name: "Close create media", exact: true }).click()
	await page.reload()
	await options("Create media")
	await creatorReady()
	await creator.getByRole("textbox", { name: "Prompt", exact: true }).waitFor()
	await page.waitForFunction(
		() => !document.querySelector('.media-create-dialog [aria-label="Prompt"]').matches(":disabled"),
	)
	assert.equal(await creator.getByRole("textbox", { name: "Prompt", exact: true }).inputValue(), "An image")
	loseCreation = false
	await creator.getByRole("button", { name: "Retry saved request", exact: true }).click()
	await creator.waitFor({ state: "hidden" })
	assert.equal(generated.at(-1).requestId, first.requestId)
	assert.equal(jobs.filter((job) => job.requestId === first.requestId).length, 1)
	const adapterField = imageModel.fields.find((field) => field.key === "adapters")
	adapterField.choices.push({ id: "required-example", name: "Required example", strength: 1, always_load: true })
	await options("Create media")
	await creatorReady()
	await expand("Generation options")
	assert.equal(
		await creator.getByRole("spinbutton", { name: "Required example strength", exact: true }).isDisabled(),
		true,
	)
	assert.equal(
		await creator.getByRole("spinbutton", { name: "Required example strength", exact: true }).inputValue(),
		"1",
	)
	assert.equal(await creator.getByRole("button", { name: "Remove Required example", exact: true }).isDisabled(), true)
	await creator
		.locator(".adapter-row")
		.filter({ hasText: "Required example" })
		.getByText("Always loaded · locked", { exact: true })
		.waitFor()
	await creator.getByRole("button", { name: "Close create media", exact: true }).click()
	adapterField.choices.pop()
	await action("changed.png", "Create video from this image")
	await creatorReady()
	await creator.getByRole("combobox", { name: "Model", exact: true }).waitFor()
	assert.equal(await creator.getByRole("combobox", { name: "Model", exact: true }).inputValue(), "wan-remix")
	await creator.getByRole("textbox", { name: "Prompt", exact: true }).fill("A video")
	await expand("Generation options")
	await creator.getByRole("spinbutton", { name: "Steps", exact: true }).fill("10")
	assert.equal(await creator.getByRole("spinbutton", { name: "Switch step", exact: true }).inputValue(), "5")
	await creator.getByRole("button", { name: "Create video", exact: true }).click()
	await creator.waitFor({ state: "hidden" })
	assert.deepEqual(generated.at(-1).references, { startFrame: "image" })
	assert.equal(generated.at(-1).parameters.switch_step, 5)
	// Filters, independent preview failures, metadata drafts and playback.
	await root.getByText("Filters", { exact: true }).click()
	await root.getByRole("combobox", { name: "Media type", exact: true }).selectOption("video")
	await page.getByRole("button", { name: "Preview clip.mp4", exact: true }).waitFor()
	await page.waitForFunction(() => document.querySelectorAll(".asset-card").length === 1)
	await page.getByRole("button", { name: "Preview clip.mp4", exact: true }).click()
	await viewer.locator("video").waitFor()
	await closeViewer()
	await root.getByRole("combobox", { name: "Media type", exact: true }).selectOption("all")
	await root.getByRole("combobox", { name: "Media source", exact: true }).selectOption("generated")
	await page.getByRole("button", { name: "Preview Clara.png", exact: true }).waitFor()
	await page.waitForFunction(() => document.querySelectorAll(".asset-card").length === 1)
	await root.getByRole("combobox", { name: "Media source", exact: true }).selectOption("all")
	await page.getByRole("button", { name: "Preview changed.png", exact: true }).waitFor()
	failDetails = true
	await page.getByRole("button", { name: "Preview changed.png", exact: true }).click()
	await viewer.getByText("Details unavailable", { exact: true }).waitFor()
	failDetails = false
	await viewer.getByRole("button", { name: "Retry media", exact: true }).click()
	await viewer.getByRole("img", { name: "changed.png", exact: true }).waitFor()
	await viewer.getByRole("button", { name: "Edit details", exact: true }).click()
	await viewer.getByRole("textbox", { name: "Description", exact: true }).fill("Durable metadata draft")
	await viewer.getByRole("textbox", { name: "People", exact: true }).fill("John\nMary")
	await closeViewer()
	await page.reload()
	await action("changed.png", "Edit details")
	await viewer.getByRole("textbox", { name: "Description", exact: true }).waitFor()
	assert.equal(
		await viewer.getByRole("textbox", { name: "Description", exact: true }).inputValue(),
		"Durable metadata draft",
	)
	await viewer.getByRole("button", { name: "Save details", exact: true }).click()
	await viewer.getByText("Durable metadata draft", { exact: true }).waitFor()
	assert.deepEqual(assets.find((item) => item.id === "image").people, ["John", "Mary"])
	await closeViewer()
	failPreview = true
	await page.getByRole("button", { name: "Preview note.json", exact: true }).click()
	await viewer.getByText("Preview unavailable", { exact: true }).waitFor()
	failPreview = false
	await viewer.getByRole("button", { name: "Retry file preview", exact: true }).click()
	await viewer.getByText('{"hello":"media"}', { exact: true }).waitFor()
	await closeViewer()
	for (const [name, selector] of [
		["sound.wav", "audio"],
		["data.bin", null],
		["spoken.json", "clara-speech"],
	]) {
		await page.getByRole("button", { name: "Preview " + name, exact: true }).click()
		if (selector) await viewer.locator(selector).waitFor()
		else await viewer.getByText("Download this file to open it in a compatible app.", { exact: true }).waitFor()
		if (name === "spoken.json") {
			assert.equal(await viewer.locator("clara-speech").getAttribute("expected-user-id"), "user-1")
			await viewer.getByRole("button", { name: "Play on this device", exact: true }).click()
			await viewer.getByRole("button", { name: "Play on this device", exact: true }).waitFor()
			assert.equal(await viewer.locator("clara-speech [role=alert]").textContent(), "")
		}
		await closeViewer()
	}
	await action("Breathe", "Delete")
	await viewer
		.getByText("This also removes its breathing preset and clears it if selected as the default.", { exact: true })
		.waitFor()
	loseDelete = true
	await viewer.getByRole("button", { name: "Delete file", exact: true }).click()
	await viewer.waitFor({ state: "hidden" })
	loseDelete = false
	assert.equal(
		assets.some((item) => item.id === "breathing"),
		false,
	)

	// Partial and lost upload receipts: verified files are not uploaded twice.
	const upload = (name) => ({ name, mimeType: "image/png", buffer: png })
	failUpload = "pending.png"
	loseUpload = true
	await root.locator('input[type="file"]').setInputFiles([upload("recovered.png"), upload("pending.png")])
	await root.getByText(/Uploaded 1 files. Some uploads need attention/).waitFor()
	assert.equal(assets.filter((item) => item.filename === "recovered.png").length, 1)
	await root.getByRole("button", { name: "Preview recovered.png", exact: true }).waitFor()
	await page.reload()
	await root.getByText(/Upload progress was retained/).waitFor()
	const uploadCount = () => writes.filter((item) => item.path === "/api/assets").length
	const beforeUpload = uploadCount()
	assert.equal(
		assets.some((item) => item.filename === "pending.png"),
		false,
	)
	failUpload = ""
	loseUpload = false
	page.once("dialog", (dialog) => dialog.accept())
	await root.locator('input[type="file"]').setInputFiles(upload("pending.png"))
	await root.getByText("Uploaded 1 file.", { exact: true }).waitFor()
	assert.equal(uploadCount(), beforeUpload + 1)
	assert.equal(assets.filter((item) => item.filename === "recovered.png").length, 1)
	assert.deepEqual(
		await page.evaluate(() => JSON.parse(sessionStorage.getItem("clara-ui-media-uploads:user-1") || "[]")),
		[],
	)

	// General video references retain selections on search failure, enforce totals, reorder and upload.
	await options("Create media")
	await creatorReady()
	await creator.getByRole("button", { name: "Video", exact: true }).click()
	await creator.getByRole("combobox", { name: "Model", exact: true }).selectOption("video-model")
	const referencesPanel = creator
		.locator("details")
		.filter({ has: page.locator("summary", { hasText: "Reference files" }) })
	if ((await referencesPanel.getAttribute("open")) === null) await referencesPanel.locator("summary").click()
	const group = (name) =>
		creator.locator("[data-reference]").filter({ has: page.getByRole("heading", { name, exact: true }) })
	const images = group("Reference images"),
		videos = group("Reference videos"),
		audios = group("Reference audio")
	await images.getByRole("option", { name: "changed.png", exact: true }).waitFor({ state: "attached" })
	await images.getByRole("combobox").selectOption("image")
	await images.getByRole("combobox").selectOption("second-image")
	await images.getByRole("button", { name: "Move reference 2 earlier", exact: true }).click()
	await videos.getByRole("combobox").selectOption("video")
	await audios.getByRole("combobox").selectOption("audio")
	await creator.getByText(/Adjust your selection to fit this model/).waitFor()
	assert.equal(await creator.getByRole("button", { name: "Create video", exact: true }).isDisabled(), true)
	await audios.getByRole("button", { name: "Clear references", exact: true }).click()
	failList = true
	await images.getByRole("searchbox").fill("missing")
	await images.getByText("Library unavailable", { exact: true }).waitFor()
	assert.equal(await images.getByText("1. second.png", { exact: true }).isVisible(), true)
	assert.equal(await images.getByText("2. changed.png", { exact: true }).isVisible(), true)
	failList = false
	await images.getByRole("button", { name: "Retry reference files", exact: true }).click()
	await images.getByText("Library unavailable", { exact: true }).waitFor({ state: "hidden" })
	await images.getByRole("button", { name: "Remove reference 2 from reference images", exact: true }).click()
	loseUpload = true
	await images.locator('input[type="file"]').setInputFiles(upload("reference.png"))
	await images.getByText("2. reference.png", { exact: true }).waitFor()
	loseUpload = false
	assert.equal(assets.filter((item) => item.filename === "reference.png").length, 1)
	await creator.getByRole("textbox", { name: "Prompt", exact: true }).fill("General video")
	await expand("Generation options")
	await creator.getByRole("button", { name: "Create video", exact: true }).click()
	await creator.waitFor({ state: "hidden" })
	assert.deepEqual(generated.at(-1).references, {
		images: ["second-image", assets.find((item) => item.filename === "reference.png").id],
		videos: ["video"],
		audios: [],
	})
	assert.equal("identities" in generated.at(-1), false)

	// Catalog failure is independent and retry preserves the draft.
	failCatalog = true
	await options("Create media")
	await creatorReady()
	await creator.getByText("Catalog unavailable", { exact: true }).waitFor()
	await creator.getByRole("textbox", { name: "Prompt", exact: true }).fill("Kept through catalog recovery")
	failCatalog = false
	await creator.getByRole("button", { name: "Retry generation models", exact: true }).click()
	await creator.getByText("Fixture catalog warning", { exact: true }).waitFor()
	assert.equal(
		await creator.getByRole("textbox", { name: "Prompt", exact: true }).inputValue(),
		"Kept through catalog recovery",
	)
	await creator.getByRole("button", { name: "Close create media", exact: true }).click()

	// A poll started before a creation cannot hide its accepted job.
	holdJobs = true
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await heldJobs.promise
	await options("Create media")
	await creatorReady()
	await creator.getByRole("button", { name: "Image", exact: true }).click()
	await creator.getByRole("textbox", { name: "Prompt", exact: true }).fill("Created during held read")
	await creator.getByRole("button", { name: "Create image", exact: true }).click()
	await creator.waitFor({ state: "hidden" })
	await root.getByText("Created during held read", { exact: true }).waitFor()
	releaseJobs.resolve()
	await root.getByText("Created during held read", { exact: true }).waitFor()

	// Job polling, partial errors, cancel failure/retry, live output and library polling.
	for (let i = 0; i < 14; i++)
		jobs.push({ ...jobs[0], id: "extra-job-" + i, prompt: "Extra job " + i, status: "running" })
	await page.clock.runFor(1600)
	await root.getByRole("button", { name: /Show more creations/ }).waitFor()
	assert.equal(await root.locator(".job").count(), 5)
	await root.getByRole("button", { name: /Show more creations/ }).click()
	assert.equal(await root.locator(".job").count(), 15)
	const beforeJobs = jobReads
	failJobs = true
	await page.clock.runFor(1600)
	await root.getByText("Could not load creations. Jobs unavailable", { exact: true }).waitFor()
	assert.ok(jobReads > beforeJobs)
	assert.equal(await root.getByRole("button", { name: "Preview changed.png", exact: true }).isVisible(), true)
	failJobs = false
	await root.getByRole("button", { name: "Retry creations", exact: true }).click()
	await root.getByText("Could not load creations. Jobs unavailable", { exact: true }).waitFor({ state: "hidden" })
	failCancel = true
	await root.getByRole("button", { name: "Cancel video creation", exact: true }).first().click()
	await root.getByText("Could not cancel creation. Cancel unavailable", { exact: true }).waitFor()
	failCancel = false
	await root.getByRole("button", { name: "Cancel video creation", exact: true }).first().click()
	await root.getByText("Cancelled", { exact: true }).first().waitFor()
	socket.send(
		JSON.stringify({
			type: "activity",
			id: "activity",
			seq: ++sequence,
			event: {
				seq: sequence,
				type: "media.creation.completed",
				event: { status: "succeeded", message: "Fixture creation ready", assetIds: ["image"] },
			},
		}),
	)
	await root.getByText("Fixture creation ready", { exact: true }).waitFor()
	await root.getByRole("button", { name: "View output", exact: true }).click()
	await viewer.getByRole("img", { name: "changed.png", exact: true }).waitFor()
	await closeViewer()
	await root.getByRole("button", { name: "Dismiss creation notice", exact: true }).click()
	const beforePoll = lists.length
	const polled = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/media")
	for (let tick = 0; tick < 3; tick++) {
		socket.send(JSON.stringify({ type: "heartbeat" }))
		await page.clock.runFor(10000)
	}
	await polled
	await page.waitForFunction(() => !document.querySelector(".media-library")._x_dataStack[0].loading)
	assert.ok(lists.length > beforePoll)

	failList = true
	await options("Refresh library")
	await root.getByText("Library unavailable", { exact: true }).waitFor()
	assert.equal(await root.getByRole("button", { name: "Preview changed.png", exact: true }).isVisible(), true)
	failList = false
	await root.getByRole("button", { name: "Retry library", exact: true }).click()
	await root.getByText("Library unavailable", { exact: true }).waitFor({ state: "hidden" })
	await root.locator(".creation-jobs summary").click()
	await page.evaluate(() => window.scrollTo(0, 0))
	let narrowColumns = 0,
		wideColumns = 0
	for (const width of [320, 417, 731, 1033, 1549, 2301]) {
		await page.setViewportSize({ width, height: 844 })
		const optionsBox = await root.getByRole("button", { name: "Library options", exact: true }).boundingBox()
		assert.ok(
			optionsBox.x >= 0 &&
				optionsBox.x + optionsBox.width <= width &&
				optionsBox.width >= 44 &&
				optionsBox.height >= 44,
		)
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
		const layout = await root.evaluate((library) => {
			const bounds = library.getBoundingClientRect(),
				grid = library.querySelector(".library-grid"),
				columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length
			return { width: bounds.width, left: bounds.left, columns }
		})
		assert.equal(layout.width, width, "the media library fills the page instead of stopping at a fixed maximum")
		assert.equal(layout.left, 0)
		if (width === 320) narrowColumns = layout.columns
		wideColumns = layout.columns
	}
	assert.ok(wideColumns > narrowColumns, "available space determines how many readable cards fit")
	const grid = root.locator(".library-grid")
	await grid.evaluate((node) => {
		node.style.width = "min(100%, 20rem)"
	})
	assert.equal(
		await grid.evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length),
		1,
		"cards reflow inside a narrow container even when the viewport is wide",
	)
	await grid.evaluate((node) => node.style.removeProperty("width"))
	await page.screenshot({ path: "/tmp/clara-native-media-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-media-phone.png" })
	await options("Create media")
	await creatorReady()
	await expand("Generation options")
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		const geometry = await creator.evaluate((dialog) => {
			const bounds = dialog.getBoundingClientRect(),
				footer = dialog.querySelector("footer").getBoundingClientRect(),
				scroll = dialog.querySelector(".creation-scroll")
			return {
				left: bounds.left,
				right: bounds.right,
				bottom: bounds.bottom,
				footer: footer.bottom,
				width: dialog.clientWidth,
				scrollWidth: dialog.scrollWidth,
				scrollable: scroll.scrollHeight > scroll.clientHeight,
			}
		})
		assert.ok(geometry.left >= 0 && geometry.right <= width + 1 && geometry.bottom <= 844 && geometry.footer <= 844)
		assert.ok(geometry.scrollWidth <= geometry.width + 1)
	}
	await page.screenshot({ path: "/tmp/clara-native-media-create-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-media-create-phone.png" })
	await creator.getByRole("button", { name: "Close create media", exact: true }).click()

	// A late details read cannot replace a newer selection.
	holdDetails = "image"
	await page.getByRole("button", { name: "Preview changed.png", exact: true }).click()
	await held.promise
	await closeViewer()
	await page.getByRole("button", { name: "Preview second.png", exact: true }).click()
	release.resolve()
	await viewer.getByRole("heading", { name: "second.png", exact: true }).waitFor()
	await closeViewer()

	// Isolate damaged saved requests while retaining valid idempotent recovery.
	await page.evaluate(
		(receipt) => {
			const key = "clara-ui-media-creation:user-1:new",
				saved = JSON.parse(sessionStorage.getItem(key))
			saved.receipts = { healthy: receipt, broken: { requestId: "bad", payload: { prompt: "Broken" } } }
			sessionStorage.setItem(key, JSON.stringify(saved))
		},
		{
			requestId: first.requestId,
			payload: Object.fromEntries(Object.entries(first).filter(([key]) => key !== "requestId")),
		},
	)
	const beforeRestore = generated.length
	await options("Create media")
	await creatorReady()
	await creator.getByText(/Saved creation data could not be fully read/).waitFor()
	assert.equal(await creator.getByRole("button", { name: "Retry saved request", exact: true }).count(), 1)
	assert.equal(generated.length, beforeRestore)
	assert.ok(
		await page.evaluate(() =>
			Object.keys(sessionStorage).some((key) => key.startsWith("clara-ui-media-creation:user-1:new:recovery:")),
		),
	)
	await creator.getByRole("button", { name: "Retry saved request", exact: true }).click()
	await creator.waitFor({ state: "hidden" })
	assert.equal(generated.at(-1).requestId, first.requestId)

	// If quota prevents quarantining damaged data, explicit clearing must retain the original.
	await page.evaluate(() => {
		window.originalMediaStorageSet = Storage.prototype.setItem
		Storage.prototype.setItem = function (key, value) {
			if (key.includes(":recovery:")) throw Error("Quota")
			return window.originalMediaStorageSet.call(this, key, value)
		}
		sessionStorage.setItem("clara-ui-media-edit:user-1:image", "broken metadata")
	})
	await action("changed.png", "Edit details")
	await viewer.getByText(/Saved details could not be read/).waitFor()
	await viewer.getByRole("button", { name: "Cancel", exact: true }).click()
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-media-edit:user-1:image")), "broken metadata")
	await closeViewer()
	const damagedUploads = JSON.stringify([{ name: "damaged.png", size: "68", status: "unreadable" }, null])
	await page.evaluate((raw) => {
		sessionStorage.setItem("clara-ui-media-uploads:user-1", raw)
		document.querySelector(".media-library")._x_dataStack[0].restoreUploads()
	}, damagedUploads)
	await root.getByText(/Saved upload progress needs recovery/).waitFor()
	await root.getByRole("button", { name: "Clear upload list", exact: true }).click()
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-media-uploads:user-1")), damagedUploads)
	// A new upload uses the healthy in-memory list without overwriting damaged recovery data.
	await root.locator('input[type="file"]').setInputFiles(upload("quota.png"))
	await root.getByText("Uploaded 1 file.", { exact: true }).waitFor()
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-media-uploads:user-1")), damagedUploads)
	await page.evaluate(() => {
		Storage.prototype.setItem = window.originalMediaStorageSet
		sessionStorage.removeItem("clara-ui-media-uploads:user-1")
		sessionStorage.removeItem("clara-ui-media-edit:user-1:image")
	})

	// Profile changes between preflight and POST are rejected before any mutation.
	await action("changed.png", "Edit details")
	await viewer.getByRole("textbox", { name: "Filename", exact: true }).fill("must-not-save.png")
	const beforeSwitch = writes.length
	switchOnWrite = true
	await viewer.getByRole("button", { name: "Save details", exact: true }).click()
	await viewer.waitFor({ state: "hidden" })
	await page.waitForFunction(() => document.querySelector(".media-library")?._x_dataStack?.[0]?.profile === "user-2")
	assert.equal(writes.length, beforeSwitch)
	assert.equal(await root.locator(".asset-card").count(), 0)
	assert.equal(assets.find((item) => item.id === "image").filename, "changed.png")
	// The mandatory account reload must settle before the fixture changes accounts again.
	await page.waitForLoadState("networkidle")
	profile = "user-1"
	await page.reload()
	await action("changed.png", "Edit details")
	await viewer.getByRole("textbox", { name: "Filename", exact: true }).fill("accepted-before-switch.png")
	switchAfterWrite = true
	await viewer.getByRole("button", { name: "Save details", exact: true }).click()
	await viewer.waitFor({ state: "hidden" })
	await page.waitForFunction(() => document.querySelector(".media-library")?._x_dataStack?.[0]?.profile === "user-2")
	assert.equal(await root.locator(".asset-card").count(), 0)
	assert.equal(assets.find((item) => item.id === "image").filename, "accepted-before-switch.png")
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await root.getByText("Sign in to view the media library.", { exact: true }).waitFor()
	assert.equal(await root.locator(".asset-card").count(), 0)
	assert.deepEqual(errors, [])
	assert.ok(socket && sequence === 1)
	console.log(
		"PASS: native media filters/pagination, previews/speech, metadata drafts and lost writes, creation schema/receipts, WAN and general video references, partial/lost uploads, catalog/search/jobs recovery, polling/cancel/live outputs, and responsive layouts.",
	)
} finally {
	await fixture.close()
}
