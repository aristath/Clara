import type { Database as DatabaseType } from "better-sqlite3"
import { getAppHandle, type AppHandle } from "$lib/server/core/app-store"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { currentUserId } from "$lib/server/core/users"
import { getAssetWithSha256 } from "$lib/server/chat/assets"
import { readWorkspaceFile } from "$lib/server/files/workspace"
import {
	phoneDeviceCommandStatus,
	queuePhoneDeviceCommand,
	type PhoneAccessibilitySelector,
	type PhoneAccessibilityStep,
	type PhoneDeviceCommand,
} from "$lib/server/phone-device/commands"
import { phoneAccessibilityAudit } from "$lib/server/phone-device/accessibility-audit"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
} from "./types"

interface DeviceArgs {
	device_id?: unknown
}

interface MessageArgs extends DeviceArgs {
	recipient?: unknown
	body?: unknown
}

interface CallArgs extends DeviceArgs {
	phone_number?: unknown
}

interface AlarmArgs extends DeviceArgs {
	hour?: unknown
	minute?: unknown
	message?: unknown
	repeat_days?: unknown
}

interface TimerArgs extends DeviceArgs {
	seconds?: unknown
	message?: unknown
}

interface FlashlightArgs extends DeviceArgs {
	enabled?: unknown
}

interface VolumeArgs extends DeviceArgs {
	stream?: unknown
	action?: unknown
	level_percent?: unknown
}

interface MediaControlArgs extends DeviceArgs {
	action?: unknown
	package_name?: unknown
}

interface DoNotDisturbArgs extends DeviceArgs {
	mode?: unknown
}

interface AppOpenArgs extends DeviceArgs {
	package_name?: unknown
}

interface SettingsOpenArgs extends DeviceArgs {
	page?: unknown
	package_name?: unknown
}

interface LinkOpenArgs extends DeviceArgs {
	url?: unknown
}

interface EmailComposeArgs extends DeviceArgs {
	to?: unknown
	cc?: unknown
	bcc?: unknown
	subject?: unknown
	body?: unknown
}

interface ContactOpenArgs extends DeviceArgs {
	contact_id?: unknown
}

interface DocumentOpenArgs extends DeviceArgs {
	source?: unknown
	path?: unknown
	asset_id?: unknown
}

interface ClipboardWriteArgs extends DeviceArgs {
	text?: unknown
	sensitive?: unknown
}

interface AccessibilityArgs extends DeviceArgs {
	user_request?: unknown
	allowed_packages?: unknown
	steps?: unknown
	risk?: unknown
}

export function optionalPhoneDeviceId(value: unknown): number | undefined {
	const parsed = optionalFiniteNumberArg(value, "device_id")
	if (parsed === undefined) return undefined
	if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error("phone_device_id_invalid")
	return parsed
}

function liveDevices(userId: string, app: AppHandle) {
	return app.listDevices(userId).filter((device) => !device.revoked)
}

export function resolvePhoneDevice(deviceId: number | undefined, userId: string, app: AppHandle) {
	const devices = liveDevices(userId, app)
	if (deviceId !== undefined) {
		const selected = devices.find((device) => device.id === deviceId)
		if (!selected) throw new Error("phone_device_not_found")
		return selected
	}
	if (devices.length === 0) throw new Error("phone_device_not_found")
	if (devices.length > 1) throw new Error("phone_device_required")
	return devices[0]
}

export function listAvailablePhoneDevices(
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
): Record<string, unknown>[] {
	return liveDevices(userId, app).map((device) => ({
		id: device.id,
		label: device.label,
		paired: true,
		last_seen: device.lastSeen,
	}))
}

function publicCommand(command: PhoneDeviceCommand, device: { id: number; label: string }): Record<string, unknown> {
	return {
		id: command.id,
		kind: command.kind,
		status: command.status,
		requested_by: command.requested_by,
		confirmation_policy: command.confirmation_policy,
		device_id: device.id,
		device_label: device.label,
		expires_at: command.expires_at,
	}
}

