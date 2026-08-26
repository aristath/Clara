import { getSessionsHandle } from "$lib/server/core/user-db"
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

export function searchPhoneNotifications(
	args: Record<string, unknown>,
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown>[] {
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
	const rows = db
		.prepare(`SELECT * FROM phone_notifications ${where} ORDER BY updated_at DESC LIMIT ?`)
		.all(...params, requestedLimit) as Record<string, unknown>[]
	return rows.map(publicNotification)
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
			const notifications = searchPhoneNotifications(args)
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
			const action = requiredStringArg(args.action, "action") as PhoneNotificationAction
			const command = queuePhoneNotificationCommand({
				notificationId: requiredStringArg(args.notification_id, "notification_id"),
				action,
				actionId: optionalStringArg(args.action_id, "action_id"),
				inputText: optionalStringArg(args.input_text, "input_text"),
				snoozeMs: optionalFiniteNumberArg(args.snooze_ms, "snooze_ms"),
			})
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
