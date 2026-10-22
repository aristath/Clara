import { Combobox, Pill, PillsInput, Text, useCombobox } from "@mantine/core"
import { useMemo, useRef, useState } from "react"
import { parseSoundSequence, type SoundCatalog } from "@clara/shared"

export function SoundSequenceInput({
	value,
	onChange,
	catalog,
	presetIndex,
}: {
	value: string
	onChange: (value: string) => void
	catalog: SoundCatalog
	presetIndex: number
}) {
	const [search, setSearch] = useState("")
	const field = useRef<HTMLInputElement>(null)
	const combobox = useCombobox({ onDropdownClose: () => combobox.resetSelectedOption() })
	const tokens = value.trim().split(/\s+/).filter(Boolean)
	const options = useMemo(() => {
		const names = new Map<string, { name: string; description: string; search: string }>()
		for (const item of [...catalog.recordings, ...catalog.presets.filter((_, index) => index !== presetIndex)]) {
			const details = "file" in item ? `${item.folder}/${item.file}` : "Preset"
			const searchable = `${item.name} ${item.description} ${details}`
			const existing = names.get(item.name)
			if (existing) existing.search += ` ${searchable}`
			else names.set(item.name, { name: item.name, description: item.description || details, search: searchable })
		}
		return [...names.values()].sort((a, b) => a.name.localeCompare(b.name))
	}, [catalog, presetIndex])
	const query = search.trim().toLowerCase()
	const matches = options.filter((option) => option.search.toLowerCase().includes(query))
	let pause = ""
	if (query.startsWith("pause-")) {
		try {
			const parsed = parseSoundSequence(`sound ${query}`)
			if (parsed.length === 2 && parsed[1].type === "pause") pause = query
		} catch {
			// Keep incomplete pauses in the search field until they are valid.
		}
	}
	function add(name: string) {
		onChange([...tokens, name].join(" "))
		setSearch("")
		combobox.resetSelectedOption()
		field.current?.focus()
		combobox.closeDropdown()
	}
	function remove(index: number) {
		onChange(tokens.filter((_, i) => i !== index).join(" "))
	}
	return (
		<Combobox store={combobox} onOptionSubmit={(name) => add(String(name))}>
			<Combobox.DropdownTarget>
				<PillsInput
					label="Sound sequence"
					description="Search sounds by name, filename or description. Select to add a step; repeats play in order. For a custom pause, type pause-500ms or pause-2s."
					onClick={() => field.current?.focus()}
				>
					<Pill.Group aria-label="Sequence steps" role="list">
						{tokens.map((token, index) => (
							<Pill
								key={index}
								role="listitem"
								data-token={token}
								title={token}
								className="sound-sequence-tag"
								withRemoveButton
								onRemove={() => remove(index)}
								removeButtonProps={{
									"aria-label": `Remove ${token} at step ${index + 1}`,
									"aria-hidden": false,
									tabIndex: 0,
								}}
							>
								{token.startsWith("pause-") ? `${token.slice(6)} pause` : token}
							</Pill>
						))}
						<Combobox.EventsTarget>
							<PillsInput.Field
								ref={field}
								aria-label="Search sounds and presets"
								placeholder="Type to find a sound…"
								value={search}
								spellCheck={false}
								autoComplete="off"
								onFocus={() => combobox.openDropdown()}
								onClick={() => combobox.openDropdown()}
								onBlur={() => combobox.closeDropdown()}
								onChange={(event) => {
									setSearch(event.currentTarget.value)
									combobox.resetSelectedOption()
									combobox.openDropdown()
								}}
								onKeyDown={(event) => {
									if (event.key === "Backspace" && !search && tokens.length) {
										event.preventDefault()
										remove(tokens.length - 1)
									} else if (event.key === "Enter" && combobox.getSelectedOptionIndex() === -1) {
										const name = pause || matches[0]?.name
										if (name && combobox.dropdownOpened) {
											event.preventDefault()
											add(name)
										}
									}
								}}
							/>
						</Combobox.EventsTarget>
					</Pill.Group>
				</PillsInput>
			</Combobox.DropdownTarget>
			<Combobox.Dropdown>
				<Combobox.Options mah={240} style={{ overflowY: "auto" }} aria-label="Matching sounds and presets">
					{pause && <Combobox.Option value={pause}>{pause.slice(6)} pause</Combobox.Option>}
					{matches.map((option) => (
						<Combobox.Option value={option.name} key={option.name}>
							<Text size="sm" style={{ overflowWrap: "anywhere" }}>
								{option.name}
							</Text>
							<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
								{option.description}
							</Text>
						</Combobox.Option>
					))}
					{!matches.length && !pause && <Combobox.Empty>No matching sounds or presets.</Combobox.Empty>}
				</Combobox.Options>
			</Combobox.Dropdown>
		</Combobox>
	)
}
