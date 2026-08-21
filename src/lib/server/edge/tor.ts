/**
 * Tor supervisor (M5) — STUB.
 *
 * Will spawn + supervise a tor process inside the container with a hidden
 * service mapping the onion (v3, derived from the box device key — the HS key
 * IS the identity, so the address is deterministic and in the QR) to the
 * loopback pipe port. Guarantee: no orphaned tor on core exit (supervisor
 * test covers it).
 *
 * Until M5 the pipe's floor rungs are LAN (M3) only; the boot metric
 * (Tor floor ready < 2min) is asserted when this lands.
 */

export interface TorState {
	running: boolean
	onionAddress: string | null
}

export function startTorSupervisor(_pipePort: number): Promise<TorState> {
	return Promise.resolve({ running: false, onionAddress: null })
}

export function stopTorSupervisor(): Promise<void> {
	return Promise.resolve()
}
