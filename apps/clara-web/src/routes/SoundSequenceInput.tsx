import {
	Button,
	Combobox,
	Group,
	Modal,
	MultiSelect,
	Pill,
	PillsInput,
	Stack,
	Text,
	UnstyledButton,
	useCombobox,
} from "@mantine/core"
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
	const [choiceOpen, setChoiceOpen] = useState(false)
	const [choiceIndex, setChoiceIndex] = useState<number | null>(null)
	const [choices, setChoices] = useState<string[]>([])
	const [choiceDropdownOpen, setChoiceDropdownOpen] = useState(false)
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
	const optionsByName = useMemo(() => new Map(options.map((option) => [option.name, option])), [options])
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
	function editChoice(index: number | null) {
		combobox.closeDropdown()
		setChoiceIndex(index)
		setChoiceDropdownOpen(false)
		setChoices(index === null ? [] : tokens[index].slice(6, -1).split(","))
		setChoiceOpen(true)
	}
	function saveChoice() {
		const token = `oneOf(${choices.join(",")})`
		onChange(
			(choiceIndex === null
				? [...tokens, token]
				: tokens.map((item, index) => (index === choiceIndex ? token : item))
			).join(" "),
		)
		setChoiceOpen(false)
		setSearch("")
	}
	return (
		<>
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
									{token.startsWith("oneOf(") ? (
										<UnstyledButton
											className="sound-choice-edit"
											aria-label={`Edit oneOf at step ${index + 1}`}
											onClick={(event) => {
												event.stopPropagation()
												editChoice(index)
											}}
										>
											One of: {token.slice(6, -1).split(",").join(" / ")}
										</UnstyledButton>
									) : token.startsWith("pause-") ? (
										`${token.slice(6)} pause`
									) : (
										token
									)}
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
									onFocus={() => {
										if (search.trim()) combobox.openDropdown()
									}}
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
			<Button variant="subtle" onClick={() => editChoice(null)} style={{ alignSelf: "flex-start" }}>
				Add random choice
			</Button>
			<Modal
				returnFocus={false}
				opened={choiceOpen}
				onClose={() => setChoiceOpen(false)}
				title="Choose one of these sounds"
			>
				<Stack>
					<Text size="sm">
						One alternative is picked at random each time this step plays. Alternatives can be recordings or
						presets.
					</Text>
					<MultiSelect
						label="Sounds or presets"
						placeholder="Search names, filenames or descriptions"
						searchable
						value={choices}
						onChange={(value) => {
							setChoices(value)
							setChoiceDropdownOpen(false)
						}}
						dropdownOpened={choiceDropdownOpen}
						onDropdownOpen={() => setChoiceDropdownOpen(true)}
						onDropdownClose={() => setChoiceDropdownOpen(false)}
						data={options.map((option) => ({ value: option.name, label: option.name }))}
						filter={({ options: items, search }) =>
							items.filter(
								(item) =>
									"value" in item &&
									optionsByName
										.get(String(item.value))
										?.search.toLowerCase()
										.includes(search.trim().toLowerCase()),
							)
						}
						renderOption={({ option }) => (
							<div>
								<Text size="sm">{option.label}</Text>
								<Text size="xs" c="dimmed">
									{optionsByName.get(String(option.value))?.description}
								</Text>
							</div>
						)}
						nothingFoundMessage="No matching sounds or presets."
						description="Select at least two alternatives. Each has an equal chance of being picked."
					/>
					<Group justify="flex-end">
						<Button variant="subtle" onClick={() => setChoiceOpen(false)}>
							Cancel
						</Button>
						<Button disabled={choices.length < 2} onClick={saveChoice}>
							{choiceIndex === null ? "Add oneOf" : "Update oneOf"}
						</Button>
					</Group>
				</Stack>
			</Modal>
		</>
	)
}
