import { afterEach, afterAll, beforeAll, expect, it } from "vitest"
import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { publishRuntimeOperations } from "../../../server/native-playbook-test-support"
import { randomUUID, createHash } from "node:crypto"
const key = (id: string) => createHash("sha256").update(id).digest("hex")
import { CLARA_DIR, USERS_DIR, PLAYBOOKS_DIR } from "../core/paths"
import { mediaQuery } from "./media-engine"
import { serializeAction, serializeMarkdownChat } from "./markdown"
import { enableTestCoreEffects, restartTestCoreOwner } from "../../../server/test-core-owner"
beforeAll(() => enableTestCoreEffects(CLARA_DIR))
const mediaReferences = () => mediaQuery.async<{ assets: string[]; pending: string }>({ op: "references" })
const data = { image: "", historical: "" }
let root = "",
	artifact = ""
const retired: string[] = []
afterEach(() => {
	if (root) retired.push(root)
	if (artifact) retired.push(artifact)
})
afterAll(() => {
	for (const path of retired) rmSync(path, { recursive: true, force: true })
})

it.each(["chats", "user"])("retains the original %s source guard across Core replacement", async (scope) => {
	root = join(USERS_DIR, "media-reference-" + randomUUID())
	const directory = join(root, "chats"),
		held = scope === "user" ? root + ".held" : join(root, "retained-chats"),
		asset = randomUUID()
	mkdirSync(directory, { recursive: true })
	writeFileSync(
		join(directory, "chat.md"),
		serializeMarkdownChat({
			metadata: {
				format: 2,
				id: "chat",
				name: "chat",
				name_source: "manual",
				created_at: 1,
				updated_at: 1,
				agent_id: null,
				archived_at: null,
				meta: { image: asset },
			},
			messages: [],
		}),
	)
	expect((await mediaReferences()).assets.includes(asset)).toBe(true)
	const target = scope === "user" ? root : directory
	renameSync(target, held)
	try {
		await restartTestCoreOwner()
		await expect(mediaReferences()).rejects.toThrow()
	} finally {
		renameSync(held, target)
	}
	expect((await mediaReferences()).assets.includes(asset)).toBe(true)
})
it.each(["", "archived", "workers"])(
	"protects media in %s chats and pending work while excluding historical tool output",
	async (folder) => {
		root = join(USERS_DIR, "media-reference-" + randomUUID())
		mkdirSync(join(root, "chats", folder), { recursive: true })
		data.image = randomUUID()
		data.historical = randomUUID()
		const configured = randomUUID(),
			pending = randomUUID()
		writeFileSync(
			join(root, "chats", folder, "chat.md"),
			serializeMarkdownChat({
				metadata: {
					format: 2,
					id: "chat",
					name: "chat",
					name_source: "manual",
					created_at: 1,
					updated_at: 1,
					agent_id: null,
					archived_at: null,
					meta: {},
				},
				messages: [
					{
						id: 1,
						session_id: "chat",
						role: "assistant",
						created_at: 1,
						state: "final",
						content: {
							version: 1,
							parts: [
								{ type: "image", assetId: data.image, filename: "image.png", mimeType: "image/png" },
								{ type: "tool_call", id: "history", name: "generate_image", args: {} },
								{
									type: "tool_result",
									id: "history",
									name: "generate_image",
									result: JSON.stringify({ assetId: data.historical }),
								},
							],
						},
					},
				],
			}),
		)
		writeFileSync(join(root, "settings.json"), JSON.stringify({ image: configured }))
		mkdirSync(join(root, "actions"), { recursive: true })
		writeFileSync(
			join(root, "actions/job.md"),
			serializeAction("job", {
				meta: { id: "job", status: "pending", deliveredAt: null },
				payloads: {
					"args.json": { revision: 0, value: { reference: pending, backend_job_id: "active-backend" } },
				},
			}),
		)
		artifact = join(PLAYBOOKS_DIR, "artifacts/media-reference-" + randomUUID())
		mkdirSync(artifact, { recursive: true })
		writeFileSync(join(artifact, "historical.json"), JSON.stringify({ assetId: data.historical }))
		const refs = await mediaReferences()
		expect(refs.assets.includes(data.image)).toBe(true)
		expect(refs.assets.includes(configured)).toBe(true)
		expect(refs.assets.includes(pending)).toBe(true)
		expect(refs.assets.includes(data.historical)).toBe(false)
		expect(refs.pending).toContain("active-backend")
	},
)

