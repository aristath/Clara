/** Live delivery is an adapter over existing activity and committed run events. */
export const LIVE_RECEIPT_HEADER = "X-Clara-Run-Receipt"
export const LIVE_PROTOCOL = "clara-live-v1"
export const LIVE_HEARTBEAT_MS = 10_000
export const LIVE_TIMEOUT_MS = 35_000
export const LIVE_WINDOW_BYTES = 256 * 1024
export const LIVE_CHUNK_CHARS = 16 * 1024