export function queuePhoneMessage(
	args: MessageArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "message_compose",
			recipient: optionalStringArg(args.recipient, "recipient"),
			body: optionalStringArg(args.body, "body"),
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneCall(
	args: CallArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "call_prepare", phoneNumber: requiredStringArg(args.phone_number, "phone_number") },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneCallPlace(
	args: CallArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "call_place", phoneNumber: requiredStringArg(args.phone_number, "phone_number") },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

const alarmDays = new Map([
	["sunday", 1],
	["monday", 2],
	["tuesday", 3],
	["wednesday", 4],
	["thursday", 5],
	["friday", 6],
	["saturday", 7],
])

export function queuePhoneAlarm(
	args: AlarmArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const hour = optionalFiniteNumberArg(args.hour, "hour")
	const minutes = optionalFiniteNumberArg(args.minute, "minute")
	if (hour === undefined || minutes === undefined) throw new Error("alarm_time_required")
	if (!Array.isArray(args.repeat_days ?? [])) throw new Error("alarm_days_invalid")
	const days = (args.repeat_days as unknown[] | undefined)?.map((value) => {
		const day = alarmDays.get(requiredStringArg(value, "repeat_days").trim().toLowerCase())
		if (day === undefined) throw new Error("alarm_day_invalid")
		return day
	})
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "alarm_set",
			hour,
			minutes,
			message: optionalStringArg(args.message, "message"),
			days,
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneTimer(
	args: TimerArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const seconds = optionalFiniteNumberArg(args.seconds, "seconds")
	if (seconds === undefined) throw new Error("timer_seconds_required")
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "timer_start", seconds, message: optionalStringArg(args.message, "message") },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneFlashlight(
	args: FlashlightArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	if (typeof args.enabled !== "boolean") throw new Error("flashlight_state_required")
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "flashlight_set", enabled: args.enabled },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneVolume(
	args: VolumeArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const stream = requiredStringArg(args.stream, "stream")
	const action = requiredStringArg(args.action, "action")
	const levelPercent = optionalFiniteNumberArg(args.level_percent, "level_percent")
	if (!["media", "ring", "notification", "alarm"].includes(stream)) throw new Error("volume_stream_invalid")
	if (!["set", "raise", "lower", "mute", "unmute"].includes(action)) throw new Error("volume_action_invalid")
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "volume_adjust",
			stream: stream as "media" | "ring" | "notification" | "alarm",
			action: action as "set" | "raise" | "lower" | "mute" | "unmute",
			levelPercent,
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneMediaControl(
	args: MediaControlArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const action = requiredStringArg(args.action, "action")
	if (!["play", "pause", "toggle", "next", "previous", "stop"].includes(action)) {
		throw new Error("media_action_invalid")
	}
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "media_control",
			action: action as "play" | "pause" | "toggle" | "next" | "previous" | "stop",
			packageName: optionalStringArg(args.package_name, "package_name"),
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneDoNotDisturb(
	args: DoNotDisturbArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const mode = requiredStringArg(args.mode, "mode")
	if (!["off", "priority", "alarms_only", "total_silence"].includes(mode)) throw new Error("dnd_mode_invalid")
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "dnd_set", mode: mode as "off" | "priority" | "alarms_only" | "total_silence" },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

function stringArrayArg(value: unknown, name: string): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error(`${name}_invalid`)
	return value.map((item) => requiredStringArg(item, name))
}

export function queuePhoneAppOpen(
	args: AppOpenArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "app_open", packageName: requiredStringArg(args.package_name, "package_name") },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneSettingsOpen(
	args: SettingsOpenArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const page = requiredStringArg(args.page, "page")
	const allowed = [
		"general",
		"wifi",
		"bluetooth",
		"location",
		"display",
		"sound",
		"notifications",
		"battery_saver",
		"privacy",
		"accessibility",
		"default_apps",
		"app_details",
		"app_notifications",
	] as const
	if (!allowed.includes(page as (typeof allowed)[number])) throw new Error("settings_page_invalid")
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "settings_open",
			page: page as (typeof allowed)[number],
			packageName: optionalStringArg(args.package_name, "package_name"),
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneLinkOpen(
	args: LinkOpenArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "link_open", url: requiredStringArg(args.url, "url") },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneEmailCompose(
	args: EmailComposeArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "email_compose",
			to: stringArrayArg(args.to, "to"),
			cc: stringArrayArg(args.cc, "cc"),
			bcc: stringArrayArg(args.bcc, "bcc"),
			subject: optionalStringArg(args.subject, "subject"),
			body: optionalStringArg(args.body, "body"),
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneContactOpen(
	args: ContactOpenArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "contact_open", contactId: requiredStringArg(args.contact_id, "contact_id") },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export interface PhoneDocumentLookup {
	workspace: (path: string) => Promise<{ path: string; sha256?: string } | null>
	asset: (id: string) => { id: string; sha256: string } | null
}

const phoneDocumentLookup: PhoneDocumentLookup = {
	workspace: async (path) => {
		const file = await readWorkspaceFile(path, { maxBytes: 1 })
		return { path: file.path }
	},
	asset: (id) => {
		const asset = getAssetWithSha256(id)
		return asset ? { id: asset.id, sha256: asset.sha256 } : null
	},
}

export async function queuePhoneDocumentOpen(
	args: DocumentOpenArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
	lookup: PhoneDocumentLookup = phoneDocumentLookup,
): Promise<Record<string, unknown>> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const source = requiredStringArg(args.source, "source")
	if (source === "workspace") {
		if (args.asset_id !== undefined) throw new Error("document_asset_id_unexpected")
		const requestedPath = requiredStringArg(args.path, "path")
		const file = await lookup.workspace(requestedPath).catch(() => null)
		if (!file) throw new Error("document_not_found")
		const command = queuePhoneDeviceCommand(
			device.pubkey,
			{ kind: "document_open", source, path: file.path, expectedSha256: file.sha256 },
			Date.now(),
			db,
			`user:${userId}:assistant`,
		)
		return publicCommand(command, device)
	}
	if (source === "asset") {
		if (args.path !== undefined) throw new Error("document_path_unexpected")
		const requestedId = requiredStringArg(args.asset_id, "asset_id")
		const asset = lookup.asset(requestedId)
		if (!asset) throw new Error("document_not_found")
		const command = queuePhoneDeviceCommand(
			device.pubkey,
			{ kind: "document_open", source, assetId: asset.id, expectedSha256: asset.sha256 },
			Date.now(),
			db,
			`user:${userId}:assistant`,
		)
		return publicCommand(command, device)
	}
	throw new Error("document_source_invalid")
}

export function queuePhoneClipboardRead(
	args: DeviceArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "clipboard_read" },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

export function queuePhoneClipboardWrite(
	args: ClipboardWriteArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "clipboard_write",
			text: requiredStringArg(args.text, "text"),
			sensitive: optionalBooleanArg(args.sensitive, "sensitive"),
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

function accessibilitySelectorArg(value: unknown): PhoneAccessibilitySelector | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "object" || Array.isArray(value)) throw new Error("accessibility_selector_invalid")
	const selector = value as Record<string, unknown>
	return {
		viewId: optionalStringArg(selector.view_id, "view_id"),
		text: optionalStringArg(selector.text, "text"),
		contentDescription: optionalStringArg(selector.content_description, "content_description"),
		className: optionalStringArg(selector.class_name, "class_name"),
	}
}

function accessibilityStepArg(value: unknown): PhoneAccessibilityStep {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("accessibility_step_invalid")
	const step = value as Record<string, unknown>
	const id = requiredStringArg(step.id, "id")
	const action = requiredStringArg(step.action, "action")
	const packageName = requiredStringArg(step.package_name, "package_name")
	if (action === "launch") return { id, action, packageName }
	if (action === "click" || action === "long_click") {
		const risk = optionalStringArg(step.risk, "risk")
		if (risk !== undefined && risk !== "ordinary" && risk !== "sensitive")
			throw new Error("accessibility_risk_invalid")
		return { id, action, packageName, selector: accessibilitySelectorArg(step.selector) ?? {}, risk }
	}
	if (action === "set_text") {
		const risk = optionalStringArg(step.risk, "risk")
		if (risk !== undefined && risk !== "ordinary" && risk !== "sensitive")
			throw new Error("accessibility_risk_invalid")
		return {
			id,
			action,
			packageName,
			selector: accessibilitySelectorArg(step.selector) ?? {},
			text: requiredStringArg(step.text, "text"),
			risk,
		}
	}
	if (action === "scroll") {
		const direction = requiredStringArg(step.direction, "direction")
		if (!["up", "down", "left", "right", "forward", "backward"].includes(direction)) {
			throw new Error("accessibility_scroll_direction_invalid")
		}
		return {
			id,
			action,
			packageName,
			selector: accessibilitySelectorArg(step.selector),
			direction: direction as Extract<PhoneAccessibilityStep, { action: "scroll" }>["direction"],
		}
	}
	if (action === "gesture") {
		const gesture = requiredStringArg(step.gesture, "gesture")
		if (!["tap", "swipe_up", "swipe_down", "swipe_left", "swipe_right"].includes(gesture)) {
			throw new Error("accessibility_gesture_invalid")
		}
		const duration = optionalFiniteNumberArg(step.duration_ms, "duration_ms")
		const risk = optionalStringArg(step.risk, "risk")
		if (risk !== undefined && risk !== "ordinary" && risk !== "sensitive") {
			throw new Error("accessibility_risk_invalid")
		}
		return {
			id,
			action,
			packageName,
			selector: accessibilitySelectorArg(step.selector) ?? {},
			gesture: gesture as Extract<PhoneAccessibilityStep, { action: "gesture" }>["gesture"],
			...(duration === undefined ? {} : { durationMs: duration }),
			risk,
		}
	}
	if (action === "global_action") {
		const globalAction = requiredStringArg(step.global_action, "global_action")
		if (!["back", "home", "recents", "notifications", "quick_settings"].includes(globalAction)) {
			throw new Error("accessibility_global_action_invalid")
		}
		return {
			id,
			action,
			packageName,
			globalAction: globalAction as Extract<PhoneAccessibilityStep, { action: "global_action" }>["globalAction"],
		}
	}
	if (action === "wait") {
		const timeout = optionalFiniteNumberArg(step.timeout_ms, "timeout_ms")
		return {
			id,
			action,
			packageName,
			selector: accessibilitySelectorArg(step.selector) ?? {},
			...(timeout === undefined ? {} : { timeoutMs: timeout }),
		}
	}
	throw new Error("accessibility_action_invalid")
}

export function queuePhoneAccessibilityWorkflow(
	args: AccessibilityArgs,
	userId = currentUserId(),
	app: AppHandle = getAppHandle(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalPhoneDeviceId(args.device_id), userId, app)
	if (!Array.isArray(args.allowed_packages)) throw new Error("accessibility_packages_invalid")
	if (!Array.isArray(args.steps)) throw new Error("accessibility_steps_invalid")
	const risk = optionalStringArg(args.risk, "risk")
	if (risk !== undefined && risk !== "ordinary" && risk !== "sensitive") throw new Error("accessibility_risk_invalid")
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{
			kind: "accessibility_workflow",
			userRequest: requiredStringArg(args.user_request, "user_request"),
			allowedPackages: args.allowed_packages.map((value) => requiredStringArg(value, "allowed_packages")),
			steps: args.steps.map(accessibilityStepArg),
			risk,
		},
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

const deviceIdProperty = {
	type: "number",
	description: "Optional paired Android device ID. Required when more than one active phone is paired.",
} as const

export const phoneDeviceTools: BuiltinTool[] = [
	{
		name: "phone_device_list",
		definition: {
			type: "function",
			function: {
				name: "phone_device_list",
				description:
					"List the user's active paired Android phones that can receive locally confirmed messaging and call handoffs.",
				parameters: { type: "object", properties: {} },
			},
		},
		execute: () => {
			const devices = listAvailablePhoneDevices()
			return {
				ok: true,
				text: `${devices.length} paired Android device${devices.length === 1 ? "" : "s"} available.`,
				data: { devices },
			}
		},
	},
	{
		name: "phone_message_compose",
		definition: {
			type: "function",
			function: {
				name: "phone_message_compose",
				description:
					"Ask an Android phone to open the user's chosen messaging app with a validated phone number and optional draft. The phone always asks for local confirmation; Clara does not send the message itself or claim SMS history.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						recipient: {
							type: "string",
							description:
								"Optional phone number for the conversation. Contact-name resolution is not implicit.",
						},
						body: { type: "string", description: "Optional message draft, up to 4,000 characters." },
					},
				},
			},
		},
		execute: (args) => {
			const command = queuePhoneMessage(args)
			return {
				ok: true,
				text: "The message composer request is waiting for confirmation on the phone.",
				data: { command },
			}
		},
	},
	{
		name: "phone_call_prepare",
		definition: {
			type: "function",
			function: {
				name: "phone_call_prepare",
				description:
					"Ask an Android phone to open the system dialer with a validated phone number. The phone always asks for local confirmation, and the user remains in control of placing the call.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						phone_number: {
							type: "string",
							description: "Phone number to prepare in the system dialer; URI schemes are not accepted.",
						},
					},
					required: ["phone_number"],
				},
			},
		},
		execute: (args) => {
			const command = queuePhoneCall(args)
			return {
				ok: true,
				text: "The call request is waiting for confirmation on the phone.",
				data: { command },
			}
		},
	},
	{
		name: "phone_call_place",
		definition: {
			type: "function",
			function: {
				name: "phone_call_place",
				description:
					"Ask Android to place a call to an exact validated phone number after a dedicated on-phone review, strong biometric authentication, and Android's runtime call permission. If only a contact name is known, use phone_contact_resolve first and never guess among ambiguous matches. Clara does not become the dialer or access call history.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						phone_number: {
							type: "string",
							description: "Exact phone number to call; contact names and URI schemes are not accepted.",
						},
					},
					required: ["phone_number"],
				},
			},
		},
		execute: (args) => {
			const command = queuePhoneCallPlace(args)
			return {
				ok: true,
				text: "The direct call request is waiting for biometric confirmation on the phone.",
				data: { command },
			}
		},
	},
	{
		name: "phone_alarm_set",
		definition: {
			type: "function",
			function: {
				name: "phone_alarm_set",
				description:
					"Ask a paired Android phone to set an alarm in its chosen clock app. The time is interpreted in the phone's local time zone. Android shows Clara's exact request for local confirmation before the clock app is allowed to create it.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						hour: { type: "number", description: "Local 24-hour clock hour from 0 through 23." },
						minute: { type: "number", description: "Minute from 0 through 59." },
						message: { type: "string", description: "Optional alarm label, up to 200 characters." },
						repeat_days: {
							type: "array",
							description:
								"Optional distinct weekdays. Omit for a one-time alarm at the next occurrence.",
							items: {
								type: "string",
								enum: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
							},
						},
					},
					required: ["hour", "minute"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The alarm is waiting for confirmation on the phone.",
			data: { command: queuePhoneAlarm(args) },
		}),
	},
	{
		name: "phone_timer_start",
		definition: {
			type: "function",
			function: {
				name: "phone_timer_start",
				description:
					"Ask a paired Android phone to start a countdown in its chosen clock app. Android shows Clara's exact request for local confirmation before the timer starts.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						seconds: {
							type: "number",
							description: "Whole timer length in seconds, from 1 through 86400.",
						},
						message: { type: "string", description: "Optional timer label, up to 200 characters." },
					},
					required: ["seconds"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The timer is waiting for confirmation on the phone.",
			data: { command: queuePhoneTimer(args) },
		}),
	},
	{
		name: "phone_flashlight_set",
		definition: {
			type: "function",
			function: {
				name: "phone_flashlight_set",
				description:
					"Ask a paired Android phone to turn its flashlight on or off. The phone shows the exact state and requires local confirmation before changing it.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						enabled: {
							type: "boolean",
							description: "True to turn the flashlight on; false to turn it off.",
						},
					},
					required: ["enabled"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The flashlight change is waiting for confirmation on the phone.",
			data: { command: queuePhoneFlashlight(args) },
		}),
	},
	{
		name: "phone_volume_adjust",
		definition: {
			type: "function",
			function: {
				name: "phone_volume_adjust",
				description:
					"Ask a paired Android phone to set, raise, lower, mute, or unmute one audio stream. The phone shows the exact request and requires local confirmation.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						stream: {
							type: "string",
							enum: ["media", "ring", "notification", "alarm"],
							description: "The independent Android audio stream to change.",
						},
						action: {
							type: "string",
							enum: ["set", "raise", "lower", "mute", "unmute"],
							description: "Set an exact percentage, move one step, mute, or unmute.",
						},
						level_percent: {
							type: "number",
							description: "Required only for set: a whole percentage from 0 through 100.",
						},
					},
					required: ["stream", "action"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The volume change is waiting for confirmation on the phone.",
			data: { command: queuePhoneVolume(args) },
		}),
	},
	{
		name: "phone_media_control",
		definition: {
			type: "function",
			function: {
				name: "phone_media_control",
				description:
					"Ask a paired Android phone to control an active media session. The phone requires notification access and local confirmation; omit package_name to target Android's highest-priority active session.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						action: {
							type: "string",
							enum: ["play", "pause", "toggle", "next", "previous", "stop"],
							description: "The exact media transport action to request.",
						},
						package_name: {
							type: "string",
							description: "Optional exact Android package owning the intended active media session.",
						},
					},
					required: ["action"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The media action is waiting for confirmation on the phone.",
			data: { command: queuePhoneMediaControl(args) },
		}),
	},
	{
		name: "phone_dnd_set",
		definition: {
			type: "function",
			function: {
				name: "phone_dnd_set",
				description:
					"Ask a paired Android phone to change Clara's Do Not Disturb rule. Android notification-policy access and local confirmation are both required.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						mode: {
							type: "string",
							enum: ["off", "priority", "alarms_only", "total_silence"],
							description:
								"Turn Clara's DND rule off, or allow priority only, alarms only, or no interruptions.",
						},
					},
					required: ["mode"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The Do Not Disturb change is waiting for confirmation on the phone.",
			data: { command: queuePhoneDoNotDisturb(args) },
		}),
	},
	{
		name: "phone_app_open",
		definition: {
			type: "function",
			function: {
				name: "phone_app_open",
				description:
					"Ask a paired Android phone to open an installed application's front door by exact package name. The phone shows the package and requires local confirmation.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						package_name: {
							type: "string",
							description: "Exact Android application package, such as com.example.app.",
						},
					},
					required: ["package_name"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Opening the application is waiting for confirmation on the phone.",
			data: { command: queuePhoneAppOpen(args) },
		}),
	},
	{
		name: "phone_settings_open",
		definition: {
			type: "function",
			function: {
				name: "phone_settings_open",
				description:
					"Ask a paired Android phone to open a specific standard system settings page. app_details and app_notifications require an exact package_name; other pages reject one. Local confirmation is always required.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						page: {
							type: "string",
							description: "The exact supported Android settings destination.",
							enum: [
								"general",
								"wifi",
								"bluetooth",
								"location",
								"display",
								"sound",
								"notifications",
								"battery_saver",
								"privacy",
								"accessibility",
								"default_apps",
								"app_details",
								"app_notifications",
							],
						},
						package_name: {
							type: "string",
							description: "Required only for per-application details or notification settings.",
						},
					},
					required: ["page"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Opening Android settings is waiting for confirmation on the phone.",
			data: { command: queuePhoneSettingsOpen(args) },
		}),
	},
	{
		name: "phone_link_open",
		definition: {
			type: "function",
			function: {
				name: "phone_link_open",
				description:
					"Ask a paired Android phone to open an explicit HTTP or HTTPS link in the user's chosen browser. Embedded credentials and non-web schemes are rejected, and the complete destination is shown for local confirmation.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						url: { type: "string", description: "Complete HTTP or HTTPS URL, up to 2,048 characters." },
					},
					required: ["url"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Opening the link is waiting for confirmation on the phone.",
			data: { command: queuePhoneLinkOpen(args) },
		}),
	},
	{
		name: "phone_email_compose",
		definition: {
			type: "function",
			function: {
				name: "phone_email_compose",
				description:
					"Ask a paired Android phone to open its chosen email application with a bounded draft. Clara never sends the message; recipients and draft remain editable and local confirmation is required.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						to: { type: "array", items: { type: "string" }, description: "Primary email recipients." },
						cc: { type: "array", items: { type: "string" }, description: "Carbon-copy recipients." },
						bcc: { type: "array", items: { type: "string" }, description: "Blind-carbon-copy recipients." },
						subject: { type: "string", description: "Optional subject, up to 500 characters." },
						body: { type: "string", description: "Optional plain-text body, up to 10,000 characters." },
					},
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "The email draft is waiting for confirmation on the phone.",
			data: { command: queuePhoneEmailCompose(args) },
		}),
	},
	{
		name: "phone_contact_open",
		definition: {
			type: "function",
			function: {
				name: "phone_contact_open",
				description:
					"Ask a paired Android phone to open one previously synchronized Android contact. Use the stable contact_id returned by phone_contact_search or phone_contact_resolve; local confirmation is required.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						contact_id: { type: "string", description: "Stable Clara phone-contact UUID." },
					},
					required: ["contact_id"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Opening the contact is waiting for confirmation on the phone.",
			data: { command: queuePhoneContactOpen(args) },
		}),
	},
	{
		name: "phone_document_open",
		definition: {
			type: "function",
			function: {
				name: "phone_document_open",
				description:
					"Ask a paired Android phone to securely download and open an existing Clara workspace file or immutable asset. Core validates the exact source first; Android verifies the streamed checksum, shows the resulting name, type, and size, and requires a second explicit local action before granting a viewer temporary read-only access.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						source: {
							type: "string",
							enum: ["workspace", "asset"],
							description:
								"Whether the document is a Clara workspace file or an immutable uploaded asset.",
						},
						path: {
							type: "string",
							description: "Exact relative workspace path. Required only when source is workspace.",
						},
						asset_id: {
							type: "string",
							description: "Exact Clara asset ID. Required only when source is asset.",
						},
					},
					required: ["source"],
				},
			},
		},
		execute: async (args) => ({
			ok: true,
			text: "The verified document download and open review is waiting on the phone.",
			data: { command: await queuePhoneDocumentOpen(args) },
		}),
	},
	{
		name: "phone_clipboard_read",
		definition: {
			type: "function",
			function: {
				name: "phone_clipboard_read",
				description:
					"Ask the user to review the phone's current text clipboard in a visible Clara screen and explicitly share it. Android never reads the clipboard in the background, and no content reaches Core until the user confirms sharing.",
				parameters: {
					type: "object",
					properties: { device_id: deviceIdProperty },
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Clipboard review is waiting for confirmation on the phone.",
			data: { command: queuePhoneClipboardRead(args) },
		}),
	},
	{
		name: "phone_clipboard_write",
		definition: {
			type: "function",
			function: {
				name: "phone_clipboard_write",
				description:
					"Ask the user to review exact bounded text and copy it to the Android clipboard. The phone changes the clipboard only after explicit local confirmation and can mark the clip sensitive.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						text: { type: "string", description: "Exact text to copy, up to 32,768 characters." },
						sensitive: {
							type: "boolean",
							description:
								"Mark passwords, tokens, private identifiers, and other confidential text as sensitive.",
						},
					},
					required: ["text"],
				},
			},
		},
		execute: (args) => ({
			ok: true,
			text: "Copying text is waiting for confirmation on the phone.",
			data: { command: queuePhoneClipboardWrite(args) },
		}),
	},
	{
		name: "phone_accessibility_run",
		definition: {
			type: "function",
			function: {
				name: "phone_accessibility_run",
				description:
					"Ask a paired Android phone to perform a bounded accessibility workflow that the user directly requested. The phone must have device control enabled, every target app must be locally allowed, exact selectors must match uniquely, unexpected screens stop the run, and the phone always presents local review. Mark any send, publish, purchase, transfer, delete, account, security, or legal action sensitive so Android requires biometric confirmation; the phone may independently elevate risk but never downgrade it.",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						user_request: {
							type: "string",
							description:
								"The user's direct request, shown verbatim in the phone review and audit trail.",
						},
						allowed_packages: {
							type: "array",
							description: "One to eight exact Android package names the reviewed workflow may enter.",
							items: { type: "string" },
						},
						risk: {
							type: "string",
							enum: ["ordinary", "sensitive"],
							description: "Sensitive forces biometric confirmation for the complete run.",
						},
						steps: {
							type: "array",
							description:
								"One to 32 ordered, bounded steps. Each step uses id, action, and package_name; node actions use an exact selector object with view_id, text, content_description, or class_name.",
							items: {
								type: "object",
								properties: {
									id: { type: "string", description: "Stable unique step ID." },
									action: {
										type: "string",
										enum: [
											"launch",
											"click",
											"long_click",
											"set_text",
											"scroll",
											"gesture",
											"global_action",
											"wait",
										],
										description:
											"The single bounded Android accessibility operation for this step.",
									},
									package_name: {
										type: "string",
										description:
											"The exact foreground package required before this step may execute.",
									},
									selector: {
										type: "object",
										description:
											"Exact node identity; class_name may refine but cannot identify a node alone.",
										properties: {
											view_id: {
												type: "string",
												description: "Fully qualified package:id/name resource ID.",
											},
											text: { type: "string", description: "Exact visible node text." },
											content_description: {
												type: "string",
												description: "Exact accessibility description.",
											},
											class_name: {
												type: "string",
												description: "Optional exact Android node class.",
											},
										},
									},
									text: { type: "string", description: "Bounded text for set_text." },
									direction: {
										type: "string",
										enum: ["up", "down", "left", "right", "forward", "backward"],
										description: "Direction for scroll.",
									},
									gesture: {
										type: "string",
										enum: ["tap", "swipe_up", "swipe_down", "swipe_left", "swipe_right"],
										description: "Bounded gesture inside the uniquely matched control.",
									},
									duration_ms: {
										type: "number",
										description: "Gesture duration from 100 to 1000 milliseconds.",
									},
									global_action: {
										type: "string",
										enum: ["back", "home", "recents", "notifications", "quick_settings"],
										description: "Supported Android system action for global_action.",
									},
									timeout_ms: {
										type: "number",
										description: "Wait timeout from 250 to 10000 milliseconds.",
									},
									risk: {
										type: "string",
										enum: ["ordinary", "sensitive"],
										description:
											"Sensitive elevates the complete workflow to biometric confirmation.",
									},
								},
								required: ["id", "action", "package_name"],
							},
						},
					},
					required: ["user_request", "allowed_packages", "steps"],
				},
			},
		},
		execute: (args) => {
			const command = queuePhoneAccessibilityWorkflow(args)
			return {
				ok: true,
				text: "The device-control workflow is waiting for local review on the phone.",
				data: { command },
			}
		},
	},
	{
		name: "phone_device_command_status",
		definition: {
			type: "function",
			function: {
				name: "phone_device_command_status",
				description:
					"Check whether a locally reviewed Android handoff or device-control workflow is pending, executed, denied, expired, or failed.",
				parameters: {
					type: "object",
					properties: {
						command_id: { type: "string", description: "Handoff command ID returned by the request tool." },
					},
					required: ["command_id"],
				},
			},
		},
		execute: (args) => {
			const command = phoneDeviceCommandStatus(requiredStringArg(args.command_id, "command_id"))
			if (command?.kind === "accessibility_workflow") {
				command.audit = phoneAccessibilityAudit(String(command.id))
			}
			return command
				? { ok: true, text: `Phone handoff is ${String(command.status)}.`, data: { command } }
				: { ok: false, text: "Phone handoff was not found." }
		},
	},
]