it("gets pending playbook references through the owner and preserves protection while records are damaged", async () => {
	const queuePath = (id: string) => `queue/${key(id).slice(0, 2)}/${key(id)}`
	const runtime = join(CLARA_DIR, "playbook-runtime")
	const asset = randomUUID(),
		id = "media-" + randomUUID()
	try {
		await publishRuntimeOperations([
			{
				method: "enqueueWorkItem",
				args: [{ id, scheduleId: "manual", playbookId: asset, runAsUserId: "user-1", inputs: {} }, Date.now()],
			},
		])
		expect((await mediaReferences()).assets.includes(asset)).toBe(true)
		const path = join(runtime, queuePath(id), "meta.json"),
			original = readFileSync(path)
		writeFileSync(path, "damaged")
		await expect(mediaReferences()).rejects.toThrow()
		writeFileSync(path, original)
		expect((await mediaReferences()).assets.includes(asset)).toBe(true)

		unlinkSync(path)
		await expect(mediaReferences()).rejects.toThrow()
		writeFileSync(path, original)
		expect((await mediaReferences()).assets.includes(asset)).toBe(true)
		const directory = dirname(path),
			retained = join(runtime, "temporarily-unavailable")
		renameSync(directory, retained)
		await expect(mediaReferences()).rejects.toThrow()
		renameSync(retained, directory)
		expect((await mediaReferences()).assets.includes(asset)).toBe(true)
	} finally {
		await publishRuntimeOperations([{ method: "finishWorkItem", args: [id, "done", null, Date.now()] }])
	}
})

it("protects step-only media and backend references after the parent run finishes", async () => {
	const stepPath = (id: string, step: string) => `runs/${key(id).slice(0, 2)}/${key(id)}/steps/${key(step)}`
	const runtime = join(CLARA_DIR, "playbook-runtime")
	const id = "step-reference-" + randomUUID(),
		asset = randomUUID(),
		backend = randomUUID()
	try {
		await publishRuntimeOperations([
			{
				method: "createPlaybookRun",
				args: [
					{ id, playbookId: "reference-test", mode: "manual", runAsUserId: "user-1", inputs: {} },
					Date.now(),
				],
			},
			{
				method: "upsertPlaybookRunStep",
				args: [
					{
						runId: id,
						stepId: "generate",
						stepType: "tool",
						status: "running",
						idempotencyKey: `asset:${asset}; backend:${backend}`,
					},
					Date.now(),
				],
			},
			{ method: "updatePlaybookRun", args: [id, { status: "failed" }, Date.now()] },
		])
		const refs = await mediaReferences()
		expect(refs.assets.includes(asset)).toBe(true)
		expect(refs.pending).toContain(backend)
		const path = join(runtime, stepPath(id, "generate"), "meta.json"),
			original = readFileSync(path)
		writeFileSync(path, "damaged step metadata")
		await expect(mediaReferences()).rejects.toThrow()
		writeFileSync(path, original)
		expect((await mediaReferences()).pending).toContain(backend)
	} finally {
		await publishRuntimeOperations([
			{
				method: "upsertPlaybookRunStep",
				args: [
					{ runId: id, stepId: "generate", stepType: "tool", status: "succeeded", idempotencyKey: null },
					Date.now(),
				],
			},
		])
	}
})
