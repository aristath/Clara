import { getSessionsHandle } from "$lib/server/core/user-db"
import { getAppHandle, type AppHandle } from "$lib/server/core/app-db"
import { currentUserId } from "$lib/server/core/users"
import type { Database as DatabaseType } from "better-sqlite3"
import {
	phoneNotificationCommandStatus,
	queuePhoneNotificationCommand,
	type PhoneNotificationAction,
} from "../phone-notifications/commands"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
} from "./types"

function parseTimestamp(value: unknown, field: string): number | undefined {
	const raw = optionalStringArg(value, field)?.trim()
	if (!raw) return undefined
	const parsed = Date.parse(raw)
	if (!Number.isFinite(parsed)) throw new Error(`${field}_invalid`)
	return parsed
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, "\\$&")
}

function publicNotification(row: Record<string, unknown>): Record<string, unknown> {
	const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>
	return {
		id: row.id,
		app_name: row.app_name,
		package_name: row.package_name,
		channel_id: row.channel_id,
		category: row.category,
		active: row.active === 1,
		posted_at: row.posted_at,
		updated_at: row.updated_at,
		removed_at: row.removed_at,
		title: payload.title ?? null,
		text: payload.text ?? null,
		big_text: payload.bigText ?? null,
		conversation_title: payload.conversationTitle ?? null,
		people: payload.people ?? [],
		messages: payload.messages ?? [],
		progress: payload.progress ?? null,
		actions: payload.actions ?? [],
		content_intent: payload.contentIntent === true,
		clearable: payload.clearable === true,
	}
}

interface NotificationDevice {
	id: number
	label: string
	pubkey: string
}

function liveNotificationDevices(userId: string, app: AppHandle): NotificationDevice[] {
	return app
		.listDevices(userId)
		.filter((device) => !device.revoked)
		.map((device) => ({ id: device.id, label: device.label, pubkey: device.pubkey }))
}

function optionalDeviceId(value: unknown): number | undefined {
	const parsed = optionalFiniteNumberArg(value, "device_id")
	if (parsed === undefined) return undefined
	if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error("phone_device_id_invalid")
	return parsed
}

function selectedDevice(devices: NotificationDevice[], deviceId: number | undefined): NotificationDevice | undefined {
	if (deviceId === undefined) return undefined
	const device = devices.find((candidate) => candidate.id === deviceId)
	if (!device) throw new Error("phone_device_not_found")
	return device
}

function searchRows(
	args: Record<string, unknown>,
	db: DatabaseType,
	allowedDevicePubkeys?: string[],
): Record<string, unknown>[] {
	if (allowedDevicePubkeys?.length === 0) return []
	const query = optionalStringArg(args.query, "query")?.trim()
	const packageName = optionalStringArg(args.package_name, "package_name")?.trim()
	const active = optionalBooleanArg(args.active, "active")
	const since = parseTimestamp(args.since, "since")
	const until = parseTimestamp(args.until, "until")
	const requestedLimit = optionalFiniteNumberArg(args.limit, "limit") ?? 25
	if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
		throw new Error("limit_invalid")
	}
	if (since !== undefined && until !== undefined && since > until) throw new Error("date_range_invalid")
	const clauses: string[] = []
	const params: unknown[] = []
	if (allowedDevicePubkeys) {
		clauses.push(`device_pubkey IN (${allowedDevicePubkeys.map(() => "?").join(", ")})`)
		params.push(...allowedDevicePubkeys)
	}
	if (query) {
		clauses.push(`searchable_text LIKE ? ESCAPE '\\'`)
		params.push(`%${escapeLike(query)}%`)
	}
	if (packageName) {
		clauses.push("package_name = ?")
		params.push(packageName)
	}
	if (active !== undefined) {
		clauses.push("active = ?")
		params.push(active ? 1 : 0)
	}
	if (since !== undefined) {
		clauses.push("updated_at >= ?")
		params.push(since)
	}
	if (until !== undefined) {
		clauses.push("updated_at <= ?")
		params.push(until)
	}
	const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
	return db
		.prepare(`SELECT * FROM phone_notifications ${where} ORDER BY updated_at DESC LIMIT ?`)
		.all(...params, requestedLimit) as Record<string, unknown>[]
}

