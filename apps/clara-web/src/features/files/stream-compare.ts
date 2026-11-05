export const sameBytes = async (left: ReadableStream<Uint8Array>, right: ReadableStream<Uint8Array> | null) => {
	if (!right) return false
	const a = left.getReader(),
		b = right.getReader()
	let l: Uint8Array = new Uint8Array(0),
		r: Uint8Array = new Uint8Array(0),
		li = 0,
		ri = 0,
		ld = false,
		rd = false
	try {
		for (;;) {
			while (li === l.length && !ld) {
				const next = await a.read()
				l = next.value ?? new Uint8Array()
				li = 0
				ld = next.done
			}
			while (ri === r.length && !rd) {
				const next = await b.read()
				r = next.value ?? new Uint8Array()
				ri = 0
				rd = next.done
			}
			if (ld || rd) return ld && rd
			const length = Math.min(l.length - li, r.length - ri)
			for (let i = 0; i < length; i++) if (l[li + i] !== r[ri + i]) return false
			li += length
			ri += length
		}
	} finally {
		await Promise.allSettled([a.cancel(), b.cancel()])
		a.releaseLock()
		b.releaseLock()
	}
}
