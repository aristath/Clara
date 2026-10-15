import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { it, expect } from "vitest"
import { playbookMarkdownToDefinition } from "../playbooks/markdown"
import { createPhoneNotificationStore, notificationRecordPath } from "./persistence"
import { upsertPhoneNotification } from "./store"
import { closeIncomingNotificationFiles } from "./files"
it("keeps acceptance reads native and read-only and queues through a caller-scoped normal tool definition", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-incoming-acceptance-")),
		id = "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
		device = "device-a-public-key",
		store = createPhoneNotificationStore(root)
	try {
		upsertPhoneNotification(
			{
				id,
				lifecycle: "posted",
				packageName: "org.example.chat",
				appName: "Chat",
				text: "private fixture",
				postedAt: 1000,
				observedAt: 1100,
			},
			device,
			store,
		)
		const path = join(root, notificationRecordPath("items", device, id), "body.json")
		writeFileSync(path, "damaged primary")
		const helper = pathToFileURL(resolve("apps/clara-app/scripts/notification-acceptance.mjs")).href
		const code = `import {notificationRecords,notificationAcceptanceMarkdown} from ${JSON.stringify(helper)};console.log(JSON.stringify({rows:notificationRecords(process.argv[1],${JSON.stringify(device)},"items"),markdown:notificationAcceptanceMarkdown("acceptance",42,${JSON.stringify(id)})}))`
		const result = JSON.parse(
			execFileSync(process.execPath, ["--input-type=module", "-e", code, root], { encoding: "utf8" }),
		) as { rows: { id: string; payload_json: string }[]; markdown: string }
		expect(result.rows[0]?.id).toBe(id)
		expect(result.rows[0]?.payload_json).toContain("private fixture")
		expect(readFileSync(path, "utf8")).toBe("damaged primary")
		const playbook = playbookMarkdownToDefinition(result.markdown, "acceptance.md")
		expect(playbook.runAs).toBe("caller")
		expect(playbook.steps).toMatchObject([
			{
				id: "reply",
				type: "tool",
				config: {
					tool: "phone_notification_action",
					args: {
						device_id: 42,
						notification_id: id,
						action: "invoke",
						action_id: "0",
						input_text: "Approved by Clara",
					},
				},
			},
		])
	} finally {
		closeIncomingNotificationFiles(root)
		rmSync(root, { recursive: true, force: true })
	}
})
