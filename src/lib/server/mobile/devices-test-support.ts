// Controlled native-owner fixtures; never imported by application code.
import { authCall } from "../core/auth-engine"
export interface PairedDevice {
	id: number
	pubkey: string
	label: string
	user: string
	createdAt: number
	lastSeen: number | null
	revoked: boolean
}
export function buildPairedDevicesStore(root: string) {
	const call = <T>(op: string, args: Record<string, unknown> = {}) => authCall<T>(op, args, { root })
	return {
		findDeviceByPubkey: (pubkey: string) => call<PairedDevice | null>("findDeviceByPubkey", { pubkey }),
		registerDevice: (pubkey: string, label: string, user: string) =>
			call<number | null>("registerDevice", { pubkey, label, user }),
		repairDevice: (pubkey: string, label: string, user: string) =>
			call<boolean>("repairDevice", { pubkey, label, user }),
		listDevices: (user?: string) => call<PairedDevice[]>("listDevices", { user }),
		deviceBinding: (id: number) => call<(PairedDevice & { binding: string }) | null>("deviceBinding", { id }),
		mobileAuth: <T>(command: string, input: Record<string, unknown>, at = Date.now()) =>
			mobileAuthCall<T>(command, input, at, { root }),
		getDevice: (id: number) => call<PairedDevice | null>("getDevice", { id }),
		revokeDevice: (id: number) => call<boolean>("revokeDevice", { id }),
		revokeDeviceByPubkey: (pubkey: string) => call<boolean>("revokeDeviceByPubkey", { pubkey }),
		revokeAllDevices: () => call<number>("revokeAllDevices"),
		touchLastSeen: (pubkey: string): void => {
			call("touchLastSeen", { pubkey })
		},
	}
}
export type PairedDevicesStore = ReturnType<typeof buildPairedDevicesStore>

export function mobileAuthCall<T>(
	command: string,
	input: Record<string, unknown> = {},
	at = Date.now(),
	context: { root: string },
): T {
	return authCall<{ value: T }>("mobile", { command, input, at }, context).value
}
