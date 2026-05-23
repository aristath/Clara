<script lang="ts">
	import { onMount } from "svelte"
	import type { EditorState as EditorStateType, Extension } from "@codemirror/state"
	import type { EditorView as EditorViewType } from "@codemirror/view"

	interface Props {
		value?: string
		documentId?: string
		filename?: string
		language?: string
		disabled?: boolean
		ariaLabel?: string
		minHeight?: string
		fillHeight?: boolean
		onChange?: (value: string) => void
	}

	let {
		value = $bindable(""),
		documentId = "",
		filename = "",
		language = "markdown",
		disabled = false,
		ariaLabel = "Markdown editor",
		minHeight,
		fillHeight = false,
		onChange,
	}: Props = $props()

	const resolvedMinHeight = $derived(minHeight ?? (fillHeight ? "0px" : "360px"))
	let host = $state<HTMLDivElement | null>(null)
	let view: EditorViewType | null = null
	let codeMirrorReady = $state(false)
	let lastDoc = ""
	let activeDocumentId = ""
	let buildState: ((doc: string) => EditorStateType) | null = null
	let languageCompartment: import("@codemirror/state").Compartment | null = null
	let editableCompartment: import("@codemirror/state").Compartment | null = null
	let readOnlyCompartment: import("@codemirror/state").Compartment | null = null
	let languageExtension: Extension = []
	let languageLoadKey = ""
	let languageLoadVersion = 0
	let loadLanguageExtension: ((languageName: string, fileName: string) => Promise<Extension>) | null = null
	let editableExtension: ((isEditable: boolean) => Extension) | null = null
	let readOnlyExtension: ((isReadOnly: boolean) => Extension) | null = null
	const resolvedLanguage = $derived((language || "plaintext").trim().toLowerCase())

	onMount(() => {
		let cancelled = false

		void (async () => {
			try {
				const [
					{ basicSetup, EditorView },
					{ EditorState, Compartment },
					{ markdown },
					{ languages },
					{ LanguageDescription },
					{ catppuccinMocha },
				] = await Promise.all([
					import("codemirror"),
					import("@codemirror/state"),
					import("@codemirror/lang-markdown"),
					import("@codemirror/language-data"),
					import("@codemirror/language"),
					import("@catppuccin/codemirror"),
				])

				if (cancelled) return
				const languageSlot = new Compartment()
				const editable = new Compartment()
				const readOnly = new Compartment()
				const editableOf = (isEditable: boolean) => EditorView.editable.of(isEditable)
				const readOnlyOf = (isReadOnly: boolean) => EditorState.readOnly.of(isReadOnly)
				const loadExtension = async (languageName: string, fileName: string): Promise<Extension> => {
					const normalized = languageName.trim().toLowerCase()
					if (!normalized || normalized === "plaintext" || normalized === "text") return []
					if (normalized === "markdown") return markdown({ codeLanguages: languages })
					const description =
						LanguageDescription.matchLanguageName(languages, normalized, true)
						?? (fileName ? LanguageDescription.matchFilename(languages, fileName) : null)
					return description ? (await description.load()).extension : []
				}
				languageExtension = await loadExtension(resolvedLanguage, filename)
				languageLoadKey = languageKey(resolvedLanguage, filename)
				loadLanguageExtension = loadExtension
				languageCompartment = languageSlot
				editableCompartment = editable
				readOnlyCompartment = readOnly
				editableExtension = editableOf
				readOnlyExtension = readOnlyOf
				lastDoc = value
				activeDocumentId = documentId

				const layoutTheme = EditorView.theme({
					"&": {
						height: "100%",
						minHeight: resolvedMinHeight,
						fontSize: "0.9rem",
					},
					".cm-scroller": {
						height: "100%",
						minHeight: resolvedMinHeight,
						fontFamily: "ui-monospace, SFMono-Regular, Consolas, \"Liberation Mono\", monospace",
						lineHeight: "1.45",
						overflow: "auto",
					},
					".cm-content": {
						padding: "0.6rem 0",
					},
					".cm-line": {
						padding: "0 0.75rem",
					},
				}, { dark: true })

				const extensions = () => [
						basicSetup,
						languageSlot.of(languageExtension),
						EditorView.lineWrapping,
						EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
						catppuccinMocha,
						layoutTheme,
						editable.of(editableOf(!disabled)),
						readOnly.of(readOnlyOf(disabled)),
						EditorView.updateListener.of((update) => {
							if (!update.docChanged) return
							const next = update.state.doc.toString()
							if (next === lastDoc) return
							lastDoc = next
							value = next
							onChange?.(next)
						}),
					]

				buildState = (doc) => EditorState.create({ doc, extensions: extensions() })
				const state = buildState(value)

				if (cancelled || !host) return
				view = new EditorView({ state, parent: host })
				codeMirrorReady = true
			} catch (err) {
				console.error("Failed to load markdown editor", err)
			}
		})()

		return () => {
			cancelled = true
			view?.destroy()
			view = null
		}
	})

	$effect(() => {
		void applyLanguage(resolvedLanguage, filename)
	})

	$effect(() => {
		if (!view) return
		const next = value ?? ""
		const nextDocumentId = documentId ?? ""
		const documentChanged = nextDocumentId !== activeDocumentId
		if (!documentChanged && next === lastDoc) return
		lastDoc = next
		activeDocumentId = nextDocumentId
		if (documentChanged && buildState) {
			view.setState(buildState(next))
			return
		}
		const head = Math.min(view.state.selection.main.head, next.length)
		view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next }, selection: { anchor: head } })
	})

	$effect(() => {
		if (!view || !editableCompartment || !readOnlyCompartment || !editableExtension || !readOnlyExtension) return
		view.dispatch({
			effects: [
				editableCompartment.reconfigure(editableExtension(!disabled)),
				readOnlyCompartment.reconfigure(readOnlyExtension(disabled)),
			],
		})
	})

	function handleFallbackInput(event: Event) {
		const next = (event.currentTarget as HTMLTextAreaElement).value
		value = next
		onChange?.(next)
	}

	async function applyLanguage(languageName: string, fileName: string) {
		if (!view || !languageCompartment || !loadLanguageExtension) return
		const nextKey = languageKey(languageName, fileName)
		if (nextKey === languageLoadKey) return
		const version = ++languageLoadVersion
		const nextExtension = await loadLanguageExtension(languageName, fileName)
		if (version !== languageLoadVersion || !view || !languageCompartment) return
		languageExtension = nextExtension
		languageLoadKey = nextKey
		view.dispatch({ effects: languageCompartment.reconfigure(nextExtension) })
	}

	function languageKey(languageName: string, fileName: string): string {
		return `${languageName}\n${fileName}`
	}
