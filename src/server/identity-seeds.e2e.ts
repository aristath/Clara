import type { ClaraServerHandle } from "./runtime"
import { startTestGoHost } from "./test-go-host"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { once } from "node:events"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import type OpenAI from "openai"
import type { ToolContext, ToolPublication, ToolResult } from "$lib/server/tools/types"

let application: ClaraServerHandle
let front: Awaited<ReturnType<typeof startTestGoHost>>
let root: string
let interpretationCall: typeof import("$lib/server/playbooks/interpretation-engine").interpretationCall
let holdImage = false
let releaseImage: (() => void) | undefined
let imageAccepted: (() => void) | undefined
let selection = "default"
const settingChoices = new Map<string, string>()
let reasoningLevels = ["low", "medium", "xhigh"]
let defaultReasoningEffort = "medium"
let controlledImageScript = ""

async function prepareNativeFixture() {
	const { settingsMutation } = await import("$lib/server/core/settings-engine")
	await settingsMutation("save-device", {
		value: await (await import("$lib/server/core/settings")).loadSettings(),
	})
	// The Go physical process must run an inert fixture, including after a test
	// deletes its copied recipe. No bundled Python can reach a real provider.
	const { ensureUserFolderCopy } = await import("$lib/server/playbooks/folder-files")
	const path = join(ensureUserFolderCopy("generate-clara-image"), "krea2.py")
	if (readFileSync(path, "utf8") !== controlledImageScript) writeFileSync(path, controlledImageScript)
}
type SelectionRequest = OpenAI.Chat.ChatCompletionCreateParamsNonStreaming & {
	chat_template_kwargs: { enable_thinking: boolean }
}
function selectionPrompt(request: SelectionRequest): string {
	const content = request.messages.find((message) => message.role === "user")!.content
	if (typeof content !== "string") throw new Error("Reference selector prompt must be text")
	return content
}
const requests: SelectionRequest[] = []
const publications: ToolPublication[] = []
async function invokeTool(name: string, args: Record<string, unknown>, context: ToolContext = {}) {
	await prepareNativeFixture()
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	const { currentUserId } = await import("$lib/server/core/users")
	return callBuiltinTool(name, args, {
		...context,
		invocation: {
			callId: randomUUID(),
			owner: { userId: currentUserId(), runId: randomUUID(), workspace: root, parentJobId: context.parentJobId },
		},
		publications,
	})
}
// Pause the real transport after canonical completion, before its acknowledgement.
async function interruptibleRun(playbookId: string, runId: string, inputs: Record<string, unknown>) {
	const providers = await import("./native-playbook-test-support")
	const publish = providers.nativePlaybookTransport
	const completion = Promise.withResolvers<string>()
	const resumed = Promise.withResolvers<void>()
	let held = false
	const observer = vi.spyOn(providers, "nativePlaybookTransport").mockImplementation(async (args) => {
		observer.mockClear()
		const result = await publish(args)
		if (
			!held &&
			args.provider === "playbook-transport" &&
			args.id === runId &&
			typeof args.line === "string" &&
			args.line.startsWith("data: ")
		) {
			const event = JSON.parse(args.line.slice(6)) as { type: string; output?: string }
			if (event.type === "node:complete" && typeof event.output === "string") {
				held = true
				completion.resolve(event.output)
				await resumed.promise
			}
		}
		return result
	})
	const pending = invokeTool(
		"run_playbook",
		{ playbook_id: playbookId, inputs },
		{ parentJobId: runId },
	) as Promise<ToolResult>
	return {
		pending,
		output: Promise.race([
			completion.promise,
			pending.then((result) => {
				throw new Error(`Playbook returned before completion: ${result.text}`)
			}),
		]),
		release: () => resumed.resolve(),
		restore: () => observer.mockRestore(),
	}
}

const workspaces: string[] = []
const catalogues: { id: string; description: string }[][] = []
const ids: Record<string, string> = {}
const entityIds: Record<string, string[]> = {}
const entitySelections = new Map<string, string[]>()
const assetPaths: Record<string, string> = {}
const directTools: { runId: string; name: string; args: Record<string, unknown> }[] = []
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
const generations: Record<string, unknown>[] = []
const mp4 = Buffer.from(
	"AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAM6bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAPoAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAmR0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAPoAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAD6AAAAAAABAAAAAAHcbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAwAAAADABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABh21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUdzdGJsAAAAt3N0c2QAAAAAAAAAAQAAAKdhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDMgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALWF2Y0MBQsAK/+EAFmdCwAraJbARAAADAAEAAAMAMA8SJqABAARozg/IAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAUqAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAYAAAIAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAYAAAABAAAALHN0c3oAAAAAAAAAAAAAAAYAAAJoAAAACQAAAAkAAAAJAAAACQAAAAkAAAAUc3RjbwAAAAAAAAABAAADagAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAzAAAACGZyZWUAAAKdbWRhdAAAAlQGBf//UNxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0xIGRlYmxvY2s9MDowOjAgYW5hbHlzZT0wOjAgbWU9ZGlhIHN1Ym1lPTAgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MCBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTAgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9MCB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49MjQgc2NlbmVjdXQ9MCBpbnRyYV9yZWZyZXNoPTAgcmM9Y3JmIG1idHJlZT0wIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTAAgAAAAAxliIQ6JigACQLJ114AAAAFQZogJosAAAAFQZpAKosAAAAFQZpgKosAAAAFQZqAKosAAAAFQZqgKos=",
	"base64",
)
type CapturedVideoRequest = Record<string, unknown> & {
	id: string
	prompt: string
	width: number
	height: number
	duration_seconds: number
	include_audio: boolean
}
interface VideoReceipt {
	id: string
	status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown"
	error?: string
	result?: Record<string, unknown>
}
const videoGenerations: CapturedVideoRequest[] = []
let imageBackend: ReturnType<typeof createServer>
let videoBackend: ReturnType<typeof createServer>
const backendErrors: unknown[] = []
const videoInvocations: { args: Record<string, unknown>; resources: string[] }[] = []
const videoReceipts = new Map<string, VideoReceipt>()
const videoCancellations: string[] = []
let holdVideo = false
let unknownVideo = false
let videoPollFailures = 0
let denyVideo = false
let denyGeneration = false
let unknownGeneration = false

beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-identity-seeds-")), ".clara")
	mkdirSync(root, { recursive: true })
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/core/settings", async () => ({
		...(await vi.importActual<typeof import("$lib/server/core/settings")>("$lib/server/core/settings")),
		loadSettings: () =>
			Promise.resolve({
				llmBaseUrl: nativeFixture.baseURL,
				llmApiKey: nativeFixture.apiKey,
				defaultModel: "fixture",
				songyaBaseUrl: "http://127.0.0.1:1",
				reasoningLevels,
				defaultReasoningEffort,
				contextSize: 250_000,
				workspace: root,
				mcpServers: [],
				toolPermissions: {
					profiles: {
						playbooks: {
							default: "allow",
							tools: {
								...(denyGeneration ? { generate_image: "deny" } : {}),
								...(denyVideo ? { generate_video: "deny" } : {}),
							},
						},
					},
				},
			}),
	}))
	const nativeFixture = await modelTestClient((input) => {
		const request = input as unknown as SelectionRequest
		if (request.model !== "subconcious" || request.stream !== false)
			throw new Error("Reference selectors must not call the main LLM")
		requests.push(structuredClone(request))
		const content = selectionPrompt(request)
		const artifacts = join(root, "playbooks/artifacts/identity-seeds")
		const workspace = readdirSync(artifacts)
			.map((dir) => join(artifacts, dir))
			.filter((dir) => existsSync(join(dir, "available-images.json")))
			.sort(
				(a, b) =>
					statSync(join(a, "available-images.json")).mtimeMs -
					statSync(join(b, "available-images.json")).mtimeMs,
			)
			.at(-1)!
		const catalogue = JSON.parse(readFileSync(join(workspace, "available-images.json"), "utf8")) as {
			id: string
			description: string
		}[]
		const sceneMatch = /Scene prompt, as a JSON string:\n("[^\n]+")/.exec(content)
		if (!sceneMatch) throw new Error("Scene prompt missing")
		const scene = JSON.parse(sceneMatch[1]) as string
		const isSetting = content.startsWith("Decide whether")
		const words = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
		const count = words.indexOf(/Select exactly (\w+)/.exec(content)?.[1] ?? "two") + 1
		const isClara = catalogue.some((image) => image.id === ids.best)
		const pool = Object.entries(entityIds).find(([, ids]) =>
			ids.some((id) => catalogue.some((image) => image.id === id)),
		)
		const label = (id: string) => `REF${catalogue.findIndex((image) => image.id === id) + 1}`
		const output = isSetting
			? settingChoices.has(scene)
				? label(settingChoices.get(scene)!)
				: "NONE"
			: !isClara
				? (entitySelections.get(pool![0]) ?? [...pool![1]].reverse()).slice(0, count).map(label).join(", ")
				: selection === "default"
					? [ids.third, ids.zero, ids.best].slice(0, count).map(label).join(", ")
					: selection
		workspaces.push(workspace)
		catalogues.push(catalogue.map(({ id, description }) => ({ id, description })))
		return {
			model: "subconcious-fixture",
			choices: [{ message: { role: "assistant", content: output }, finish_reason: "stop" }],
		}
	}, "file")

	imageBackend = createServer((request, response) => {
		void (async () => {
			if (request.method !== "POST" || request.url !== "/render") throw new Error("Uncontrolled image request")
			const chunks: Buffer[] = []
			for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
			const { directory, input } = JSON.parse(Buffer.concat(chunks).toString()) as {
				directory: string
				input: string
			}
			if (
				!directory.startsWith(root + "/users/") ||
				!directory.includes("/image-renders/") ||
				input !== join(directory, "request.json")
			)
				throw new Error("Uncontrolled image process request")
			generations.push(JSON.parse(readFileSync(input, "utf8")) as Record<string, unknown>)
			let result: Record<string, unknown>
			if (unknownGeneration)
				result = { error: "Image backend result is uncertain; do not resubmit", outcomeUnknown: true }
			else {
				const path = join(directory, "fixture.png")
				writeFileSync(path, png)
				result = { path, mimeType: "image/png", job_id: `fixture-image-${generations.length}` }
				if (holdImage)
					await new Promise<void>((resolve) => {
						releaseImage = resolve
						imageAccepted?.()
					})
			}
			response.writeHead(200, { "Content-Type": "application/json" })
			response.end(JSON.stringify(result))
		})().catch((error: unknown) => {
			backendErrors.push(error)
			response.writeHead(500)
			response.end(String(error))
		})
	})
	imageBackend.listen(0, "127.0.0.1")
	await once(imageBackend, "listening")
	const imageAddress = imageBackend.address()
	if (!imageAddress || typeof imageAddress === "string") throw new Error("Image fixture did not listen")
	controlledImageScript = `# Inert native integration fixture; never imports provider code.
import json, os, sys, urllib.request
if os.environ.get("OPERATION") == "describe":
    print(json.dumps({key: True for key in json.loads(os.environ["IMAGE_MODELS"])}))
else:
    data = json.dumps({"directory": os.getcwd(), "input": os.environ["IMAGE_REQUEST_FILE"]}).encode()
    request = urllib.request.Request("http://127.0.0.1:${imageAddress.port}/render", data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request) as response:
        result = json.load(response)
    print(json.dumps(result))
    sys.exit(3 if result.get("outcomeUnknown") else 0)
`
	videoBackend = createServer((request, response) => {
		void (async () => {
			const reply = (status: number, value: unknown) => {
				response.writeHead(status, { "Content-Type": "application/json" })
				response.end(JSON.stringify(value))
			}
			if (request.method === "GET" && request.url === "/health")
				return reply(200, {
					backend: "CUDA ComfyUI",
					capabilities: { api_version: 3 },
					models: {
						"wan-remix": {
							model: "wan-remix",
							encoder: "wan_remix_umt5_bf16_comfy.safetensors",
							ready: true,
						},
						"minimax-h3": {
							model: "minimax_h3_ref2va_pruned-Q4_K_M.gguf",
							encoder: "qwen3vl_32b_minimax_h3-Q4_K_M.gguf",
							ready: true,
						},
					},
				})
			if (request.method === "POST" && request.url === "/jobs") {
				const chunks: Buffer[] = []
				for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
				const input = JSON.parse(Buffer.concat(chunks).toString()) as CapturedVideoRequest
				if (videoReceipts.has(input.id)) throw new Error("An accepted video was submitted twice")
				const { getToolJobStore } = await import("$lib/server/tools/jobs/runtime-store")
				const accepted = readdirSync(join(root, "users"))
					.map((user) => getToolJobStore(user).get(input.id))
					.find(Boolean)
				if (!accepted) throw new Error("Video POST has no original canonical tool job")
				videoInvocations.push({ args: accepted.args, resources: accepted.resources })
				videoGenerations.push(structuredClone(input))
				const directory = join(root, "video-backend", input.id)
				mkdirSync(directory, { recursive: true })
				writeFileSync(join(directory, "video.mp4"), mp4)
				writeFileSync(join(directory, "frame.png"), png)
				writeFileSync(join(directory, "prompt.txt"), input.prompt + "\n")
				writeFileSync(join(directory, "settings.json"), JSON.stringify(input))
				const job: VideoReceipt = {
					id: input.id,
					status: "queued",
					result: {
						video_path: join(directory, "video.mp4"),
						thumbnail_path: join(directory, "frame.png"),
						report_path: join(directory, "report.json"),
						width: input.width,
						height: input.height,
						duration_seconds: input.duration_seconds,
						include_audio: input.include_audio,
					},
				}
				videoReceipts.set(input.id, job)
				return reply(202, job)
			}
			const match = /^\/jobs\/([a-zA-Z0-9_-]+)(\/cancel)?$/.exec(request.url ?? "")
			const id = match?.[1]
			const job = id ? videoReceipts.get(id) : undefined
			if (!job) return reply(404, {})
			if (request.method === "GET" && !match![2]) {
				if (videoPollFailures > 0) {
					videoPollFailures--
					return reply(503, { error: "Temporary video observation failure" })
				}
				if (job.status === "queued" && !holdVideo) {
					job.status = unknownVideo ? "unknown" : "succeeded"
					if (unknownVideo) job.error = "Video result is uncertain"
				}
				return reply(200, job)
			}
			if (request.method === "POST" && match![2]) {
				videoCancellations.push(id!)
				job.status = "cancelled"
				return reply(200, { ok: true })
			}
			throw new Error(`Uncontrolled video request ${request.method} ${request.url}`)
		})().catch((error: unknown) => {
			backendErrors.push(error)
			response.writeHead(500)
			response.end(String(error))
		})
	})
	videoBackend.listen(0, "127.0.0.1")
	await once(videoBackend, "listening")
	const videoAddress = videoBackend.address()
	if (!videoAddress || typeof videoAddress === "string") throw new Error("Video fixture did not listen")
	const { startClaraServer } = await import("./runtime")
	front = await startTestGoHost(root, {
		services: { videoBaseUrl: `http://127.0.0.1:${videoAddress.port}`, inferenceGpuReleaseUrl: "" },
	})
	application = await startClaraServer({ backgroundServices: false, log: false })
	;({ interpretationCall } = await import("$lib/server/playbooks/interpretation-engine"))
	const { settingsMutation } = await import("$lib/server/core/settings-engine")
	await settingsMutation("save-device", {
		value: await (await import("$lib/server/core/settings")).loadSettings(),
	})
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer, getAssetPath } = await import("$lib/server/chat/assets")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	const { mediaCatalog } = await import("$lib/server/chat/media-catalog")
	await runWithUserContext("user-1", async () => {
		const fixtures = [
			["best", ["identity-seed", "writing", "seated", "side-braid"], "image/png", 1],
			["second", ["identity-seed", "writing", "seated"], "image/png", 2],
			["third", ["identity-seed", "seated"], "image/png", 3],
			["fourth", ["identity-seed", "writing"], "image/png", 2],
			["zero", ["identity-seed", "unrelated"], "image/png", 5],
			["unscoped", ["writing", "seated", "side-braid", "unscoped-only"], "image/png", 6],
			["audio", ["identity-seed", "writing", "seated", "side-braid", "audio-only"], "audio/wav", 7],
		] as const
		for (const [name, tags, mimeType, createdAt] of fixtures) {
			const asset = await saveAssetBuffer(
				mimeType === "image/png" ? Buffer.concat([png, Buffer.from(name)]) : Buffer.from(name),
				{
					filename: `${name}.${mimeType === "image/png" ? "png" : "wav"}`,
					mimeType,
					source: "upload",
				},
			)
			ids[name] = asset.id
			assetPaths[name] = getAssetPath(asset.id)!
			await updateMedia(asset.id, {
				tags: [...tags],
				people: ["Clara"],
				description:
					(
						{
							best: "Clara seated at a desk, writing in a notebook, viewed from the side.",
							second: "Clara wearing a cream blouse, writing with both hands visible.",
							third: "Clara smiling softly in a three-quarter view, with a clear face and a side braid.",
							fourth: "Clara bending over her notebook, face partly hidden.",
							zero: "Clear close-up portrait of Clara, looking toward the camera, auburn hair framing her face.",
						} as Record<string, string>
					)[name] ?? `${name} reference`,
			})
			mediaCatalog().update(asset.id, { createdAt })
		}
		for (const [name, description, people, tags] of [
			[
				"house-table",
				"Wooden dining table with woven chairs, a mug and bread box. Fridge and coffee machines behind.",
				["house"],
				["identity-seed", "table", "coffee-machine"],
			],
			[
				"house-sink",
				"Kitchen with a sink, countertop oven, red kettle, gray cabinets and teal tiles.",
				["house"],
				["identity-seed", "sink", "kitchen"],
			],
			[
				"house-garden",
				"Garden patio with a hanging wicker chair beneath leafy trees beside a stone path.",
				["house"],
				["identity-seed", "garden", "hanging-chair"],
			],
			["house-untagged", "Kitchen sink reference without the seed tag.", ["house"], ["sink"]],
			[
				"other-character",
				"Someone else with a clear face, seated at a desk.",
				["other"],
				["identity-seed", "writing", "seated"],
			],
			["unassigned", "Clara portrait without a person label.", [], ["identity-seed"]],
		] as const) {
			const asset = await saveAssetBuffer(Buffer.concat([png, Buffer.from(name)]), {
				filename: `${name}.png`,
				mimeType: "image/png",
				source: "upload",
			})
			ids[name] = asset.id
			assetPaths[name] = getAssetPath(asset.id)!
			await updateMedia(asset.id, { description, people: [...people], tags: [...tags] })
		}
	})
	const localRegistry = join(root, "users/user-1/reference-entities.json")
	writeFileSync(
		localRegistry,
		JSON.stringify({
			version: 1,
			entities: Array.from({ length: 10 }, (_, index) => ({
				id: `dog-${index + 1}`,
				name: `Dog ${index + 1}`,
				person: `Dog ${index + 1}`,
				aliases: index === 0 ? ["Pup"] : [],
				kind: "dog",
			})),
		}),
	)
	await runWithUserContext("user-1", async () => {
		for (const person of ["John", "Mary", ...Array.from({ length: 9 }, (_, i) => `Dog ${i + 1}`)]) {
			entityIds[person] = []
			const count = person === "Dog 1" || person === "Dog 2" ? 3 : 2
			for (let index = 0; index < count; index++) {
				const asset = await saveAssetBuffer(Buffer.concat([png, Buffer.from(`${person}-${index}`)]), {
					filename: `${person}-${index}.png`,
					mimeType: "image/png",
					source: "upload",
				})
				entityIds[person].push(asset.id)
				assetPaths[asset.id] = getAssetPath(asset.id)!
				await updateMedia(asset.id, {
					people: [person],
					tags: ["identity-seed"],
					description: person.startsWith("Dog")
						? `${person} with distinctive coat markings, muzzle and ears, viewpoint ${index}.`
						: `${person} portrait, visible face and hair.`,
				})
			}
		}
	})
	await runWithUserContext("user-2", async () => {
		const asset = await saveAssetBuffer(Buffer.from("private"), {
			filename: "private.png",
			mimeType: "image/png",
			source: "upload",
		})
		ids.private = asset.id
		await updateMedia(asset.id, {
			people: ["Clara"],
			tags: ["identity-seed", "writing", "seated", "side-braid", "private-only"],
		})
		const house = await saveAssetBuffer(Buffer.concat([png, Buffer.from("private-house")]), {
			filename: "house-private.png",
			mimeType: "image/png",
			source: "upload",
		})
		ids.privateHouse = house.id
		await updateMedia(house.id, {
			description: "Private dining room with a coffee machine.",
			people: ["house"],
			tags: ["identity-seed"],
		})
	})
	const registered = new Set<string>()
	const native = await import("./native-observation-test-support")
	const observe = native.nativeObservation
	const observation = vi.spyOn(native, "nativeObservation").mockImplementation(async (state) => {
		// Keep the trace we explicitly collect below, rather than retaining every
		// growing application snapshot in Vitest's spy argument history.
		observation.mockClear()
		const result = await observe(state)
		const pending = (state as { pending?: Record<string, unknown> } | undefined)?.pending
		const context = pending?.context as { playbookId?: string } | undefined
		if (pending?.stage !== "registered" || context?.playbookId !== "identity-seeds") return result
		const id = String(pending.callId)
		if (registered.has(id)) return result
		registered.add(id)
		const origin = pending.toolInvocation as { name: string }
		directTools.push({
			runId: "",
			name: origin.name,
			args: structuredClone(pending.args as Record<string, unknown>),
		})
		return result
	})
})

