import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { Textarea, type TextareaProps } from "@/ui"
import { emojiQuery, findEmojis, type EmojiSuggestion } from "./emoji"
import "./emoji.css"

/** Colon-name completion changes only the token at the caret; Enter still sends when the list is closed. */
export function EmojiTextarea({ value, onChange, onKeyDown, ...props }: Omit<TextareaProps, "ref">) {
	const input = useRef<HTMLTextAreaElement>(null)
	const list = useRef<HTMLDivElement>(null)
	const listId = useId()
	const [focused, setFocused] = useState(false)
	const [cursor, setCursor] = useState({ value: "", start: 0, end: 0 })
	const [selection, setSelection] = useState({ key: "", index: 0 })
	const [dismissed, setDismissed] = useState("")
	const insertion = useRef<{ value: string; caret: number } | null>(null)
	const query = focused && cursor.value === value ? emojiQuery(value, cursor.start, cursor.end) : null
	const queryText = query?.query ?? ""
	const matches = useMemo(() => (queryText ? findEmojis(queryText) : []), [queryText])
	const key = query ? `${query.start}:${query.end}:${query.query}` : ""
	const open = Boolean(query && matches.length && key !== dismissed)
	const selected = selection.key === key ? selection.index : 0

	function syncCursor() {
		const target = input.current
		if (target) setCursor({ value: target.value, start: target.selectionStart, end: target.selectionEnd })
	}

	useLayoutEffect(() => {
		const pending = insertion.current
		if (pending?.value !== value || !input.current) return
		input.current.focus()
		input.current.setSelectionRange(pending.caret, pending.caret)
		insertion.current = null
	}, [value])

	useLayoutEffect(() => {
		if (open) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" })
	}, [open, selected, key])

	function choose(item: EmojiSuggestion) {
		if (!query) return
		const next = value.slice(0, query.start) + item.emoji + value.slice(query.end)
		const caret = query.start + item.emoji.length
		insertion.current = { value: next, caret }
		setCursor({ value: next, start: caret, end: caret })
		onChange(next)
	}

	function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (open && !event.nativeEvent.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey) {
			if (!event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
				event.preventDefault()
				const direction = event.key === "ArrowDown" ? 1 : -1
				setSelection({ key, index: (selected + direction + matches.length) % matches.length })
				return
			}
			if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
				event.preventDefault()
				choose(matches[selected])
				return
			}
			if (event.key === "Escape") {
				event.preventDefault()
				setDismissed(key)
				return
			}
		}
		onKeyDown?.(event)
	}

	return (
		<div className="emoji-composer">
			<Textarea
				{...props}
				ref={input}
				value={value}
				onChange={(next) => {
					setDismissed("")
					syncCursor()
					onChange(next)
				}}
				onSelect={(event) => {
					syncCursor()
					props.onSelect?.(event)
				}}
				onFocus={(event) => {
					setFocused(true)
					setDismissed("")
					syncCursor()
					props.onFocus?.(event)
				}}
				onBlur={(event) => {
					setFocused(false)
					props.onBlur?.(event)
				}}
				onKeyDown={handleKeyDown}
				role="combobox"
				aria-autocomplete="list"
				aria-expanded={open}
				aria-controls={open ? listId : undefined}
				aria-activedescendant={open ? `${listId}-${selected}` : undefined}
			/>
			{open && (
				<div className="emoji-suggestions" id={listId} ref={list} role="listbox" aria-label="Emoji suggestions">
					{matches.map((item, index) => (
						<button
							key={item.name}
							id={`${listId}-${index}`}
							type="button"
							role="option"
							aria-selected={selected === index}
							tabIndex={-1}
							className="emoji-suggestion"
							onPointerDown={(event) => event.preventDefault()}
							onPointerMove={() => setSelection({ key, index })}
							onClick={() => choose(item)}
						>
							<span className="emoji-glyph" aria-hidden="true">
								{item.emoji}
							</span>
							<span>:{item.name}:</span>
						</button>
					))}
				</div>
			)}
		</div>
	)
}
