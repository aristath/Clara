import type { Database as DatabaseType } from "better-sqlite3"
import { getAppHandle, type AppHandle } from "$lib/server/core/app-db"
import { getSessionsHandle } from "$lib/server/core/user-db"
import { currentUserId } from "$lib/server/core/users"
import {
	phoneDeviceCommandStatus,
	queuePhoneDeviceCommand,
	type PhoneDeviceCommand,
} from "$lib/server/phone-device/commands"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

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

function optionalDeviceId(value: unknown): number | undefined {
	const parsed = optionalFiniteNumberArg(value, "device_id")
	if (parsed === undefined) return undefined
	if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error("phone_device_id_invalid")
	return parsed
}

function liveDevices(userId: string, app: AppHandle) {
	return app.listDevices(userId).filter((device) => !device.revoked)
}

function resolvePhoneDevice(deviceId: number | undefined, userId: string, app: AppHandle) {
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
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalDeviceId(args.device_id), userId, app)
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
	db: DatabaseType = getSessionsHandle().db,
): Record<string, unknown> {
	const device = resolvePhoneDevice(optionalDeviceId(args.device_id), userId, app)
	const command = queuePhoneDeviceCommand(
		device.pubkey,
		{ kind: "call_prepare", phoneNumber: requiredStringArg(args.phone_number, "phone_number") },
		Date.now(),
		db,
		`user:${userId}:assistant`,
	)
	return publicCommand(command, device)
}

const deviceIdProperty = { type: "number", description: "" } as const

export const phoneDeviceTools: BuiltinTool[] = [
	{
		name: "phone_device_list",
		definition: {
			type: "function",
			function: {
				name: "phone_device_list",
				description: "",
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
				description: "",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						recipient: { type: "string", description: "" },
						body: { type: "string", description: "" },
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
				description: "",
				parameters: {
					type: "object",
					properties: {
						device_id: deviceIdProperty,
						phone_number: { type: "string", description: "" },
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
		name: "phone_device_command_status",
		definition: {
			type: "function",
			function: {
				name: "phone_device_command_status",
				description: "",
				parameters: {
					type: "object",
					properties: { command_id: { type: "string", description: "" } },
					required: ["command_id"],
				},
			},
		},
		execute: (args) => {
			const command = phoneDeviceCommandStatus(requiredStringArg(args.command_id, "command_id"))
			return command
				? { ok: true, text: `Phone handoff is ${String(command.status)}.`, data: { command } }
				: { ok: false, text: "Phone handoff was not found." }
		},
	},
]
