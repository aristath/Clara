/** Controlled Guacamole peer for the native browser fixture. */
/** Guacamole lengths count Unicode code points, not UTF-8 bytes or UTF-16 units. */
export function instruction(...elements: string[]): string {
	return elements.map((value) => `${Array.from(value).length}.${value}`).join(",") + ";"
}

/** Incremental decoder for bounded handshake and client-input instructions. */
export class GuacamoleParser {
	private buffer = ""
	constructor(private readonly receive: (elements: string[]) => void) {}
	push(text: string): void {
		this.buffer += text
		if (this.buffer.length > 1024 * 1024) throw new Error("Guacamole instruction too large")
		let consumed = 0
		let offset = 0
		const elements: string[] = []
		while (offset < this.buffer.length) {
			const dot = this.buffer.indexOf(".", offset)
			if (dot < 0) break
			const prefix = this.buffer.slice(offset, dot)
			if (!/^\d{1,7}$/.test(prefix)) throw new Error("Invalid Guacamole length")
			const length = Number(prefix)
			if (length > 1024 * 1024) throw new Error("Guacamole element too large")
			let end = dot + 1
			let count = 0
			while (count < length && end < this.buffer.length) {
				const point = this.buffer.codePointAt(end)!
				if (point >= 0xd800 && point <= 0xdbff && end + 1 === this.buffer.length) break
				end += point > 0xffff ? 2 : 1
				count++
			}
			if (count < length || end >= this.buffer.length) break
			const delimiter = this.buffer[end]
			if (delimiter !== "," && delimiter !== ";") throw new Error("Invalid Guacamole delimiter")
			elements.push(this.buffer.slice(dot + 1, end))
			offset = end + 1
			if (delimiter === ";") {
				this.receive([...elements])
				elements.length = 0
				consumed = offset
			}
		}
		this.buffer = this.buffer.slice(consumed)
	}
}
