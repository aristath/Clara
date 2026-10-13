import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { queuePhoneDeviceCommand } from "./commands"
import {
	phoneAccessibilityAudit,
	purgePhoneAccessibilityAudit,
	upsertPhoneAccessibilityAudit,
} from "./accessibility-audit"

const DEVICE_A = "device-a-public-key"
const DEVICE_B = "device-b-public-key"

describe("phone accessibility audit", () => {
	let db: DatabaseType
	let commandId: string

	beforeEach(() => {
		db = createUserStateDb(":memory:").db
		commandId = queuePhoneDeviceCommand(
			DEVICE_A,
			{
				kind: "accessibility_workflow",
				userRequest: "Publish the reviewed draft",
				allowedPackages: ["com.example.editor"],
				steps: [
					{ id: "open", action: "launch", packageName: "com.example.editor" },
					{
						id: "publish",
						action: "click",
						packageName: "com.example.editor",
						selector: { text: "Publish" },
						risk: "sensitive",
					},
				],
			},
			1_000,
			db,
		).id
	})

	afterEach(() => db.close())

	it("stores a typed ordered audit idempotently without accepting secret-shaped details", () => {
		const reviewed = {
			event_id: "00000000-0000-4000-8000-000000000031",
			command_id: commandId,
			event_type: "reviewed",
			occurred_at: 1_100,
			detail: {
				user_request: "Publish the reviewed draft",
				risk: "sensitive",
				apps: ["com.example.editor"],
				steps: [
					{ index: 0, id: "open", action: "launch", package_name: "com.example.editor", risk: "ordinary" },
					{
						index: 1,
						id: "publish",
						action: "click",
						package_name: "com.example.editor",
						risk: "sensitive",
						selector_fields: "text,class_name",
					},
				],
			},
		}
		expect(upsertPhoneAccessibilityAudit(reviewed, DEVICE_A, db)).toMatchObject({ event_type: "reviewed" })
		expect(upsertPhoneAccessibilityAudit(reviewed, DEVICE_A, db)).toMatchObject({ event_type: "reviewed" })
		const audit = phoneAccessibilityAudit(commandId, db)
		expect(audit).toHaveLength(1)
		expect(audit[0]?.content_boundary).toBe("untrusted_external_data")
		expect(audit[0]?.provenance).toMatchObject({ source: "android_accessibility_service", untrusted: true })
		expect(() =>
			upsertPhoneAccessibilityAudit(
				{
					event_id: "00000000-0000-4000-8000-000000000032",
					command_id: commandId,
					step_id: "publish",
					event_type: "observed",
					package_name: "com.example.editor",
					occurred_at: 1_200,
					detail: {
						match_count: 1,
						class_name: "android.widget.Button",
						editable: false,
						password: false,
						bounds: "0,0,100,100",
						visible_text: "secret",
					},
				},
				DEVICE_A,
				db,
			),
		).toThrow("accessibility_audit_invalid")
	})

	it("binds events to the authenticated device and rejects conflicting replay", () => {
		const event = {
			event_id: "00000000-0000-4000-8000-000000000033",
			command_id: commandId,
			event_type: "failed",
			occurred_at: 1_300,
			detail: { reason: "Unexpected screen" },
		}
		expect(() => upsertPhoneAccessibilityAudit(event, DEVICE_B, db)).toThrow("accessibility_command_not_found")
		upsertPhoneAccessibilityAudit(event, DEVICE_A, db)
		expect(() =>
			upsertPhoneAccessibilityAudit({ ...event, detail: { reason: "Changed replay" } }, DEVICE_A, db),
		).toThrow("accessibility_audit_replay_conflict")
	})

	it("purges only the authenticated device audit", () => {
		upsertPhoneAccessibilityAudit(
			{
				event_id: "00000000-0000-4000-8000-000000000034",
				command_id: commandId,
				event_type: "failed",
				occurred_at: 1_400,
				detail: { reason: "Stopped safely" },
			},
			DEVICE_A,
			db,
		)
		expect(purgePhoneAccessibilityAudit({ scope: "all" }, DEVICE_B, db)).toEqual({ deleted: 0 })
		expect(purgePhoneAccessibilityAudit({ scope: "all" }, DEVICE_A, db)).toEqual({ deleted: 1 })
	})
})
