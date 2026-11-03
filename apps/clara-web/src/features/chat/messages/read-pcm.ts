export async function* readPcm(response: Response, signal: AbortSignal) {
	if (!response.ok) throw new Error(await response.text())
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Missing speech stream")
	const decoder = new TextDecoder()
	let pending = ""
	let completed = false
	let bytes = 0
	try {
		for (;;) {
			signal.throwIfAborted()
			const item = await reader.read()
			if (item.done) break
			pending += decoder.decode(item.value, { stream: true })
			let end: number
			while ((end = pending.indexOf("\n")) >= 0) {
				const event = JSON.parse(pending.slice(0, end)) as {
					type: string
					pcm?: string
					error?: string
					metadata?: { finish_reason?: string }
				}
				pending = pending.slice(end + 1)
				if (completed) throw new Error("Speech continued after completion")
				if (event.type === "error") throw new Error(event.error ?? "Speech failed")
				if (event.type === "done") {
					completed = true
					if (event.metadata?.finish_reason === "length")
						throw new Error("Speech reached its token limit and may be incomplete")
					continue
				}
				if (event.type !== "audio" || typeof event.pcm !== "string" || event.pcm.length > 65536)
					throw new Error("Invalid speech event")
				const binary = atob(event.pcm)
				if (binary.length % 2) throw new Error("Invalid PCM frame")
				bytes += binary.length
				yield Uint8Array.from(binary, (c) => c.charCodeAt(0))
			}
			if (pending.length > 65536) throw new Error("Speech event too large")
		}
		if (!completed || !bytes || pending.trim()) throw new Error("Speech stream ended without a completion receipt")
	} finally {
		await reader.cancel()
	}
}