afterEach(async () => {
	// A terminal record can precede the queue's final guard release.
	// Settle this fixture's physical runner before the next test admits work.
	const { executionEffect } = await import("$lib/server/core/execution-client")
	await expect.poll(() => executionEffect<{ runs: unknown[] }>("playbookGuard", { op: "list" }).runs).toEqual([])
	const { acknowledgeTool } = await import("$lib/server/tools/registry")
	const { runWithUserContext } = await import("$lib/server/core/users")
	// Each test has consumed its results, just as an application caller does.
	while (publications.length) {
		const publication = publications[0]
		await runWithUserContext(publication.owner.userId, () => acknowledgeTool(publication))
		publications.shift()
	}
})

afterAll(async () => {
	const { acknowledgeTool } = await import("$lib/server/tools/registry")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const acknowledgements = await Promise.allSettled(
		publications.map((publication) =>
			runWithUserContext(publication.owner.userId, () => acknowledgeTool(publication)),
		),
	)
	await (await import("$lib/server/playbooks/queue-worker")).stopPlaybookQueue()
	await (await import("$lib/server/tools/jobs/service")).stopToolJobs()
	await (await import("$lib/server/integrations/mcp-pool")).shutdownPool()
	for (const name of ["paths", "settings"]) vi.doUnmock(`$lib/server/core/${name}`)
	vi.doUnmock("$lib/server/integrations/process-runtime")
	vi.restoreAllMocks()
	await front?.close()
	await application?.close()
	if (imageBackend)
		await new Promise<void>((resolve, reject) => imageBackend.close((error) => (error ? reject(error) : resolve())))
	if (videoBackend)
		await new Promise<void>((resolve, reject) => videoBackend.close((error) => (error ? reject(error) : resolve())))
	expect(backendErrors).toEqual([])
	if (root) rmSync(join(root, ".."), { recursive: true, force: true })
	for (const result of acknowledgements) if (result.status === "rejected") throw result.reason
})

async function invoke(
	prompt = "Clara writing in a notebook, seated, with a side braid",
	userId = "user-1",
	reasoningEffort?: string,
	inputs: Record<string, string | number> = {},
) {
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext(userId, () => invokeAsCurrentUser(prompt, reasoningEffort, inputs))
}

async function invokeAsCurrentUser(
	prompt: string,
	reasoningEffort?: string,
	inputs: Record<string, string | number> = {},
) {
	const callBuiltinTool = invokeTool
	const { nativeRuntime } = await import("./native-playbook-test-support")
	const firstDirectTool = directTools.length
	const result = (await callBuiltinTool("run_playbook", {
		reasoning_effort: reasoningEffort,
		playbook_id: "identity-seeds",
		inputs: { ...inputs, prompt },
	})) as ToolResult
	const runId = String(result.data?.runId)
	for (const call of directTools.slice(firstDirectTool)) call.runId = runId
	const output = nativeRuntime.listPlaybookRunEvents(runId).find((event) => event.eventType === "node:complete")
		?.payload as { output?: string } | undefined
	return { runId, result, output: output?.output, run: nativeRuntime.getPlaybookRun(runId) }
}

it("selects described images by ID and preserves the model order instead of tag-match ranking", async () => {
	const callBuiltinTool = invokeTool
	expect(await callBuiltinTool("list_playbooks", {})).toMatchObject({
		data: { playbooks: expect.arrayContaining([expect.objectContaining({ id: "identity-seeds" })]) as unknown[] },
	})
	const before = requests.length
	const completed = await invoke()
	expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	const images = JSON.parse(completed.output!) as { id: string; description: string; tags: string[] }[]
	expect(images.map((image) => image.id)).toEqual([ids.third, ids.zero])
	expect(Object.keys(images[0]).sort()).toEqual(["description", "filename", "id", "tags", "url"])
	expect(completed.result.text).toContain(completed.output!.trim())
	expect(completed.run).toMatchObject({ triggeringUserId: "user-1", runAsUserId: "user-1" })
	expect(requests[before]).toMatchObject({ chat_template_kwargs: { enable_thinking: false }, temperature: 0 })
	expect(requests.length - before).toBe(1) // One subconscious model call; code writes the selection file.
	const promptInput = selectionPrompt(requests[before])
	expect(promptInput).toContain(JSON.stringify("Clara writing in a notebook, seated, with a side braid"))
	expect(promptInput).toContain(
		JSON.stringify(
			catalogues.at(-1)!.map(({ description }, index) => ({ reference: `REF${index + 1}`, description })),
		),
	)
	expect(promptInput).not.toContain("write_file")
	expect(
		catalogues
			.at(-1)!
			.map((image) => image.id)
			.sort(),
	).toEqual([ids.best, ids.second, ids.third, ids.fourth, ids.zero].sort())
	expect(catalogues.at(-1)!.every((image) => Object.keys(image).sort().join(",") === "description,id")).toBe(true)
	expect(catalogues.at(-1)!.find((image) => image.id === ids.zero)?.description).toContain("Clear close-up portrait")
	expect(directTools.filter((call) => call.runId === completed.runId).map((call) => call.name)).toEqual([
		"media_list",
		"select_identity_references",
		"media_get",
		"media_get",
	])
	expect(
		directTools.find((call) => call.runId === completed.runId && call.name === "media_list")!.args,
	).not.toHaveProperty("keywords")
	expect(
		directTools.find((call) => call.runId === completed.runId && call.name === "media_list")!.args,
	).toMatchObject({
		tags: ["identity-seed"],
		people: ["Clara"],
		kind: "image",
		fields: ["id", "description"],
	})
	expect(workspaces.at(-1)).toBe(join(root, "playbooks/artifacts/identity-seeds", completed.runId))
	expect(existsSync(workspaces.at(-1)!)).toBe(false)
	expect(existsSync(assetPaths.best)).toBe(true)
	expect(
		existsSync(
			join(
				root,
				"playbooks/artifacts/identity-seeds/.work",
				interpretationCall<string>("checkpoint-name", [completed.runId, "orchestrator", ""]),
			),
		),
	).toBe(false)
	const next = await invoke()
	expect(next.runId).not.toBe(completed.runId)
	expect(next.output).toBe(completed.output)
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", next.runId))).toBe(false)
})

it.each([1, 3, 4])("selects an explicit count of %s identity images", async (count) => {
	const selected = [ids.best, ids.second, ids.third, ids.fourth].slice(0, count)
	selection = JSON.stringify(selected)
	const completed = await invoke("Clara reading", "user-1", "low", { count })
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect((JSON.parse(completed.output!) as { id: string }[]).map((image) => image.id)).toEqual(selected)
	selection = "default"
})

it.each(["low", "medium", "xhigh"])(
	"stores run reasoning level %s without applying main-model reasoning to the subconscious model",
	async (effort) => {
		selection = "default"
		const before = requests.length
		const completed = await invoke("Clara writing", "user-1", effort)
		expect(completed.result.ok).toBe(true)
		expect(completed.run).toMatchObject({ reasoningEffort: effort })
		const { nativeRuntime } = await import("./native-playbook-test-support")
		expect(nativeRuntime.listWorkItems().find((item) => item.id === completed.runId)?.reasoningEffort).toBe(effort)
		for (const request of requests.slice(before)) {
			expect(request).toMatchObject({ chat_template_kwargs: { enable_thinking: false }, temperature: 0 })
			expect(selectionPrompt(request)).not.toContain("Run mode:")
		}
	},
)

