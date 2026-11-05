/** Paired web-wrapper identities; Go owns records and all mutations. */
import { authCall, mobileAuthCall } from "../core/auth-engine.ts"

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
	return {
		deviceBinding: (id: number) =>
			authCall<(PairedDevice & { binding: string }) | null>("deviceBinding", { id }, { root }),
		mobileAuth: <T>(command: string, input: Record<string, unknown>, at = Date.now()) =>
			mobileAuthCall<T>(command, input, at, { root }),
	}
}
export type PairedDevicesStore = ReturnType<typeof buildPairedDevicesStore>
