/** Reserved runtime source lines are not part of a generated assistant reply.
 * Only the initial visible prefix is inspected. Quotes, code and later text stay literal.
 */
export class SourceOutputGuard {
	private pending = ""
	private prefix = true
	private reasoning = false
	private compacted = false
	push(text: string, final = false): string {
		this.pending += text
		let output = ""
		while (this.pending) {
			if (!this.prefix) {
				output += this.pending
				this.pending = ""
				break
			}
			if (this.reasoning) {
				const close = /<\/think>/i.exec(this.pending)
				if (close) {
					const end = close.index + close[0].length
					output += this.pending.slice(0, end)
					this.pending = this.pending.slice(end)
					this.reasoning = false
					continue
				}
				const length = final ? this.pending.length : Math.max(0, this.pending.length - 7)
				output += this.pending.slice(0, length)
				this.pending = this.pending.slice(length)
				break
			}
			const whitespace = /^\s*/.exec(this.pending)![0]
			const rest = this.pending.slice(whitespace.length)
			if (!rest && !final) break
			if (rest.toLowerCase().startsWith("<think>")) {
				output += whitespace + rest.slice(0, 7)
				this.pending = rest.slice(7)
				this.reasoning = true
				continue
			}
			if (
				!final &&
				("<think>".startsWith(rest.toLowerCase()) ||
					"[clara_source ".startsWith(rest) ||
					"[COMPACTED]\n".startsWith(rest) ||
					"[COMPACTED]\r\n".startsWith(rest) ||
					/^\[COMPACTED\][ \t]*\r?$/.test(rest) ||
					(this.compacted && "[REASONING COMPACTED]".startsWith(rest)))
			)
				break
			if (this.compacted && rest.startsWith("[REASONING COMPACTED]")) {
				if (!final && !rest.includes("\n")) break
				if (/^\[REASONING COMPACTED\](?:[ \t\r]*\n|[ \t\r]*$)/.test(rest)) {
					this.pending = rest.replace(/^\[REASONING COMPACTED\][ \t\r]*(?:\n|$)/, "")
					continue
				}
			}
			const compacted = /^\[COMPACTED\][ \t]*\r?\n/.exec(rest)
			const source = compacted ? rest.slice(compacted[0].length) : rest
			if (!final && compacted && "[clara_source ".startsWith(source)) break
			if (source.startsWith("[clara_source ")) {
				const newline = source.indexOf("\n")
				if (newline < 0 && !final) break
				const line = newline < 0 ? source : source.slice(0, newline)
				const match = /^\[clara_source session_id=("(?:[^"\\\r\n]|\\.)*") message_id=\d+\][ \t\r]*$/.exec(line)
				if (match) {
					try {
						JSON.parse(match[1])
						this.compacted ||= !!compacted
						this.pending = newline < 0 ? "" : source.slice(newline + 1)
						continue
					} catch {
						/* malformed JSON is literal text */
					}
				}
			}
			this.prefix = false
		}
		return output
	}
	finish(): string {
		return this.push("", true)
	}
}
