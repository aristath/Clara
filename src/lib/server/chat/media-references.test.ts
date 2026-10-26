import { afterEach, expect, it, vi } from "vitest"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { USERS_DIR, PLAYBOOKS_DIR } from "../core/paths"
import { mediaReferences } from "./media-references"
import { serializeAction } from "./markdown"
const data = vi.hoisted(() => ({ image: "", historical: "" }))
vi.mock("./markdown", async (original) => ({
	...(await original<typeof import("./markdown")>()),
	parseMarkdownChat: () => ({
		metadata: { meta: {} },
		messages: [
			{
				content: {
					parts: [
						{ type: "image", assetId: data.image },
						{ type: "tool_result", result: JSON.stringify({ assetId: data.historical }) },
					],
				},
			},
		],
	}),
}))
let root = "",
	artifact = ""
afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true })
	if (artifact) rmSync(artifact, { recursive: true, force: true })
})
it.each(["", "archived", "workers"])(
	"protects media in %s chats and pending work while excluding historical tool output",
	(folder) => {
		root = join(USERS_DIR, "media-reference-" + randomUUID())
		mkdirSync(join(root, "chats", folder), { recursive: true })
		data.image = randomUUID()
		data.historical = randomUUID()
		const configured = randomUUID(),
			pending = randomUUID()
		writeFileSync(join(root, "chats", folder, "chat.md"), "fixture")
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
		const refs = mediaReferences()
		expect(refs.assets.has(data.image)).toBe(true)
		expect(refs.assets.has(configured)).toBe(true)
		expect(refs.assets.has(pending)).toBe(true)
		expect(refs.assets.has(data.historical)).toBe(false)
		expect(refs.pending).toContain("active-backend")
	},
)
