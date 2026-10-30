/** Aggregate subconscious work only. The inference-router owns admission and priority. */
let active = 0
export function subconciousActive(): boolean {
	return active > 0
}
export function trackSubconciousInference(): () => void {
	active++
	let released = false
	return () => {
		if (released) return
		released = true
		active--
	}
}