export function searchPhoneNotifications(
	args: Record<string, unknown>,
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown>[] {
	return searchRows(args, db).map(publicNotification)
}

export function searchPhoneNotificationsForUser(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown>[] {
	const devices = liveNotificationDevices(userId, app)
	const requested = selectedDevice(devices, optionalDeviceId(args.device_id))
	const allowed = requested ? [requested.pubkey] : devices.map((device) => device.pubkey)
	const byKey = new Map(devices.map((device) => [device.pubkey, device]))
	return searchRows(args, db, allowed).map((row) => {
		const device = byKey.get(String(row.device_pubkey))
		if (!device) throw new Error("phone_device_not_found")
		return { ...publicNotification(row), device_id: device.id, device_label: device.label }
	})
}

export function queuePhoneNotificationAction(
	args: Record<string, unknown>,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getSessionsHandle().db,
) {
	const notificationId = requiredStringArg(args.notification_id, "notification_id")
	const devices = liveNotificationDevices(userId, app)
	let device = selectedDevice(devices, optionalDeviceId(args.device_id))
	if (!device) {
		const rows = db
			.prepare(`SELECT device_pubkey FROM phone_notifications WHERE id = ? AND active = 1`)
			.all(notificationId) as { device_pubkey: string }[]
		const candidates = devices.filter((candidate) => rows.some((row) => row.device_pubkey === candidate.pubkey))
		if (candidates.length === 0) throw new Error("notification_not_found")
		if (candidates.length > 1) throw new Error("notification_device_required")
		device = candidates[0]
	}
	const action = requiredStringArg(args.action, "action") as PhoneNotificationAction
	return queuePhoneNotificationCommand(
		{
			notificationId,
			action,
			actionId: optionalStringArg(args.action_id, "action_id"),
			inputText: optionalStringArg(args.input_text, "input_text"),
			snoozeMs: optionalFiniteNumberArg(args.snooze_ms, "snooze_ms"),
			devicePubkey: device.pubkey,
		},
		Date.now(),
		db,
	)
}

export const phoneNotificationTools: BuiltinTool[] = [
	{
		name: "phone_notification_search",
		definition: {
			type: "function",
			function: {
				name: "phone_notification_search",
				description: "",
				parameters: {
					type: "object",
					properties: {
						device_id: { type: "number", description: "" },
						query: { type: "string", description: "" },
						package_name: { type: "string", description: "" },
						active: { type: "boolean", description: "" },
						since: { type: "string", description: "" },
						until: { type: "string", description: "" },
						limit: { type: "number", description: "" },
					},
				},
			},
		},
		execute: (args) => {
			const notifications = searchPhoneNotificationsForUser(args)
			return {
				ok: true,
				text: `${notifications.length} phone notification${notifications.length === 1 ? "" : "s"} found.`,
				data: { notifications },
			}
		},
	},
	{
		name: "phone_notification_action",
		definition: {
			type: "function",
			function: {
				name: "phone_notification_action",
				description: "",
				parameters: {
					type: "object",
					properties: {
						device_id: { type: "number", description: "" },
						notification_id: { type: "string", description: "" },
						action: { type: "string", enum: ["open", "dismiss", "snooze", "invoke"], description: "" },
						action_id: { type: "string", description: "" },
						input_text: { type: "string", description: "" },
						snooze_ms: { type: "number", description: "" },
					},
					required: ["notification_id", "action"],
				},
			},
		},
		execute: (args) => {
			const command = queuePhoneNotificationAction(args)
			return {
				ok: true,
				text: "The action is waiting for confirmation on the phone.",
				data: {
					command_id: command.id,
					status: command.status,
					expires_at: command.expires_at,
				},
			}
		},
	},
	{
		name: "phone_notification_command_status",
		definition: {
			type: "function",
			function: {
				name: "phone_notification_command_status",
				description: "",
				parameters: {
					type: "object",
					properties: {
						command_id: { type: "string", description: "" },
					},
					required: ["command_id"],
				},
			},
		},
		execute: (args) => {
			const command = phoneNotificationCommandStatus(requiredStringArg(args.command_id, "command_id"))
			return command
				? { ok: true, text: `Phone notification action is ${String(command.status)}.`, data: { command } }
				: { ok: false, text: "Phone notification action was not found." }
		},
	},
]