it("uses configurable reasoning labels and omits the completion parameter when reasoning is disabled", async () => {
	try {
		reasoningLevels = ["quick", "thorough"]
		defaultReasoningEffort = "thorough"
		const before = requests.length
		const completed = await invoke()
		expect(completed.result.ok).toBe(true)
		for (const request of requests.slice(before)) expect(request.chat_template_kwargs.enable_thinking).toBe(false)
		reasoningLevels = []
		const disabledBefore = requests.length
		const disabled = await invoke("Clara writing", "user-1", "xhigh")
		expect(disabled.result.ok).toBe(true)
		expect(disabled.run?.reasoningEffort).toBeNull()
		for (const request of requests.slice(disabledBefore)) expect(request).not.toHaveProperty("reasoning_effort")
	} finally {
		reasoningLevels = ["low", "medium", "xhigh"]
		defaultReasoningEffort = "medium"
	}
})

it("does not fall back to another user's identity seeds when the caller's library is empty", async () => {
	const before = requests.length
	const failed = await invoke("Writing while seated with a side braid", "clara")
	expect(failed.run).toMatchObject({ triggeringUserId: "clara", runAsUserId: "clara", status: "failed" })
	expect(failed.result.text).toContain("No identity-seed images are available")
	expect(requests).toHaveLength(before)
})

it.each([
	{ name: "unknown ID", content: () => JSON.stringify(["invented", ids.best]) },
	{ name: "empty selection", content: () => "[]" },
	{ name: "one ID", content: () => JSON.stringify([ids.best]) },
	{ name: "three IDs", content: () => JSON.stringify([ids.best, ids.second, ids.third]) },
	{ name: "other user ID", content: () => JSON.stringify([ids.private, ids.best]) },
	{ name: "wrong shape", content: () => '{"ids":["invented"]}' },
	{ name: "broken JSON", content: () => "broken JSON" },
	{ name: "duplicate ID", content: () => JSON.stringify([ids.best, ids.best]) },
	{ name: "more than three IDs", content: () => JSON.stringify([ids.best, ids.second, ids.third, ids.fourth]) },
	{ name: "audio ID", content: () => JSON.stringify([ids.audio, ids.best]) },
	{ name: "unscoped ID", content: () => JSON.stringify([ids.unscoped, ids.best]) },
	{ name: "house ID", content: () => JSON.stringify([ids["house-table"], ids.best]) },
	{ name: "other character ID", content: () => JSON.stringify([ids["other-character"], ids.best]) },
	{ name: "unassigned person ID", content: () => JSON.stringify([ids.unassigned, ids.best]) },
])("rejects invalid selected image IDs: $name", async ({ content }) => {
	selection = content()
	const failed = await invoke()
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed", final: true } })
	expect(failed.output).toBeUndefined()
	expect(
		readFileSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "selection-response.txt"), "utf8"),
	).toBe(selection)
	expect(directTools.filter((call) => call.runId === failed.runId && call.name === "media_get")).toEqual([])
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "available-images.json"))).toBe(
		true,
	)
})

it("returns exactly two closest references even when the scene has no matching tags or activity", async () => {
	selection = JSON.stringify([ids.zero, ids.third])
	const completed = await invoke("Clara piloting a submarine through an underwater volcano")
	expect(completed.result.ok).toBe(true)
	expect(JSON.parse(completed.output!)).toMatchObject([{ id: ids.zero }, { id: ids.third }])
	const promptInput = selectionPrompt(requests.at(-1)!)
	expect(promptInput).toContain("Select exactly two images, ordered by strongest match to the prompt")
	expect(promptInput).toContain("best match first, then remaining matches in descending usefulness")
	expect(promptInput).toContain("Always choose the two")
	expect(promptInput).toContain("even when none closely matches")
	expect(promptInput).not.toContain("empty array")
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", completed.runId))).toBe(false)
})

it("includes every catalog page and allows selecting images from later pages", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer } = await import("$lib/server/chat/assets")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	const extra: string[] = []
	await runWithUserContext("user-1", async () => {
		for (let index = 0; index < 101; index++) {
			const asset = await saveAssetBuffer(Buffer.concat([png, Buffer.from(`page-${index}`)]), {
				filename: `page-${index}.png`,
				mimeType: "image/png",
				source: "upload",
			})
			extra.push(asset.id)
			await updateMedia(asset.id, {
				tags: ["identity-seed"],
				people: ["Clara"],
				description: `Clara portrait ${index}. Visible face and hairstyle.`,
			})
		}
	})
	try {
		selection = JSON.stringify([ids.zero, extra[100]])
		const completed = await invoke()
		expect(completed.result.ok).toBe(true)
		expect(JSON.parse(completed.output!)).toMatchObject([{ id: ids.zero }, { id: extra[100] }])
		const catalogue = catalogues.at(-1)!
		expect(catalogue).toHaveLength(106)
		expect(catalogue.map((image) => image.id)).toEqual(expect.arrayContaining(extra))
		expect(catalogue.slice(100).map((image) => image.id)).toContain(ids.zero)
		expect(
			directTools
				.filter((call) => call.runId === completed.runId && call.name === "media_list")
				.map((call) => call.args.offset),
		).toEqual([0, 100])
	} finally {
		await runWithUserContext("user-1", async () => {
			for (const id of extra) await updateMedia(id, { tags: [] })
		})
	}
})

it("recovers the actual bundled pipeline after cleanup without rereading deleted files or invoking the agent again", async () => {
	selection = JSON.stringify([ids.best, ids.second])
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { nativeRuntime } = await import("./native-playbook-test-support")
	await runWithUserContext("user-1", async () => {
		const runId = "recovery-probe"
		const running = await interruptibleRun("identity-seeds", runId, {
			prompt: "Writing in a notebook, seated, side braid",
		})
		try {
			const output = await running.output
			const checkpoint = join(
				root,
				"playbooks/artifacts/identity-seeds/.work",
				interpretationCall<string>("checkpoint-name", [runId, "orchestrator", ""]),
			)
			expect(JSON.parse(output)).toHaveLength(2)
			expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", runId))).toBe(false)
			expect(existsSync(checkpoint)).toBe(true)
			const before = requests.length
			const previousPid = front.pid
			await front.restart("SIGKILL")
			expect(front.pid).not.toBe(previousPid)
			running.release()
			const result = await running.pending
			expect(result).toMatchObject({ ok: true, data: { runId, status: "succeeded", final: true } })
			const completions = nativeRuntime
				.listPlaybookRunEvents(runId)
				.filter((event) => event.eventType === "node:complete")
			expect(completions).toHaveLength(1)
			expect((completions[0].payload as { output: string }).output).toBe(output)
			expect(requests).toHaveLength(before)
			expect(existsSync(checkpoint)).toBe(false)
			expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", runId))).toBe(false)
		} finally {
			running.release()
			running.restore()
			await running.pending
		}
	})
})

it("fails a missing scene prompt before invoking the agent or creating a run workspace", async () => {
	const before = requests.length
	const failed = await invoke("")
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed" } })
	expect(failed.result.text).toContain("nonempty inputs.prompt")
	expect(requests).toHaveLength(before)
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId))).toBe(false)
})

async function generateClara(
	inputs: Record<string, unknown>,
	userId = "user-1",
	reasoningEffort?: string,
	playbookId = "generate-clara-image",
) {
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext(userId, async () => {
		const callBuiltinTool = invokeTool
		const { nativeRuntime } = await import("./native-playbook-test-support")
		const result = (await callBuiltinTool("run_playbook", {
			playbook_id: playbookId,
			reasoning_effort: reasoningEffort,
			inputs,
		})) as ToolResult
		const runId = String(result.data?.runId)
		return {
			runId,
			result,
			run: nativeRuntime.getPlaybookRun(runId)!,
			child: nativeRuntime.listPlaybookRunEvents(runId).find((event) => event.eventType === "child_run")
				?.payload as { runId: string } | undefined,
		}
	})
}

it("preserves native arrays through public queue storage, nested calls and subprocess environments", async () => {
	const folder = join(root, "playbooks/array-probe")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "playbook.json"), JSON.stringify({ name: "Array probe", runAs: "caller" }))
	writeFileSync(join(folder, "playbook.js"), 'await run("echo.mjs")')
	writeFileSync(
		join(folder, "echo.mjs"),
		"process.stdout.write(JSON.stringify({entities:JSON.parse(process.env.entities), empty:JSON.parse(process.env.empty), flag:process.env.flag, value:process.env.value}))",
	)
	const parent = join(root, "playbooks/array-parent")
	mkdirSync(parent, { recursive: true })
	writeFileSync(join(parent, "playbook.json"), JSON.stringify({ name: "Array parent", runAs: "caller" }))
	writeFileSync(
		join(parent, "playbook.js"),
		'await runPlaybook("array-probe", {entities: JSON.parse(process.env.entities), empty: [], flag: false, value: 7})',
	)
	const entities = [" Μαίρη ", 'Name "quoted"\nsecond line']
	const completed = await generateClara({ entities }, "user-1", undefined, "array-parent")
	expect(completed.result.ok, completed.result.text).toBe(true)
	const { nativeRuntime } = await import("./native-playbook-test-support")
	const output = nativeRuntime
		.listPlaybookRunEvents(completed.runId)
		.find((event) => event.eventType === "node:complete")!.payload as { output: string }
	expect(JSON.parse(output.output)).toEqual({ entities, empty: [], flag: "false", value: "7" })
	expect(nativeRuntime.listWorkItems().find((item) => item.id === completed.runId)!.inputs.entities).toEqual(entities)
})

