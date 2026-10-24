/**
 * Pipe paired-device store (M3). The registry is the box's record of which
 * devices may talk to the pipe: each device's Ed25519 pubkey (its identity),
 * the user it is bound to (verified by PIN at pairing), and the loopback
 * token minted at pairing (scoped to that user for core calls).
 *
 * Lost phone = credential compromise → revocation is first-class here
 * (single device or all), viewable from the web Connect screen.
 */

import { randomBytes } from "node:crypto"
import type { SecurityFiles, DeviceRecord } from "../core/security-records"

export interface PairedDevice {
	id: number
	pubkey: string
	label: string
	user: string
	lastEndpoint: string | null
	createdAt: number
	lastSeen: number | null
	revoked: boolean
}

export type PairedDeviceRow = DeviceRecord

export function toPairedDevice(row: PairedDeviceRow): PairedDevice {
	return {
		id: row.id,
		pubkey: row.pubkey,
		label: row.label,
		user: row.user,
		lastEndpoint: row.last_endpoint,
		createdAt: row.created_at,
		lastSeen: row.last_seen,
		revoked: row.revoked === 1,
	}
}

export function buildPairedDevicesStore(files: SecurityFiles) {
	return {
		findDeviceByPubkey(pubkey: string): PairedDevice | null {
			const row = files.readDevices().devices.find((device) => device.pubkey === pubkey && device.revoked === 0)
			return row ? toPairedDevice(row) : null
		},
		findDeviceByToken(token: string): PairedDevice | null {
			const row = files.readDevices().devices.find((device) => device.token === token && device.revoked === 0)
			return row ? toPairedDevice(row) : null
		},
		registerDevice(pubkey: string, label: string, user: string): number | null {
			let id: number | null = null
			files.updateDevices((record) => {
				// Re-pairing must explicitly replace credentials on the existing row.
				if (record.devices.some((device) => device.pubkey === pubkey)) return
				id = record.nextId++
				record.devices.push({
					id,
					pubkey,
					label,
					user,
					token: randomBytes(32).toString("base64url"),
					last_endpoint: null,
					created_at: Date.now(),
					last_seen: null,
					revoked: 0,
				})
			})
			return id
		},
		repairDevice(pubkey: string, label: string, user: string): boolean {
			let found = false
			files.updateDevices((record) => {
				const device = record.devices.find((device) => device.pubkey === pubkey)
				if (!device) return
				Object.assign(device, { revoked: 0, label, user, token: randomBytes(32).toString("base64url") })
				found = true
			})
			return found
		},
		listDevices(user?: string): PairedDevice[] {
			return files
				.readDevices()
				.devices.filter((device) => !user || device.user === user)
				.sort((a, b) => a.created_at - b.created_at || a.id - b.id)
				.map(toPairedDevice)
		},
		/** Server-only signing secret; never serialize this into an API response. */
		deviceSessionSecret(id: number): string | null {
			const device = files.readDevices().devices.find((device) => device.id === id && device.revoked === 0)
			return device?.token ?? null
		},
		getDevice(id: number): PairedDevice | null {
			const device = files.readDevices().devices.find((device) => device.id === id)
			return device ? toPairedDevice(device) : null
		},
		revokeDevice(id: number): boolean {
			let found = false
			files.updateDevices((record) => {
				const device = record.devices.find((device) => device.id === id)
				if (device) {
					device.revoked = 1
					found = true
				}
			})
			return found
		},
		revokeDeviceByPubkey(pubkey: string): boolean {
			let found = false
			files.updateDevices((record) => {
				const device = record.devices.find((device) => device.pubkey === pubkey)
				if (device) {
					device.revoked = 1
					found = true
				}
			})
			return found
		},
		revokeAllDevices(): number {
			let count = 0
			files.updateDevices((record) => {
				for (const device of record.devices)
					if (!device.revoked) {
						device.revoked = 1
						count++
					}
			})
			return count
		},
		touchLastSeen(pubkey: string): void {
			files.updateDevices((record) => {
				const device = record.devices.find((device) => device.pubkey === pubkey)
				if (device) device.last_seen = Date.now()
			})
		},
		setLastEndpoint(pubkey: string, endpoint: string): void {
			files.updateDevices((record) => {
				const device = record.devices.find((device) => device.pubkey === pubkey)
				if (device) device.last_endpoint = endpoint
			})
		},
	}
}

export type PairedDevicesStore = ReturnType<typeof buildPairedDevicesStore>
