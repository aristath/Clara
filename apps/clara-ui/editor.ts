import type { EditorView as View } from "@codemirror/view"
import type { Compartment, Extension } from "@codemirror/state"
interface DocumentInput {
	id: string
	value: string
	filename: string
	language: string
	disabled?: boolean
	label?: string
}
const runtime = () =>
	Promise.all([
		import("codemirror"),
		import("@codemirror/state"),
		import("@codemirror/lang-markdown"),
		import("@codemirror/language-data"),
		import("@codemirror/language"),
		import("@catppuccin/codemirror"),
	])
let loading: ReturnType<typeof runtime> | undefined
class ClaraCodeEditor extends HTMLElement {
	private view: View | null = null
	private desired: DocumentInput | null = null
	private version = 0
	private language: Compartment | undefined
	private editable: Compartment | undefined
	private readonly: Compartment | undefined
	private theme: Compartment | undefined
	private applyTheme: (() => void) | null = null
	private onTheme = () => this.applyTheme?.()
	private languageKey = ""
	private documentId = ""
	private fallback: HTMLTextAreaElement | null = null
	connectedCallback() {
		window.addEventListener("clara-theme-changed", this.onTheme)
		if (this.desired) void this.setDocument(this.desired)
	}
	disconnectedCallback() {
		window.removeEventListener("clara-theme-changed", this.onTheme)
		this.version++
		this.view?.destroy()
		this.view = null
		this.replaceChildren()
		this.fallback = null
		this.applyTheme = null
	}
	async setDocument(input: DocumentInput) {
		this.desired = { ...input }
		if (!this.isConnected) return
		const version = ++this.version
		try {
			const [
				{ basicSetup, EditorView },
				{ EditorState, Compartment },
				{ markdown },
				{ languages },
				{ LanguageDescription },
				{ catppuccinMocha, catppuccinLatte },
			] = await (loading ??= runtime())
			const key = input.language + "\n" + input.filename
			let language: Extension = []
			if (key !== this.languageKey || !this.view || input.id !== this.documentId) {
				const name = (input.language || "plaintext").trim().toLowerCase()
				if (name === "markdown") language = markdown({ codeLanguages: languages })
				else if (!["plaintext", "text", ""].includes(name)) {
					const description =
						LanguageDescription.matchLanguageName(languages, name, true) ??
						LanguageDescription.matchFilename(languages, input.filename)
					if (description) language = (await description.load()).extension
				}
			}
			if (version !== this.version || !this.isConnected) return
			if (!this.view) {
				this.language = new Compartment()
				this.editable = new Compartment()
				this.readonly = new Compartment()
				this.theme = new Compartment()
			}
			const theme = () => {
				const dark = document.documentElement.dataset.claraTheme !== "light"
				return [
					dark ? catppuccinMocha : catppuccinLatte,
					EditorView.theme(
						{
							"&": { minHeight: "360px", fontSize: "14px" },
							".cm-scroller": { fontFamily: "inherit", lineHeight: "1.48" },
							".cm-content": { padding: ".6rem 0" },
						},
						{ dark },
					),
				]
			}
			this.applyTheme = () => {
				if (this.view && this.theme) this.view.dispatch({ effects: this.theme.reconfigure(theme()) })
			}
			const state = () =>
				EditorState.create({
					doc: input.value,
					extensions: [
						basicSetup,
						EditorView.lineWrapping,
						this.theme!.of(theme()),
						this.language!.of(language),
						this.editable!.of(EditorView.editable.of(!input.disabled)),
						this.readonly!.of(EditorState.readOnly.of(!!input.disabled)),
						EditorView.contentAttributes.of({ "aria-label": input.label ?? "Code editor" }),
						EditorView.updateListener.of((update) => {
							if (update.docChanged) {
								const value = update.state.doc.toString()
								if (value === this.desired?.value) return
								this.dispatchEvent(
									new CustomEvent("document-change", {
										detail: { id: this.documentId, value },
										bubbles: true,
									}),
								)
							}
						}),
					],
				})
			if (!this.view) {
				this.replaceChildren()
				this.fallback = null
				this.view = new EditorView({ state: state(), parent: this })
			} else if (input.id !== this.documentId) this.view.setState(state())
			else {
				const effects = [
					this.editable!.reconfigure(EditorView.editable.of(!input.disabled)),
					this.readonly!.reconfigure(EditorState.readOnly.of(!!input.disabled)),
				]
				if (key !== this.languageKey) effects.push(this.language!.reconfigure(language))
				const current = this.view.state.doc.toString()
				this.view.dispatch({
					effects,
					...(current !== input.value
						? {
								changes: { from: 0, to: current.length, insert: input.value },
								selection: {
									anchor: Math.min(this.view.state.selection.main.head, input.value.length),
								},
							}
						: {}),
				})
			}
			this.documentId = input.id
			this.languageKey = key
		} catch {
			loading = undefined
			if (version !== this.version || !this.isConnected) return
			this.view?.destroy()
			this.view = null
			if (!this.fallback) {
				this.replaceChildren()
				this.fallback = document.createElement("textarea")
				this.fallback.style.cssText = "width:100%;min-height:360px;box-sizing:border-box;font:inherit"
				this.fallback.spellcheck = false
				this.fallback.addEventListener("input", (event) => {
					event.stopPropagation()
					this.dispatchEvent(
						new CustomEvent("document-change", {
							detail: { id: this.desired?.id, value: this.fallback!.value },
							bubbles: true,
						}),
					)
				})
				this.append(this.fallback)
			}
			if (this.fallback.value !== input.value) this.fallback.value = input.value
			this.fallback.disabled = !!input.disabled
			this.fallback.setAttribute("aria-label", input.label ?? "Code editor")
		}
	}
}
customElements.define("clara-code-editor", ClaraCodeEditor)
