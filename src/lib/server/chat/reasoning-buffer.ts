/** Hold provider thinking in content until its block finishes. Markdown examples stay literal. */
export class ReasoningBuffer {
	private pending = ""
	private thought: string[] | null = null
	private inline = 0
	private fence: { character: string; length: number } | null = null
	private indentation = 0
	private lineStart = true
	private escapes = 0

	push(text: string, final = false): string {
		this.pending += text
		let output = ""
		while (this.pending) {
			if (this.thought) {
				const close = /<\/think>/i.exec(this.pending)
				const length = close
					? close.index + close[0].length
					: final
						? this.pending.length
						: Math.max(0, this.pending.length - 7)
				this.thought.push(this.pending.slice(0, length))
				this.pending = this.pending.slice(length)
				if (!close && !final) break
				const thought = this.thought.join("")
				output += thought
				this.advance(thought)
				this.thought = null
				continue
			}
			const character = this.pending[0]
			if (character === "`" || character === "~") {
				const token = /^[`]+|^[~]+/.exec(this.pending)![0]
				if (token.length === this.pending.length && !final) break
				if (!(this.escapes % 2)) {
					const atLineStart = this.lineStart && this.indentation <= 3
					if (this.fence) {
						if (atLineStart && character === this.fence.character && token.length >= this.fence.length)
							this.fence = null
					} else if (this.inline) {
						if (character === "`" && token.length === this.inline) this.inline = 0
					} else if (atLineStart && token.length >= 3) this.fence = { character, length: token.length }
					else if (character === "`") this.inline = token.length
				}
				output += token
				this.advance(token)
				this.pending = this.pending.slice(token.length)
				continue
			}
			if (character === "<" && !this.inline && !this.fence && !(this.escapes % 2)) {
				if (!final && "<think>".startsWith(this.pending.toLowerCase())) break
				if (this.pending.slice(0, 7).toLowerCase() === "<think>") {
					this.thought = [this.pending.slice(0, 7)]
					this.pending = this.pending.slice(7)
					continue
				}
			}
			// Consume ordinary spans together, retaining Markdown state across chunks.
			const length = /^[^`~<]+/.exec(this.pending)?.[0].length ?? 1
			const chunk = this.pending.slice(0, length)
			output += chunk
			this.advance(chunk)
			this.pending = this.pending.slice(length)
		}
		// An opening tag at EOF has no body, but still belongs to a successful response.
		if (final && this.thought) {
			output += this.thought.join("")
			this.thought = null
		}
		return output
	}

	finish(): string {
		return this.push("", true)
	}

	private advance(text: string): void {
		for (const character of text) {
			if (character === "\n") {
				this.lineStart = true
				this.indentation = 0
			} else if (this.lineStart && character === " ") this.indentation++
			else this.lineStart = false
			this.escapes = character === "\\" ? this.escapes + 1 : 0
		}
	}
}
