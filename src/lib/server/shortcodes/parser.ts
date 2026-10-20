import { resolveProperties, type RecipeSnapshot } from "./recipes"

export interface ShortcodeInvocation extends RecipeSnapshot {
	raw: string
	content: string
	props: Record<string, unknown>
	notes: string[]
	offset: number
	error?: string
}
const decode = (text: string) =>
	text.replace(/&(?:quot|apos|lt|gt|amp);|&#(\d+);|&#x([a-f0-9]+);/gi, (match, decimal: string, hex: string) => {
		if (decimal || hex) {
			const code = Number.parseInt(decimal ?? hex, decimal ? 10 : 16)
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
		}
		return (
			({ "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&amp;": "&" } as Record<string, string>)[
				match.toLowerCase()
			] ?? match
		)
	})
/** Consumes only newly generated text. Never run this parser over stored messages. */
export class ShortcodeParser {
	private buffer = ""
	private offset = 0
	private line = ""
	private quote = ""
	private code = ""
	private fenced = false
	private reasoning = false
	private escaped = false
	private stopped = false
	private emptyClosers = new Set<string>()
	private recipes: Map<string, RecipeSnapshot>
	constructor(
		recipes: readonly RecipeSnapshot[],
		private emit: (text: string) => void,
		private invoke: (value: ShortcodeInvocation) => void,
	) {
		this.recipes = new Map(recipes.filter((s) => s.recipe.enabled).map((s) => [s.recipe.name, s]))
	}
	push(text: string) {
		if (this.stopped) throw new Error("Shortcode parser already finished")
		this.buffer += text
		this.drain(false)
	}
	finish(normal = true) {
		if (this.stopped) return
		this.drain(true, normal)
		if (this.buffer) this.output(this.buffer)
		this.stopped = true
	}
	private consume(count: number) {
		this.buffer = this.buffer.slice(count)
		this.offset += count
	}
	private output(text: string) {
		if (!text) return
		this.emit(text)
		this.line = text.includes("\n") ? text.slice(text.lastIndexOf("\n") + 1) : this.line + text
		this.consume(text.length)
	}
	private drain(final: boolean, execute = true) {
		while (this.buffer) {
			const text = this.buffer,
				ch = text[0]
			if (this.reasoning) {
				const close = /<\/(?:think|analysis)\s*>/i.exec(text)
				if (close) {
					this.output(text.slice(0, close.index + close[0].length))
					this.reasoning = false
					this.quote = ""
					this.code = ""
					this.escaped = false
					continue
				}
				if (final) {
					this.output(text)
					continue
				}
				if (text.length > 16) this.output(text.slice(0, -16))
				return
			}
			if (this.escaped) {
				this.escaped = false
				this.output(ch)
				continue
			}
			if (ch === "\\") {
				this.escaped = true
				this.output(ch)
				continue
			}
			if (ch === "`" || ch === "~") {
				const token = /^(`+|~+)/.exec(text)![0]
				if (token.length === text.length && !final) return
				if (!this.code && (ch === "`" || (/^\s*$/.test(this.line) && token.length >= 3))) {
					this.code = token
					this.fenced = token.length >= 3 && /^\s*$/.test(this.line)
				} else if (
					this.code &&
					token.startsWith(this.code[0]) &&
					(this.fenced
						? /^\s*$/.test(this.line) && token.length >= this.code.length
						: token.length === this.code.length)
				)
					this.code = ""
				this.output(token)
				continue
			}
			if (this.code || /^\s*>/.test(this.line) || (ch === ">" && /^\s*$/.test(this.line))) {
				this.output(ch)
				continue
			}
			if (ch === '"' || ch === "“" || ch === "”" || ch === "'" || ch === "‘" || ch === "’") {
				if (
					this.quote &&
					(ch === this.quote || (this.quote === "“" && ch === "”") || (this.quote === "‘" && ch === "’"))
				)
					this.quote = ""
				else if (!this.quote && (!this.line || /[\s([{:]$/.test(this.line))) this.quote = ch
				this.output(ch)
				continue
			}
			if (ch === "\n") this.quote = ""
			if (ch !== "<" || this.quote) {
				this.output(ch)
				continue
			}
			const match = /^<(\/?)([a-z][a-z0-9_-]*)(?=[\s/>]|$)/i.exec(text)
			if (!match) {
				if (!final && /^<\/?[a-z0-9_-]*$/i.test(text)) return
				this.output(ch)
				continue
			}
			if (match[0].length === text.length && !final) return
			const name = match[2].toLowerCase()
			if (name === "think" || name === "analysis") {
				const end = text.indexOf(">")
				if (end < 0) {
					if (!final) return
					this.output(text)
					continue
				}
				this.reasoning = !match[1]
				this.output(text.slice(0, end + 1))
				continue
			}
			const snapshot = this.recipes.get(name)
			if (!snapshot || this.reasoning) {
				this.output(ch)
				continue
			}
			if (match[1]) {
				const end = text.indexOf(">")
				if (end < 0 && !final) return
				if (this.emptyClosers.delete(name)) this.consume(end < 0 ? text.length : end + 1)
				else this.output(text.slice(0, end < 0 ? text.length : end + 1))
				continue
			}
			let end = -1,
				quote = ""
			for (let i = match[0].length; i < text.length; i++) {
				if (quote) {
					if (text[i] === quote) quote = ""
				} else if (text[i] === '"' || text[i] === "'") quote = text[i]
				else if (text[i] === ">") {
					end = i
					break
				}
			}
			if (end < 0 && !final) return
			const attributesEnd = end < 0 ? text.length : end
			const attrs = text.slice(match[0].length, attributesEnd).replace(/\/\s*$/, "")
			const attributes: Record<string, string> = {},
				notes: string[] = []
			const attr = /([a-z_][\w-]*)\s*(?:=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+)))?/gi
			let cursor = 0
			for (const a of attrs.matchAll(attr)) {
				if (attrs.slice(cursor, a.index).trim())
					notes.push("Ignored malformed property syntax; defaults retained")
				attributes[a[1]] = decode(a[2] ?? a[3] ?? a[4] ?? "true")
				cursor = a.index + a[0].length
			}
			if (attrs.slice(cursor).trim()) notes.push("Ignored incomplete property syntax; defaults retained")
			if (end < 0) notes.push("Recovered missing opening delimiter")
			let length = end < 0 ? text.length : end + 1,
				content = ""
			const selfClosing = end >= 0 && /\/\s*$/.test(text.slice(0, end))
			if (snapshot.recipe.has_content && !selfClosing && end >= 0) {
				const close = new RegExp(`</${name}\\s*${final ? "(?:>|$)" : ">"}`, "i").exec(text.slice(end + 1))
				if (!close && !final) return
				content = close ? text.slice(end + 1, end + 1 + close.index) : text.slice(end + 1)
				length = close ? end + 1 + close.index + close[0].length : text.length
				if (!close) notes.push("Recovered missing closing element at end of generation")
			}
			if (!snapshot.recipe.has_content && !selfClosing && end >= 0) this.emptyClosers.add(name)
			const resolved = resolveProperties(snapshot.recipe, attributes)
			const invocation: ShortcodeInvocation = {
				...snapshot,
				raw: text.slice(0, length),
				content: decode(content),
				props: resolved.props,
				notes: [...notes, ...resolved.notes],
				offset: this.offset,
				...(snapshot.recipe.has_content && !content.trim()
					? { error: "Content is missing; supply the text inside the element. No content was invented." }
					: {}),
			}
			this.consume(length)
			// The callback persists original markup before any execution starts.
			if (execute) this.invoke(invocation)
			if (snapshot.recipe.show_content && !resolved.props[snapshot.recipe.hide_content_prop ?? ""] && content) {
				this.emit(content)
				this.line = content.includes("\n") ? content.slice(content.lastIndexOf("\n") + 1) : this.line + content
			}
		}
	}
}
