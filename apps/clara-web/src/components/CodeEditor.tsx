import { useEffect, useMemo, useRef, useState } from "react"
import type { Compartment, EditorState as EditorStateType, Extension } from "@codemirror/state"
import type { EditorView as EditorViewType } from "@codemirror/view"

interface CodeEditorProps {
	value: string
	onChange: (value: string) => void
	documentId?: string
	filename?: string
	language?: string
	disabled?: boolean
	ariaLabel?: string
	minHeight?: string
	fillHeight?: boolean
}

interface EditorRuntime {
	buildState: (doc: string) => EditorStateType
	languageCompartment: Compartment
	editableCompartment: Compartment
	readOnlyCompartment: Compartment
	editableExtension: (editable: boolean) => Extension
	readOnlyExtension: (readOnly: boolean) => Extension
	loadLanguageExtension: (language: string, filename: string) => Promise<Extension>
	languageLoadKey: string
	languageLoadVersion: number
}

export function CodeEditor({
	value,
	onChange,
	documentId = "",
	filename = "",
	language = "markdown",
	disabled = false,
	ariaLabel = "Code editor",
	minHeight,
	fillHeight = false,
}: CodeEditorProps) {
	const hostRef = useRef<HTMLDivElement>(null)
	const viewRef = useRef<EditorViewType | null>(null)
	const runtimeRef = useRef<EditorRuntime | null>(null)
	const valueRef = useRef(value)
	const onChangeRef = useRef(onChange)
	const disabledRef = useRef(disabled)
	const activeDocumentIdRef = useRef(documentId)
	const lastDocRef = useRef(value)
	const [ready, setReady] = useState(false)

	const resolvedMinHeight = minHeight ?? (fillHeight ? "0px" : "360px")
	const resolvedLanguage = useMemo(() => (language || "plaintext").trim().toLowerCase(), [language])

	useEffect(() => {
		valueRef.current = value
		onChangeRef.current = onChange
		disabledRef.current = disabled
	}, [value, onChange, disabled])

	useEffect(() => {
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

				const languageCompartment = new Compartment()
				const editableCompartment = new Compartment()
				const readOnlyCompartment = new Compartment()
				const editableExtension = (isEditable: boolean) => EditorView.editable.of(isEditable)
				const readOnlyExtension = (isReadOnly: boolean) => EditorState.readOnly.of(isReadOnly)
				const loadLanguageExtension = async (languageName: string, fileName: string): Promise<Extension> => {
					const normalized = languageName.trim().toLowerCase()
					if (!normalized || normalized === "plaintext" || normalized === "text") return []
					if (normalized === "markdown") return markdown({ codeLanguages: languages })
					const description =
						LanguageDescription.matchLanguageName(languages, normalized, true) ??
						(fileName ? LanguageDescription.matchFilename(languages, fileName) : null)
					return description ? (await description.load()).extension : []
				}
				const languageExtension = await loadLanguageExtension(resolvedLanguage, filename)
				const layoutTheme = EditorView.theme(
					{
						"&": {
							height: "100%",
							minHeight: resolvedMinHeight,
							fontSize: "0.88rem",
						},
						".cm-scroller": {
							height: "100%",
							minHeight: resolvedMinHeight,
							fontFamily: "var(--mantine-font-family-monospace)",
							lineHeight: "1.48",
							overflow: "auto",
						},
						".cm-content": {
							padding: "0.6rem 0",
						},
						".cm-line": {
							padding: "0 0.75rem",
						},
					},
					{ dark: true },
				)

				const buildState = (doc: string) =>
					EditorState.create({
						doc,
						extensions: [
							basicSetup,
							languageCompartment.of(languageExtension),
							EditorView.lineWrapping,
							EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
							catppuccinMocha,
							layoutTheme,
							editableCompartment.of(editableExtension(!disabledRef.current)),
							readOnlyCompartment.of(readOnlyExtension(disabledRef.current)),
							EditorView.updateListener.of((update) => {
								if (!update.docChanged) return
								const next = update.state.doc.toString()
								if (next === lastDocRef.current) return
								lastDocRef.current = next
								valueRef.current = next
								onChangeRef.current(next)
							}),
						],
					})

				runtimeRef.current = {
					buildState,
					languageCompartment,
					editableCompartment,
					readOnlyCompartment,
					editableExtension,
					readOnlyExtension,
					loadLanguageExtension,
					languageLoadKey: languageKey(resolvedLanguage, filename),
					languageLoadVersion: 0,
				}
				lastDocRef.current = valueRef.current
				activeDocumentIdRef.current = documentId

				if (cancelled || !hostRef.current) return
				viewRef.current = new EditorView({ state: buildState(valueRef.current), parent: hostRef.current })
				setReady(true)
			} catch (error) {
				console.error("Failed to load code editor", error)
			}
		})()

		return () => {
			cancelled = true
			viewRef.current?.destroy()
			viewRef.current = null
			runtimeRef.current = null
			setReady(false)
		}
	}, [ariaLabel, documentId, filename, resolvedLanguage, resolvedMinHeight])

	useEffect(() => {
		const view = viewRef.current
		const runtime = runtimeRef.current
		if (!view || !runtime) return

		const next = value ?? ""
		const nextDocumentId = documentId ?? ""
		const documentChanged = nextDocumentId !== activeDocumentIdRef.current
		if (!documentChanged && next === lastDocRef.current) return

		lastDocRef.current = next
		activeDocumentIdRef.current = nextDocumentId
		if (documentChanged) {
			view.setState(runtime.buildState(next))
			return
		}
		const head = Math.min(view.state.selection.main.head, next.length)
		view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next }, selection: { anchor: head } })
	}, [documentId, value])

	useEffect(() => {
		const view = viewRef.current
		const runtime = runtimeRef.current
		if (!view || !runtime) return
		view.dispatch({
			effects: [
				runtime.editableCompartment.reconfigure(runtime.editableExtension(!disabled)),
				runtime.readOnlyCompartment.reconfigure(runtime.readOnlyExtension(disabled)),
			],
		})
	}, [disabled])

	useEffect(() => {
		const applyLanguage = async () => {
			const view = viewRef.current
			const runtime = runtimeRef.current
			if (!view || !runtime) return
			const nextKey = languageKey(resolvedLanguage, filename)
			if (nextKey === runtime.languageLoadKey) return
			const version = ++runtime.languageLoadVersion
			const extension = await runtime.loadLanguageExtension(resolvedLanguage, filename)
			if (version !== runtime.languageLoadVersion || !viewRef.current) return
			runtime.languageLoadKey = nextKey
			viewRef.current.dispatch({ effects: runtime.languageCompartment.reconfigure(extension) })
		}
		void applyLanguage()
	}, [filename, resolvedLanguage])

	return (
		<div
			className={fillHeight ? "code-editor-shell fill-height" : "code-editor-shell"}
			style={{ "--editor-min-height": resolvedMinHeight } as React.CSSProperties}
		>
			<div ref={hostRef} className="code-editor-host" aria-label={ariaLabel} />
			{!ready ? (
				<textarea
					value={value}
					onChange={(event) => onChange(event.currentTarget.value)}
					spellCheck={false}
					disabled={disabled}
					aria-label={ariaLabel}
				/>
			) : null}
		</div>
	)
}

function languageKey(languageName: string, filename: string) {
	return `${languageName}\n${filename}`
}
