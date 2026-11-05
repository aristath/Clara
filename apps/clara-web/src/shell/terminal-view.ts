/** Framework-independent terminal presentation and input rules. */
export function terminalTheme(dark: boolean) {
	return dark
		? { background: "#141414", foreground: "#e8e8e8", cursor: "#e6e6e6", selectionBackground: "#383838" }
		: { background: "#fafafa", foreground: "#181818", cursor: "#1a1a1a", selectionBackground: "#dddddd" }
}
export function* terminalInputChunks(data: string): Generator<string> {
	for (let offset = 0; offset < data.length;) {
		let end = Math.min(offset + 8192, data.length)
		if (/[\uD800-\uDBFF]/.test(data.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(data.charAt(end))) end--
		yield data.slice(offset, end)
		offset = end
	}
}
export function terminalSize(value: number): number {
	return Math.max(20, Math.min(80, value))
}
export function adjacentTerminal(tabs: number[], active: number, key: string): number | undefined {
	if (!tabs.length) return undefined
	if (key === "Home") return tabs[0]
	if (key === "End") return tabs.at(-1)
	if (key !== "ArrowLeft" && key !== "ArrowRight") return undefined
	return tabs[(Math.max(0, tabs.indexOf(active)) + (key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]
}
export function terminalAfterClose(tabs: number[], active: number, closed: number): number {
	if (closed !== active) return active
	const remaining = tabs.filter((id) => id !== closed)
	return remaining[Math.min(tabs.indexOf(closed), remaining.length - 1)] ?? 0
}