async function nativeImage(name: "generate_image" | "edit_image", args: Record<string, unknown>) {
	const callBuiltinTool = invokeTool
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext("user-1", () => callBuiltinTool(name, args)) as Promise<ToolResult>
}

it("runs native generation with the supplied prompt and editable recipe defaults", async () => {
	const result = await nativeImage("generate_image", { prompt: "Clara reading by a window" })
	expect(result.ok, result.text).toBe(true)
	expect(result.attachments).toHaveLength(1)
	expect(generations.at(-1)).toMatchObject({
		model: "krea2_moody_v3_fp8.safetensors",
		steps: 8,
	})
	expect(generations.at(-1)!.prompt).toBe("Clara reading by a window\n\nArt Deco watercolor style")
	const originalTurbo = await nativeImage("generate_image", {
		prompt: "A teapot",
		model: "krea-2-turbo-original-fp8",
		adapters: [],
		seed: 0,
	})
	expect(originalTurbo.ok, originalTurbo.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({
		model: "krea2_turbo_fp8_scaled.safetensors",
		prompt: "A teapot",
		steps: 8,
		seed: 0,
	})
})
it("runs native editing through one source, automatic ReID and optional styles", async () => {
	const result = await nativeImage("edit_image", {
		input_path: ids.best,
		adapters: [{ id: "retroanime", strength: 0.7 }],
		reid_strength: 0.8,
		seed: 0,
		instruction: "Change the blouse to blue.",
	})
	expect(result.ok, result.text).toBe(true)
	expect(result.attachments).toHaveLength(1)
	expect(generations.at(-1)).toMatchObject({
		model: "krea2_moody_v3_fp8.safetensors",
		prompt: "Change the blouse to blue.\n\nPurple retro anime style",
		seed: 0,
		adapters: [{ id: "retroanime", strength: 0.7 }],
		reid_strength: 0.8,
		input_path: expect.stringMatching(/source\.png$/) as unknown,
	})
	const before = generations.length
	const missing = await nativeImage("edit_image", { instruction: "Change the blouse to blue." })
	expect(missing.ok).toBe(false)
	expect(missing.text).toContain("input_path")
	expect(generations).toHaveLength(before)
})

it.each([true, false])(
	"runs the native image tool inside another playbook without queue deadlock (durable=%s)",
	async (durable) => {
		const parentId = `native-image-parent-${durable}`
		const parent = join(root, `playbooks/${parentId}`)
		mkdirSync(parent, { recursive: true })
		writeFileSync(join(parent, "playbook.json"), JSON.stringify({ name: "Native image parent", runAs: "caller" }))
		writeFileSync(
			join(parent, "playbook.js"),
			`await finish(await toolResult("generate_image", {prompt:"A nested teapot"}, {durable:${durable}}))`,
		)
		const completed = await generateClara({}, "user-1", undefined, parentId)
		expect(completed.result.ok, completed.result.text).toBe(true)
		expect(completed.result.attachments).toHaveLength(1)
		expect(generations.at(-1)!.prompt).toBe("A nested teapot\n\nArt Deco watercolor style")
		expect(completed.child).toMatchObject({ playbookId: "generate-clara-image" })
	},
)
it("runs the image tool through the plain JavaScript tool helper", async () => {
	const folder = join(root, "playbooks/native-image-text-parent")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "playbook.json"), JSON.stringify({ name: "Text image parent", runAs: "caller" }))
	writeFileSync(join(folder, "playbook.js"), 'await tool("generate_image", {prompt:"Plain helper teapot"})')
	const before = generations.length
	const completed = await generateClara({}, "user-1", undefined, "native-image-text-parent")
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(completed.result.text).toContain("api/assets/")
	expect(generations).toHaveLength(before + 1)
})

it("queues independent native image jobs and retains their own receipts", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { dispatchToolJob } = await import("$lib/server/tools/jobs/service")
		const { getAssetProvenance } = await import("$lib/server/chat/assets")
		const outputs = await Promise.all(
			["First teapot", "Second teapot"].map((prompt, index) =>
				dispatchToolJob({
					name: "generate_image",
					args: { prompt },
					callId: String(index),
					owner: { userId: "user-1", runId: "media-library:parallel", workspace: root },
					resources: [],
					dependencies: [],
				}),
			),
		)
		expect(outputs.every((output) => output.ok)).toBe(true)
		expect(new Set(outputs.map((output) => output.attachments![0].assetId)).size).toBe(2)
		for (let index = 0; index < outputs.length; index++)
			expect(getAssetProvenance(outputs[index].attachments![0].assetId)).toMatchObject({
				tool: "generate_image",
				invocation_id: `media-library:parallel:${index}`,
				parameters: { prompt: index === 0 ? "First teapot" : "Second teapot" },
			})
	})
})

it("cancels only the requested queued image while another image is running", async () => {
	holdImage = true
	const before = generations.length
	const accepted = Promise.withResolvers<void>()
	imageAccepted = () => accepted.resolve()
	const first = nativeImage("generate_image", { prompt: "Keep this image" })
	try {
		await Promise.race([
			accepted.promise,
			first.then((result) => {
				throw new Error(`Image returned before fixture acceptance: ${result.text}`)
			}),
		])
		expect(releaseImage).toBeTypeOf("function")
		const { startManualPlaybookRun, cancelManualPlaybookRun } = await import("./native-playbook-test-support")
		const { nativeRuntime } = await import("./native-playbook-test-support")
		const second = await startManualPlaybookRun({
			playbookId: "generate-clara-image",
			triggeringUserId: "user-1",
			queue: true,
			body: { inputs: { prompt: "Cancelled image" } },
		})
		expect(await cancelManualPlaybookRun("generate-clara-image", second.playbookRunId)).toBe(true)
		expect(nativeRuntime.getPlaybookRun(second.playbookRunId)?.status).toBe("cancelled")
		releaseImage!()
		expect((await first).ok).toBe(true)
		expect(generations).toHaveLength(before + 1)
	} finally {
		holdImage = false
		releaseImage?.()
		releaseImage = undefined
		imageAccepted = undefined
		await first
	}
})