</script>

<div class="editor-shell" class:fillHeight style:--editor-min-height={resolvedMinHeight}>
	<div class="editor-host" bind:this={host} aria-label={ariaLabel}></div>
	{#if !codeMirrorReady}
		<textarea
			value={value}
			spellcheck="false"
			disabled={disabled}
			aria-label={ariaLabel}
			oninput={handleFallbackInput}
		></textarea>
	{/if}
</div>

<style>
	.editor-shell {
		display: flex;
		flex-direction: column;
		min-height: var(--editor-min-height);
		overflow: hidden;
		border: 1px solid #313244;
		border-radius: 6px;
		background: #1e1e2e;
	}

	.editor-shell.fillHeight {
		height: 100%;
		min-height: 0;
	}

	.editor-host {
		flex: 1;
		min-height: var(--editor-min-height);
		min-width: 0;
		overflow: hidden;
	}

	.editor-shell.fillHeight .editor-host {
		min-height: 0;
	}

	.editor-shell :global(.cm-editor) {
		height: 100%;
		min-height: var(--editor-min-height);
	}

	.editor-shell.fillHeight :global(.cm-editor) {
		min-height: 0;
	}

	textarea {
		flex: 1;
		width: 100%;
		height: 100%;
		min-height: var(--editor-min-height);
		padding: 0.6rem 0.75rem;
		border: 0;
		background: #1e1e2e;
		color: #cdd6f4;
		font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
		line-height: 1.45;
		resize: vertical;
	}

	.editor-shell.fillHeight textarea {
		min-height: 0;
		resize: none;
	}
</style>
