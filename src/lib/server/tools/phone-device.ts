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
	db: DatabaseType = getSessionsHandle().db,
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
	db: DatabaseType = getSessionsHandle().db,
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
		name: "phone_device_command_status",
		definition: {
			type: "function",
			function: {
				name: "phone_device_command_status",
				description:
					"Check whether a locally confirmed Android message or call handoff is pending, executed, denied, expired, or failed.",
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
			return command
				? { ok: true, text: `Phone handoff is ${String(command.status)}.`, data: { command } }
				: { ok: false, text: "Phone handoff was not found." }
		},
	},
]