it("uses the supplied image prompt without automatic appearance or seed lookups", async () => {
	const scene = "  Clara writes in a notebook.\nKeep this scene verbatim.  "
	const before = generations.length,
		agentBefore = requests.length
	const completed = await generateClara({ prompt: scene }, "user-1", "low")
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(completed.result.attachments).toEqual([
		{ assetId: expect.any(String) as unknown, alt: expect.any(String) as unknown },
	])
	expect(requests).toHaveLength(agentBefore)
	expect(generations[before]).toMatchObject({
		model: "krea2_moody_v3_fp8.safetensors",
		prompt: scene + "\n\nArt Deco watercolor style",
		steps: 8,
		guidance: 1,
	})
	expect(generations[before].adapters).toEqual(
		expect.arrayContaining([expect.objectContaining({ id: "softwatercolor", strength: 1 })]),
	)
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { getAsset, getAssetPath, getAssetProvenance } = await import("$lib/server/chat/assets")
	const assetId = completed.result.attachments![0].assetId
	runWithUserContext("user-1", () => {
		expect(readFileSync(getAssetPath(assetId)!)).toEqual(png)
		const parameters = getAssetProvenance(assetId)!.parameters!
		expect(parameters).toMatchObject({
			model_id: "krea",
			image_recipe_sha256: expect.any(String) as unknown,
			reid: null,
		})
	})
	runWithUserContext("user-2", () => expect(getAsset(assetId)).toBeNull())
})
it("forwards model and style overrides and sampling options", async () => {
	const scene = "Keep the person, change the blouse to blue"
	const completed = await generateClara({
		prompt: scene,
		adapters: [{ id: "retroanime", strength: 0.7 }],
		width: 768,
		height: 1024,
		steps: 9,
		seed: 123,
	})
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({
		model: "krea2_moody_v3_fp8.safetensors",
		width: 768,
		height: 1024,
		steps: 9,
		seed: 123,
		adapters: [{ id: "retroanime", filename: "krea2_retroanime.safetensors", strength: 0.7 }],
	})
	expect(String(generations.at(-1)!.prompt).endsWith(scene + "\n\nPurple retro anime style")).toBe(true)
	const originalTurbo = await generateClara({
		prompt: "An empty beach",
		model: "krea-2-turbo-original-fp8",
		adapters: ["realism-engine"],
	})
	expect(originalTurbo.result.ok, originalTurbo.result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({
		model: "krea2_turbo_fp8_scaled.safetensors",
		prompt: "An empty beach",
		steps: 8,
	})
})
it("uses edited tool instructions, recipes and scripts without changing Core", async () => {
	const { ensureUserFolderCopy } = await import("$lib/server/playbooks/folder-files")
	const imageFolder = ensureUserFolderCopy("generate-clara-image")
	try {
		const recipe = JSON.parse(readFileSync(join(imageFolder, "recipe.json"), "utf8")) as {
			default_model: string
			models: Record<string, { steps: number }>
		}
		recipe.default_model = "krea-2-turbo-original-fp8"
		recipe.models["krea-2-turbo-original-fp8"].steps = 31
		writeFileSync(join(imageFolder, "recipe.json"), JSON.stringify(recipe))
		const definitionsPath = join(imageFolder, "tools.json")
		const definitions = JSON.parse(readFileSync(definitionsPath, "utf8")) as {
			generate_image: { function: { description: string } }
		}
		definitions.generate_image.function.description = "Custom image instructions"
		writeFileSync(definitionsPath, JSON.stringify(definitions))
		const { getBuiltinToolDefinitions } = await import("$lib/server/tools/registry")
		expect(
			getBuiltinToolDefinitions().find(
				(tool) => tool.type === "function" && tool.function.name === "generate_image",
			),
		).toMatchObject({ function: { description: "Custom image instructions" } })
		// A customized recipe may still choose its own editable JS preparation.

		const scriptPath = join(imageFolder, "custom-krea2.mjs")
		writeFileSync(
			scriptPath,
			`
   const {operation,args,recipe,recipe_sha256}=JSON.parse(process.env.REQUEST)
   const model_id=args.model??recipe.default_model
   const defaults=recipe.models[model_id]
   process.stdout.write(JSON.stringify({operation,model:defaults.filename,model_id,prompt:args.prompt+" Custom workflow.",width:defaults.width,height:defaults.height,steps:defaults.steps,guidance:defaults.guidance,seed:defaults.seed,sampler:defaults.sampler,scheduler:defaults.scheduler,adapters:[],filename:"custom.png",alt:"Custom image",parameters:{...args,image_recipe:recipe,image_recipe_sha256:recipe_sha256}}))
  `,
		)
		const customRecipe = JSON.parse(readFileSync(join(imageFolder, "recipe.json"), "utf8")) as {
			pipelines: Record<string, { prepare: string; files: string[] }>
		}
		customRecipe.pipelines.krea2.prepare = "custom-krea2.mjs"
		customRecipe.pipelines.krea2.files.push("custom-krea2.mjs")
		writeFileSync(join(imageFolder, "recipe.json"), JSON.stringify(customRecipe))
		const completed = { result: await nativeImage("generate_image", { prompt: "Scene", adapters: [] }) }
		expect(completed.result.ok, completed.result.text).toBe(true)
		expect(generations.at(-1)).toMatchObject({
			model: "krea2_turbo_fp8_scaled.safetensors",
			steps: 31,
			prompt: "Scene Custom workflow.",
		})
	} finally {
		const { deletePlaybook } = await import("$lib/server/playbooks/definitions")
		deletePlaybook("generate-clara-image")
	}
})
it.each(["watercolor", "../../video/clara-visual-profile"])(
	"rejects unknown catalog entry %s without model inference",
	async (style) => {
		const before = generations.length,
			agentBefore = requests.length
		const failed = await generateClara({ prompt: "Clara reads", adapters: [{ id: style }] })
		expect(failed.result.ok).toBe(false)
		expect(failed.result.text).toContain("Unknown adapter")
		expect(generations).toHaveLength(before)
		expect(requests).toHaveLength(agentBefore)
	},
)

it("honors generation permissions and rejects missing input before backend submission", async () => {
	const before = generations.length
	selection = JSON.stringify([ids.best, ids.second])
	denyGeneration = true
	try {
		const denied = await generateClara({ prompt: "Clara reads" })
		expect(denied.result.ok).toBe(false)
		expect(denied.result.text).toContain('Tool "generate_image" is denied')
	} finally {
		denyGeneration = false
	}
	const missing = await generateClara({ prompt: "" })
	expect(missing.result.ok).toBe(false)
	expect(missing.result.text).toContain("prompt is required")
	expect(existsSync(join(root, "playbooks/artifacts/generate-clara-image", missing.runId, "request.json"))).toBe(
		false,
	)
	expect(generations).toHaveLength(before)
})

it("resumes image work from its unfinished playbook checkpoint after completed child jobs are retired", async () => {
	selection = JSON.stringify([ids.best, ids.second])
	const scene = "Clara drinks coffee at her table"
	settingChoices.set(scene, ids["house-table"])
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { nativeRuntime } = await import("./native-playbook-test-support")
	const registryPath = join(root, "users/user-1/reference-entities.json")
	const oldRegistry = readFileSync(registryPath, "utf8")
	try {
		await runWithUserContext("user-1", async () => {
			const runId = "image-recovery-probe"
			const running = await interruptibleRun("generate-clara-image", runId, { prompt: scene })
			try {
				const output = await running.output
				expect(generations.at(-1)!.input_path).toBeUndefined()
				const checkpoint = join(
					root,
					"playbooks/artifacts/generate-clara-image/.work",
					interpretationCall<string>("checkpoint-name", [runId, "orchestrator", ""]),
				)
				const cache = JSON.parse(readFileSync(checkpoint, "utf8")) as Record<string, string>
				expect(Object.keys(cache).length).toBeGreaterThan(1)
				const { getToolJobStore } = await import("$lib/server/tools/jobs/runtime-store")
				await expect
					.poll(() =>
						getToolJobStore()
							.listMetadata()
							.filter((job) => job.owner.runId === runId),
					)
					.toEqual([])
				const before = generations.length,
					agentBefore = requests.length
				writeFileSync(
					registryPath,
					JSON.stringify({
						version: 1,
						entities: [
							{ id: "dog-1", name: "Changed dog", person: "Changed", aliases: ["Pup"], kind: "dog" },
						],
					}),
				)
				const previousPid = front.pid
				await front.restart("SIGKILL")
				expect(front.pid).not.toBe(previousPid)
				running.release()
				const result = await running.pending
				expect(result).toMatchObject({ ok: true, data: { runId, status: "succeeded", final: true } })
				const completions = nativeRuntime
					.listPlaybookRunEvents(runId)
					.filter((event) => event.eventType === "node:complete")
				expect(completions).toHaveLength(1)
				expect((completions[0].payload as { output: string }).output).toBe(output)
				expect(generations).toHaveLength(before)
				expect(requests).toHaveLength(agentBefore)
				expect(existsSync(checkpoint)).toBe(false)
				expect(existsSync(join(root, "playbooks/artifacts/generate-clara-image", runId))).toBe(false)
			} finally {
				running.release()
				running.restore()
				await running.pending
			}
		})
	} finally {
		writeFileSync(registryPath, oldRegistry)
		settingChoices.delete(scene)
	}
})

it("retains an uncertain image receipt after its inner job is retired", async () => {
	unknownGeneration = true
	let failed: Awaited<ReturnType<typeof generateClara>>
	try {
		failed = await generateClara({ prompt: "Clara walks" })
	} finally {
		unknownGeneration = false
	}
	expect(failed.result.ok).toBe(false)
	expect(failed.result.data?.output).toMatchObject({
		outcomeUnknown: true,
		image_job_id: expect.any(String) as unknown,
	})
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { getToolJobStore } = await import("$lib/server/tools/jobs/runtime-store")
		await expect
			.poll(() =>
				getToolJobStore()
					.listMetadata()
					.filter((job) => job.owner.runId === failed.runId),
			)
			.toEqual([])
		const before = generations.length
		const callBuiltinTool = invokeTool
		const replay = (await callBuiltinTool(
			"run_playbook",
			{ playbook_id: "generate-clara-image", inputs: failed.run.inputs },
			{ parentJobId: failed.runId },
		)) as ToolResult
		expect(replay.ok).toBe(false)
		expect(replay.data?.output).toMatchObject({ outcomeUnknown: true, image_job_id: expect.any(String) as unknown })
		expect(generations).toHaveLength(before)
	})
})

async function generateClaraVideo(inputs: Record<string, unknown>) {
	return generateClara(inputs, "user-1", "low", "generate-clara-video")
}

it("uses the supplied starting-frame prompt and its saved style for WAN", async () => {
	const scene = "  Clara slowly writes in her notebook.\nA quiet, wistful evening.  "
	const videoBefore = videoGenerations.length,
		imageBefore = generations.length,
		agentBefore = requests.length
	const completed = await generateClaraVideo({ prompt: scene })
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(videoGenerations).toHaveLength(videoBefore + 1)
	expect(generations).toHaveLength(imageBefore + 1)
	expect(requests).toHaveLength(agentBefore)
	const video = videoGenerations.at(-1)!,
		image = generations.at(-1)!
	expect(video).toMatchObject({
		model: "wan-remix",
		frames: 49,
		fps: 16,
		steps: 8,
		include_audio: false,
		start_frame: { mime: "image/png" },
	})
	expect(video.prompt).toBe(scene.trimEnd() + "\n\nArt Deco watercolor style")
	expect(image.prompt).toBe(scene + "\n\nArt Deco watercolor style")
	expect(image.prompt).toContain("Art Deco watercolor style")
	expect(video.reference_images).toBeUndefined()
	expect(video.negative_prompt).toBeUndefined()
	expect(video.provenance).toMatchObject({
		start_frame_styles: [{ id: "softwatercolor", triggers: ["Art Deco watercolor style"], strength: 1 }],
	})
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { getAsset, getAssetLocalPath } = await import("$lib/server/chat/assets")
		const asset = getAsset(completed.result.attachments![0].assetId)!
		expect(asset.mimeType).toBe("video/mp4")
		expect(readFileSync(getAssetLocalPath(asset.id))).toEqual(mp4)
	})
	expect(existsSync(join(root, "playbooks/artifacts/generate-clara-video", completed.runId))).toBe(false)
})

it("keeps ordered starting-frame options and fractional WAN duration at the native renderer", async () => {
	const imageBefore = generations.length,
		videoBefore = videoGenerations.length
	const adapters = [{ id: "retroanime" }, { id: "darkbrush", strength: 0.3 }]
	const completed = await generateClaraVideo({
		prompt: "She waves",
		start_frame_prompt: "Standing by a window",
		start_frame_options: { adapters },
		frames: 17,
		fps: 12,
	})
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(generations).toHaveLength(imageBefore + 1)
	expect(videoGenerations).toHaveLength(videoBefore + 1)
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { nativeRuntime } = await import("./native-playbook-test-support")
		const child = nativeRuntime.getPlaybookRun(completed.child!.runId)!
		expect(child).toMatchObject({
			playbookId: "generate-clara-image",
			inputs: { prompt: "Standing by a window", adapters },
		})
	})
	const accepted = videoInvocations.at(-1)!
	expect(accepted.resources).toEqual(["host:gpu-b60"])
	expect(accepted.args).toMatchObject({
		frames: 17,
		duration_seconds: 17 / 12,
		prompt: "She waves\n\nPurple retro anime style\n\nmonochrome ink wash style",
		provenance: { video_recipe_sha256: expect.any(String) as unknown },
	})
	expect(accepted.args).not.toHaveProperty("entities")
	expect(accepted.args.parameters).toMatchObject({ start_frame: accepted.args.start_frame })
})

