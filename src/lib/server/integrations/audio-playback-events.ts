type Listener = (playing: boolean) => void | Promise<void>
const listeners = new Set<Listener>()

export function onSpeechPlaybackChange(listener: Listener): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

export async function notifySpeechPlayback(playing: boolean): Promise<void> {
	await Promise.allSettled([...listeners].map(async (listener) => listener(playing)))
}
