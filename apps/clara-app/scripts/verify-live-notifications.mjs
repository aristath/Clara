#!/usr/bin/env node

import { findPairedPhone } from "./paired-phone.mjs"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { notificationRecords, notificationAcceptanceMarkdown } from "./notification-acceptance.mjs"
import { homedir } from "node:os"
import { join } from "node:path"

const label = requiredEnv("CLARA_NOTIFICATION_DEVICE_LABEL", /^[^\r\n]{1,200}$/)
const user = requiredEnv("CLARA_NOTIFICATION_USER", /^[a-zA-Z0-9_-]+$/)
const startedAt = Number(requiredEnv("CLARA_NOTIFICATION_STARTED_AT", /^[0-9]+$/))
const fixturePackage = "clara.release.smoke"
const claraDir = join(homedir(), ".clara")

let pubkey = null
await waitUntil(
	() => {
		pubkey = findPairedPhone(claraDir, label, user, startedAt) ?? null
		return typeof pubkey === "string" && pubkey.length > 0
	},
	180_000,
	"The live notification phone did not pair in time",
)

const root = join(claraDir, "users", user, "phone-notifications")
const rows = (kind) => notificationRecords(root, pubkey, kind)
const eventRows = (key) =>
	rows("events")
		.filter((row) => row.record_key === key)
		.sort((a, b) => a.occurred_at - b.occurred_at || a.event_id - b.event_id)
const token = JSON.parse(readFileSync(join(claraDir, "shared/service-auth.json"), "utf8")).token
async function request(path, method = "GET", body) {
	const response = await fetch(new URL(path, "http://127.0.0.1:3000"), {
		method,
		headers: {
			"x-clara-service-token": token,
			"x-clara-service-user": user,
			"content-type": "application/json",
			"X-Clara-Run-Receipt": "1",
		},
		...(body ? { body: JSON.stringify(body) } : {}),
		signal: AbortSignal.timeout(30000),
	})
	if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`)
	return response
}
let playbookId = null

try {
	let notification = null
	await waitUntil(
		() => {
			notification =
				rows("items")
					.filter((row) => row.package_name === fixturePackage)
					.sort((a, b) => b.updated_at - a.updated_at)
					.find(
						(row) => row.active === 1 && JSON.parse(row.payload_json).text === "live-notification-updated",
					) ?? null
			return notification !== null
		},
		240_000,
		"Core did not receive the updated external notification through Clara",
	)
	let initialTypes = []
	await waitUntil(
		() => {
			initialTypes = eventRows(notification.record_key).map((event) => event.event_type)
			return initialTypes.includes("posted") && initialTypes.includes("updated")
		},
		10000,
		"Core did not commit the initial notification lifecycle",
	)
	assertSubsequence(initialTypes, ["posted", "updated"])

	const now = Date.now()
	const devices = await (await request("/api/pipe/devices")).json(),
		device = devices.devices.find((device) => device.pubkey === pubkey && device.user === user && !device.revoked)
	if (!device) throw new Error("The paired notification device is unavailable")
	const created = await (
		await request("/api/playbooks", "POST", { name: `Notification acceptance ${randomUUID()}` })
	).json()
	playbookId = created.id
	await request(`/api/playbooks/${playbookId}`, "PUT", {
		markdown: notificationAcceptanceMarkdown(playbookId, device.id, notification.id),
	})
	// Existing Core execution owns the file mutation and applies normal permissions/confirmation.
	await request(`/api/playbooks/${playbookId}/run`, "POST", {})
	let commandId = null
	await waitUntil(
		() => {
			const queued = rows("commands").find(
				(row) =>
					row.notification_id === notification.id &&
					row.action_type === "invoke" &&
					row.action_id === "0" &&
					row.input_text === "Approved by Clara" &&
					row.created_at >= now,
			)
			commandId = queued?.id ?? null
			return commandId !== null
		},
		240000,
		"Core did not queue the notification reply through its normal tool pipeline",
	)
	let command = null
	await waitUntil(
		() => {
			command = rows("commands").find((row) => row.id === commandId) ?? null
			return command !== null && command.status !== "pending_confirmation"
		},
		240_000,
		"The confirmed notification reply did not return through Clara",
	)
	if (command?.status !== "executed" || command.completed_by !== "android_device") {
		throw new Error(
			`The notification reply ended as ${command?.status ?? "missing"}: ${command?.result_json ?? "no result"}`,
		)
	}
	const result = JSON.parse(command.result_json ?? "{}")
	if (result.status !== "executed" || result.message != null) {
		throw new Error("Android returned the wrong notification action result")
	}

	let finalTypes = []
	await waitUntil(
		() => {
			const current = rows("items").find((row) => row.record_key === notification.record_key)
			finalTypes = eventRows(notification.record_key).map((event) => event.event_type)
			return current?.active === 0 && finalTypes.includes("removed")
		},
		120_000,
		"Core did not retain the notification removal lifecycle",
	)
	assertSubsequence(finalTypes, ["posted", "updated", "removed"])

	console.log(
		JSON.stringify({
			commandId,
			events: finalTypes,
			packageName: fixturePackage,
			status: command.status,
		}),
	)
} finally {
	if (playbookId) await cleanupAcceptance(playbookId)
}

async function cleanupAcceptance(playbookId) {
	// Cancel only this fixture's run if it is still waiting, then remove its definition.
	const stop = await fetch(new URL(`/api/playbooks/${playbookId}/run`, "http://127.0.0.1:3000"), {
		method: "DELETE",
		headers: { "x-clara-service-token": token, "x-clara-service-user": user },
		signal: AbortSignal.timeout(10000),
	})
	if (!stop.ok && stop.status !== 404) throw new Error(`Acceptance run cleanup: HTTP ${stop.status}`)
	await waitUntil(
		async () => {
			const response = await fetch(new URL(`/api/playbooks/${playbookId}`, "http://127.0.0.1:3000"), {
				method: "DELETE",
				headers: { "x-clara-service-token": token, "x-clara-service-user": user },
				signal: AbortSignal.timeout(10000),
			})
			if (response.status === 409) return false
			if (!response.ok && response.status !== 404)
				throw new Error(`Acceptance definition cleanup: HTTP ${response.status}`)
			return true
		},
		10000,
		"Acceptance playbook cleanup did not complete",
	)
}

function assertSubsequence(actual, expected) {
	let index = 0
	for (const value of actual) if (value === expected[index]) index += 1
	if (index !== expected.length) throw new Error(`Notification lifecycle is incomplete: ${actual.join(",")}`)
}

async function waitUntil(predicate, timeoutMs, message) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (await predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 250))
	}
	throw new Error(message)
}

function requiredEnv(name, pattern) {
	const value = process.env[name]?.trim() ?? ""
	if (!pattern.test(value)) throw new Error(`${name} is missing or invalid`)
	return value
}