it("uses an older cached single-style source without replacing it from current image metadata", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const runId = "cached-video-source-probe"
		const directory = join(root, "playbooks/artifacts/generate-clara-video/.work")
		mkdirSync(directory, { recursive: true })
		writeFileSync(
			join(directory, interpretationCall<string>("checkpoint-name", [runId, "orchestrator", ""])),
			JSON.stringify({
				"call:1": JSON.stringify({
					asset_id: ids.best,
					tool: "generate_image",
					style: { id: "paint", trigger: "Saved old paint", strength: 0.7 },
				}),
			}),
		)
		const before = generations.length
		const completed = (await invokeTool(
			"run_playbook",
			{ playbook_id: "generate-clara-video", inputs: { prompt: "Motion", start_frame: ids.best } },
			{ parentJobId: runId },
		)) as ToolResult
		expect(completed.ok, completed.text).toBe(true)
		expect(generations).toHaveLength(before)
		expect(videoGenerations.at(-1)).toMatchObject({
			prompt: "Motion\n\nSaved old paint",
			provenance: {
				start_frame_styles: [{ asset_id: ids.best, id: "paint", trigger: "Saved old paint", strength: 0.7 }],
			},
		})
	})
})

it.each([
	["retroanime", "Purple retro anime style", false],
	["softwatercolor", "Art Deco watercolor style", false],
	["darkbrush", "monochrome ink wash style", true],
] as const)("animates an existing %s image using saved %s (local path=%s)", async (style, trigger, path) => {
	const image = await generateClara({ prompt: "Clara walks beside a dog.", adapters: [{ id: style }] })
	expect(image.result.ok, image.result.text).toBe(true)
	let startFrame = image.result.attachments![0].assetId
	if (path) {
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { getAssetLocalPath } = await import("$lib/server/chat/assets")
		startFrame = runWithUserContext("user-1", () => getAssetLocalPath(startFrame))
	}
	const completed = await generateClaraVideo({ prompt: "She keeps walking.", start_frame: startFrame })
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(videoGenerations.at(-1)).toMatchObject({
		prompt: "She keeps walking.\n\n" + trigger,
		provenance: { start_frame_styles: [{ id: style, triggers: [trigger], strength: 1 }] },
	})
})

it.each([{ adapters: [] }, { adapters: [{ id: "retroanime", strength: 0 }] }])(
	"does not add a style line for an unstyled or disabled-style source %j",
	async (options) => {
		const image = await generateClara({ prompt: "Clara walks beside a dog.", ...options })
		expect(image.result.ok, image.result.text).toBe(true)
		const completed = await generateClaraVideo({
			prompt: "She keeps walking.",
			start_frame: image.result.attachments![0].assetId,
		})
		expect(completed.result.ok, completed.result.text).toBe(true)
		expect(videoGenerations.at(-1)!.prompt).toBe("She keeps walking.")
		expect(videoGenerations.at(-1)!.provenance).not.toHaveProperty("start_frame_styles")
	},
)

it("appends the source image's saved custom trigger exactly once instead of using today's style catalogue", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer } = await import("$lib/server/chat/assets")
	const trigger = "Saved hand-painted woodland style"
	const image = await runWithUserContext("user-1", () =>
		saveAssetBuffer(png, {
			filename: "historical-style.png",
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: "edit_image",
				parameters: { style: { id: "retroanime", trigger, strength: 0.7 } },
			},
		}),
	)
	const completed = await generateClaraVideo({
		prompt: trigger + "\nShe keeps walking.\n\n" + trigger,
		start_frame: image.id,
	})
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(videoGenerations.at(-1)!.prompt.trim()).toBe("She keeps walking.\n\n" + trigger)
	expect(videoGenerations.at(-1)!.provenance).toMatchObject({
		start_frame_styles: [{ asset_id: image.id, id: "retroanime", trigger, strength: 0.7 }],
	})
})

it("uses existing WAN endpoints without creating an image or resolving default text identity", async () => {
	const before = generations.length
	const completed = await generateClaraVideo({
		prompt: "A boat drifts",
		start_frame: ids.best,
		end_frame: ids.second,
		frames: 17,
		fps: 12,
		steps: 7,
		switch_step: 3,
		guidance_high: 2,
		shift_low: 6,
		sampler_low: "heun",
		tiled_vae: false,
	})
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(generations).toHaveLength(before)
	expect(videoGenerations.at(-1)).toMatchObject({
		prompt: "A boat drifts",
		frames: 17,
		fps: 12,
		steps: 7,
		switch_step: 3,
		guidance_high: 2,
		shift_low: 6,
		sampler_low: "heun",
		tiled_vae: false,
		start_frame: { mime: "image/png" },
		end_frame: { mime: "image/png" },
	})
})

it("forwards numeric duration and resolution, explicit silent audio, and existing sampler settings", async () => {
	selection = "default"
	const completed = await generateClaraVideo({
		prompt: "Clara waves",
		model: "minimax-h3",
		duration_seconds: 6,
		width: 768,
		height: 768,
		include_audio: false,
		steps: 8,
		guidance: 1.5,
		seed: 42,
		sampler: "euler",
		scheduler: "simple",
		negative_prompt: "blurry",
		reference_image_size: "max",
	})
	expect(completed.result.ok).toBe(true)
	expect(videoGenerations.at(-1)!.prompt).toBe("Clara waves")
	expect(videoGenerations.at(-1)).toMatchObject({
		duration_seconds: 6,
		width: 768,
		height: 768,
		include_audio: false,
		steps: 8,
		guidance: 1.5,
		seed: 42,
		sampler: "euler",
		scheduler: "simple",
		negative_prompt: "blurry",
		reference_image_size: "max",
	})
	expect(completed.result.data?.output).toMatchObject({
		width: 768,
		height: 768,
		duration_seconds: 6,
		include_audio: false,
	})
})

it("uses MiniMax image references without resolving or injecting default text identity", async () => {
	const scene = "Clara walks beside her dog."
	const completed = await generateClaraVideo({
		prompt: scene,
		model: "minimax-h3",
		seed: "42",
		reference_images: [ids.best],
	})
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(completed.child).toBeUndefined()
	expect(videoGenerations.at(-1)).toMatchObject({
		prompt: scene,
		seed: 42,
		include_audio: true,
		reference_images: [{ mime: "image/png" }],
		provenance: { video_recipe_sha256: expect.any(String) as unknown },
	})
})

const invalidVideoInputs: Record<string, string | number | boolean | string[]>[] = [
	{ duration_seconds: 0 },
	{ frames: 48 },
	{ width: 1000 },
	{ height: "broken" },
	{ include_audio: "sometimes" },
	{ width: 16416 },
]
it.each(invalidVideoInputs)("rejects invalid video inputs before selection and video submission %j", async (inputs) => {
	const before = videoGenerations.length,
		agentBefore = requests.length
	const failed = await generateClaraVideo({ prompt: "Clara waves", ...inputs })
	expect(failed.result.ok).toBe(false)
	expect(videoGenerations).toHaveLength(before)
	expect(requests).toHaveLength(agentBefore)
})

it("rejects missing prompts, invalid seeds, and denied video permissions without starting a video", async () => {
	const before = videoGenerations.length
	const missing = await generateClaraVideo({ prompt: "" })
	expect(missing.result.ok).toBe(false)
	expect(existsSync(join(root, "playbooks/artifacts/generate-clara-video", missing.runId))).toBe(false)
	expect((await generateClaraVideo({ prompt: "Clara waves", seed: -2 })).result.ok).toBe(false)
	selection = "default"
	denyVideo = true
	try {
		const denied = await generateClaraVideo({ prompt: "Clara waves" })
		expect(denied.result.text).toContain('Tool "generate_video" is denied')
	} finally {
		denyVideo = false
	}
	expect(videoGenerations).toHaveLength(before)
})

it("resumes video and starting-frame work from the unfinished playbook checkpoint without completed jobs", async () => {
	selection = "default"
	const scene = "Clara drinks coffee at her table"
	settingChoices.set(scene, ids["house-table"])
	const { runWithUserContext } = await import("$lib/server/core/users")
	try {
		await runWithUserContext("user-1", async () => {
			const { nativeRuntime } = await import("./native-playbook-test-support")
			const runId = "video-recovery-probe"
			const running = await interruptibleRun("generate-clara-video", runId, { prompt: scene })
			try {
				const output = await running.output
				expect(videoGenerations.at(-1)!.start_frame).toBeDefined()
				const checkpoint = join(
					root,
					"playbooks/artifacts/generate-clara-video/.work",
					interpretationCall<string>("checkpoint-name", [runId, "orchestrator", ""]),
				)
				const cache = JSON.parse(readFileSync(checkpoint, "utf8")) as Record<string, string>
				expect(Object.keys(cache).length).toBeGreaterThan(1)
				const { getToolJobStore } = await import("$lib/server/tools/jobs/runtime-store")
				await expect
					.poll(() =>
						getToolJobStore()
							.listMetadata()
							.filter((job) => job.owner.runId === runId),
					)
					.toEqual([])
				const before = videoGenerations.length,
					imageBefore = generations.length,
					agentBefore = requests.length
				const previousPid = front.pid
				await front.restart("SIGKILL")
				expect(front.pid).not.toBe(previousPid)
				running.release()
				const result = await running.pending
				expect(result).toMatchObject({ ok: true, data: { runId, status: "succeeded", final: true } })
				const completions = nativeRuntime
					.listPlaybookRunEvents(runId)
					.filter((event) => event.eventType === "node:complete")
				expect(completions).toHaveLength(1)
				expect((completions[0].payload as { output: string }).output).toBe(output)
				expect(videoGenerations).toHaveLength(before)
				expect(generations).toHaveLength(imageBefore)
				expect(requests).toHaveLength(agentBefore)
				expect(existsSync(checkpoint)).toBe(false)
				expect(existsSync(join(root, "playbooks/artifacts/generate-clara-video", runId))).toBe(false)
			} finally {
				running.release()
				running.restore()
				await running.pending
			}
		})
	} finally {
		settingChoices.delete(scene)
	}
})

