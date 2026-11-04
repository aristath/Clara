/** Keep model protocol observations out of prose, and literal examples out of XML call recovery. */
export class RuntimeOutputGuard {
	private pending = ""
	private code = ""
	private quote = ""
	private escaped = false
	private last = ""
	private lineStart = true
	private blockquote = false
	private reasoning = ""
	constructor(private readonly recoveringCalls = false) {}
	push(text: string, final = false): string {
		this.pending += text
		let output = ""
		const consume = (length: number, visible = true) => {
			const value = this.pending.slice(0, length)
			if (visible) output += value
			for (const ch of value) {
				if (ch === "\n") {
					this.lineStart = true
					this.blockquote = false
					this.last = ""
				} else {
					if (this.lineStart && !/\s/.test(ch)) {
						this.blockquote = ch === ">"
						this.lineStart = false
					}
					this.last = ch
				}
			}
			this.pending = this.pending.slice(length)
		}
		while (this.pending) {
			const value = this.pending
			const ch = value[0]
			if (this.reasoning) {
				const closing = `</${this.reasoning}>`
				const at = value.toLowerCase().indexOf(closing)
				if (at >= 0) {
					consume(at + closing.length)
					this.reasoning = ""
					this.quote = ""
					continue
				}
				const partial = value.lastIndexOf("<")
				if (!final && partial >= 0 && closing.startsWith(value.slice(partial).toLowerCase())) {
					consume(partial)
					break
				}
				consume(value.length)
				continue
			}
			if (this.escaped) {
				this.escaped = false
				consume(1, !this.recoveringCalls)
				continue
			}
			if (ch === "\\") {
				this.escaped = true
				consume(1, !this.recoveringCalls || (!this.code && !this.quote))
				continue
			}
			if (ch === "`" || ch === "~") {
				const token = /^[`]+|^[~]+/.exec(value)![0]
				if (token.length === value.length && !final) break
				if (!this.quote) {
					if (!this.code && (ch === "`" || (this.lineStart && token.length >= 3))) this.code = token
					else if (token === this.code || (this.lineStart && token.startsWith(this.code))) this.code = ""
				}
				consume(token.length, !this.recoveringCalls)
				continue
			}
			if (!this.code && /["'“”‘’]/.test(ch)) {
				if (ch === this.quote || (this.quote === "“" && ch === "”") || (this.quote === "‘" && ch === "’"))
					this.quote = ""
				else if (!this.quote && (!this.last || /[\s([{:]/.test(this.last))) this.quote = ch
				consume(1, !this.recoveringCalls)
				continue
			}
			const literal = !!this.code || !!this.quote || this.blockquote
			if (this.quote && ch === "<") {
				if (!final && /^<[/a-z0-9_-]*$/i.test(value)) break
				const quoted = /^<(tool_call|clara_[a-z0-9_-]*)(?=[\s/>])[^>]*>/i.exec(value)
				if (quoted) {
					const end = protocolEnd(value, quoted, final)
					if (end < 0) break
					consume(end, !this.recoveringCalls)
					continue
				}
			}
			if (!literal && ch === "<") {
				if (!final && /^<\/?[a-z0-9_-]*$/i.test(value)) break
				if (/^<\/?clara_[a-z0-9_-]*(?:[\s/][^>]*)?$/i.test(value)) {
					if (!final) break
					consume(value.length, false)
					continue
				}
				const tag = /^<(\/?)(clara_[a-z0-9_-]*|think|analysis)(?=[\s/>])[^>]*>/i.exec(value)
				if (tag) {
					const name = tag[2].toLowerCase()
					const runtime = name.startsWith("clara_")
					if (runtime || this.recoveringCalls) {
						const end = protocolEnd(value, [tag[0], tag[2]], final)
						if (end < 0) break
						consume(end, false)
						continue
					}
					this.reasoning = tag[1] ? "" : name
					consume(tag[0].length)
					continue
				}
				if (this.recoveringCalls && value.startsWith("<tool_call>")) {
					const closing = value.indexOf("</tool_call>")
					consume(closing < 0 ? value.length : closing + "</tool_call>".length)
					continue
				}
			}
			if (ch === "\n" && !this.code) this.quote = ""
			consume(1, !this.recoveringCalls || !literal)
		}
		return output
	}
	finish(): string {
		return this.push("", true)
	}
}

export function executableProtocolText(text: string): string {
	return new RuntimeOutputGuard(true).push(text, true)
}

function protocolEnd(value: string, tag: readonly string[], final: boolean): number {
	if (tag[0].startsWith("</") || tag[0].endsWith("/>")) return tag[0].length
	const tags = new RegExp(`<(/?)${tag[1]}(?=[\\s/>])[^>]*>`, "gi")
	tags.lastIndex = tag[0].length
	let depth = 1,
		next: RegExpExecArray | null
	while ((next = tags.exec(value))) {
		depth += next[1] ? -1 : next[0].endsWith("/>") ? 0 : 1
		if (!depth) return tags.lastIndex
	}
	return final ? value.length : -1
}