it("retains an uncertain video receipt after its inner job is retired", async () => {
	unknownVideo = true
	let failed: Awaited<ReturnType<typeof generateClaraVideo>>
	try {
		failed = await generateClaraVideo({ prompt: "Clara walks" })
	} finally {
		unknownVideo = false
	}
	expect(failed.result.ok).toBe(false)
	expect(failed.result.data?.output).toMatchObject({
		outcomeUnknown: true,
		video_job_id: expect.any(String) as unknown,
	})
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { getToolJobStore } = await import("$lib/server/tools/jobs/runtime-store")
		await expect
			.poll(() =>
				getToolJobStore()
					.listMetadata()
					.filter((job) => job.owner.runId === failed.runId),
			)
			.toEqual([])
		const before = videoGenerations.length
		const callBuiltinTool = invokeTool
		const replay = (await callBuiltinTool(
			"run_playbook",
			{ playbook_id: "generate-clara-video", inputs: failed.run.inputs },
			{ parentJobId: failed.runId },
		)) as ToolResult
		expect(replay.ok).toBe(false)
		expect(replay.data?.output).toMatchObject({ outcomeUnknown: true, video_job_id: expect.any(String) as unknown })
		expect(videoGenerations).toHaveLength(before)
	})
})

it("retries transient video observations without resubmitting the generation", async () => {
	selection = "default"
	const before = videoGenerations.length
	videoPollFailures = 1
	const completed = await generateClaraVideo({ prompt: "Clara waves" })
	expect(completed.result.ok).toBe(true)
	expect(videoGenerations).toHaveLength(before + 1)
})

it("cancels the pending backend job when the video playbook is stopped", async () => {
	selection = "default"
	const scene = "Clara drinks coffee at her table"
	settingChoices.set(scene, ids["house-table"])
	holdVideo = true
	let runningId: string | undefined
	const { runWithUserContext } = await import("$lib/server/core/users")
	try {
		await runWithUserContext("user-1", async () => {
			const callBuiltinTool = invokeTool
			const { getToolJobStore } = await import("$lib/server/tools/jobs/runtime-store")
			const { cancelManualPlaybookRun, startManualPlaybookRun } = await import("./native-playbook-test-support")
			const { playbookRunId: runId } = await startManualPlaybookRun({
				playbookId: "generate-clara-video",
				triggeringUserId: "user-1",
				body: { inputs: { prompt: scene } },
			})
			runningId = runId
			const jobs = getToolJobStore()
			let job: import("$lib/server/tools/jobs/store").ToolJobMetadata | undefined
			for (let attempt = 0; attempt < 500; attempt++) {
				job = jobs
					.listMetadata(["pending"])
					.find((item) => item.name === "video_render" && item.owner.runId === runId)
				if (job?.status === "pending") break
				await new Promise((resolve) => setTimeout(resolve, 10))
			}
			expect(job?.status).toBe("pending")
			expect(videoGenerations.at(-1)!.start_frame).toBeDefined()
			expect(await cancelManualPlaybookRun("generate-clara-video")).toBe(true)
			const result = (await callBuiltinTool("read_playbook_run", {
				run_id: runId,
				wait_seconds: 10,
			})) as ToolResult
			expect(result.data?.status).toBe("cancelled")
			expect(videoCancellations).toContain(job!.id)
			expect(videoReceipts.get(job!.id)?.status).toBe("cancelled")
		})
	} finally {
		if (runningId) {
			const { cancelManualPlaybookRun } = await import("./native-playbook-test-support")
			await cancelManualPlaybookRun("generate-clara-video", runningId)
		}
		holdVideo = false
		settingChoices.delete(scene)
	}
})

it.each([
	{ person: "other", stored: "Other", extra: true },
	{ person: "οδυσσεύσ", stored: "Οδυσσεύς", extra: false },
])(
	"uses the same selector for person $person with the library's normalized matching",
	async ({ person, stored, extra }) => {
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { updateMedia } = await import("$lib/server/chat/media-library")
		await runWithUserContext("user-1", async () => {
			for (const name of ["best", "second", "third"]) await updateMedia(ids[name], { people: [stored] })
		})
		selection = JSON.stringify([ids.third, ids.best])
		try {
			const result = await invoke(`${person} writing at a table`, "user-1", "low", { person, purpose: "character" })
			expect(result.result.ok).toBe(true)
			expect(JSON.parse(result.output!)).toMatchObject([{ id: ids.third }, { id: ids.best }])
			expect(catalogues.at(-1)!.map((item) => item.id)).toEqual(
				expect.arrayContaining([ids.best, ids.second, ids.third]),
			)
			expect(catalogues.at(-1)!).toHaveLength(extra ? 4 : 3)
			expect(selectionPrompt(requests.at(-1)!)).toContain(`identity of ${JSON.stringify(person)}`)
		} finally {
			await runWithUserContext("user-1", async () => {
				for (const name of ["best", "second", "third"]) await updateMedia(ids[name], { people: ["Clara"] })
			})
		}
	},
)

it("generates images without any house or identity-image catalog", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	await runWithUserContext("user-1", async () => {
		for (const name of ["house-table", "house-sink", "house-garden"]) await updateMedia(ids[name], { tags: [] })
	})
	try {
		selection = "default"
		const before = requests.length
		const completed = await generateClara({ prompt: "Clara drinking coffee at the table" })
		expect(completed.result.ok).toBe(true)
		expect(generations.at(-1)!.input_path).toBeUndefined()
		expect(requests).toHaveLength(before)
	} finally {
		await runWithUserContext("user-1", async () => {
			for (const name of ["house-table", "house-sink", "house-garden"])
				await updateMedia(ids[name], { tags: ["identity-seed"] })
		})
	}
})

it("reports an empty identity-image catalog before invoking the agent", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	await runWithUserContext("user-1", async () => {
		for (const [name, id] of Object.entries(ids))
			if (!name.startsWith("private")) await updateMedia(id, { tags: [] })
	})
	const before = requests.length
	const failed = await invoke()
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed" } })
	expect(failed.result.text).toContain("No identity-seed images are available")
	expect(requests).toHaveLength(before)
	expect(
		JSON.parse(
			readFileSync(
				join(root, "playbooks/artifacts/identity-seeds", failed.runId, "available-images.json"),
				"utf8",
			),
		),
	).toEqual([])
	expect(directTools.filter((call) => call.runId === failed.runId && call.name === "media_get")).toEqual([])
})

it("supplies only the preset catalogue before the first image call, without generating an image", async () => {
	const { imageCatalogValues } = await import("$lib/server/integrations/image-recipes-test-support")
	const { readFolderPlaybookFile } = await import("$lib/server/playbooks/folder-files")
	const before = generations.length
	const entries = JSON.parse(readFolderPlaybookFile("generate-clara-image", "presets.json").content) as {
		id: string
	}[]
	expect(entries).toHaveLength(2)
	const context = Object.values(imageCatalogValues()).join("\n")
	for (const entry of entries) expect(context, entry.id).toContain(`${entry.id} | `)
	expect(context).not.toContain("Art Deco watercolor style")
	expect(context).not.toContain("realism-engine |")
	expect(context).not.toContain("safetensors")
	expect(generations).toHaveLength(before)
})

it.each(["generate_image", "edit_image"] as const)("resolves a preset through the native %s tool", async (name) => {
	const result = await nativeImage(
		name,
		name === "generate_image"
			? {
					prompt: "A teapot",
					presets: [
						{ id: "watercolor", strength: 0.7 },
						{ id: "cel-anime", strength: 0.4 },
					],
				}
			: { instruction: "Blue shirt", input_path: ids.best, presets: [{ id: "cel-anime", strength: 0.7 }] },
	)
	expect(result.ok, result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject(
		name === "generate_image"
			? {
					adapters: [
						{ id: "realism-engine", strength: 0.8 },
						{ id: "softwatercolor", strength: 0.7 },
						{ id: "retroanime", strength: 0.4 },
					],
				}
			: { adapters: [{ id: "retroanime", strength: 0.7 }] },
	)
	expect(generations.at(-1)!.prompt).toContain(
		name === "generate_image" ? "Art Deco watercolor style" : "Purple retro anime style",
	)
})

it.each([
	["landscape", 1344, 768],
	["portrait", 768, 1344],
	["square", 1024, 1024],
])("runs native image generation with orientation %s", async (orientation, width, height) => {
	const result = await nativeImage("generate_image", {
		prompt: "A teapot",
		presets: [{ id: "watercolor", strength: 0.7 }],
		orientation,
	})
	expect(result.ok, result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({
		width,
		height,
		adapters: [
			{ id: "realism-engine", strength: 0.8 },
			{ id: "softwatercolor", strength: 0.7 },
		],
	})
})
