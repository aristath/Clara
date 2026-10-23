import { ActionIcon, Button, Group, Select, Stack, Text, TextInput } from "@mantine/core"
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react"
import { useState } from "react"
import {
	SOUL_CORE,
	SOUL_SUBCONSCIOUS_CORE,
	isSubconsciousModule,
	SOUL_MODES,
	SOUL_MODULE_NAME,
	type SoulDefinition,
	type SoulMode,
} from "@clara/shared"
import { composeSoul } from "@clara/shared"
import { CodeEditor } from "../components/CodeEditor"

const labels: Record<SoulMode, string> = {
	chat: "Normal chats",
	subconscious: "Private thoughts",
	autonomy: "Self-directed time",
}

export function SoulModulesEditor({
	value,
	onChange,
}: {
	value: SoulDefinition
	onChange: (value: SoulDefinition) => void
}) {
	const [selected, setSelected] = useState(SOUL_CORE)
	const [newName, setNewName] = useState("")
	const name = Object.hasOwn(value.modules, selected) ? selected : SOUL_CORE
	const filenames = Object.keys(value.modules)
	const changeComposition = (mode: SoulMode, names: string[]) =>
		onChange({ ...value, compositions: { ...value.compositions, [mode]: names } })
	return (
		<Stack gap="sm">
			<Text size="sm" fw={500}>
				SOUL modules
			</Text>
			<Text size="xs" c="dimmed">
				Each context reads its selected modules in order. Module text is kept exactly as written. Save publishes
				all changes together. Files ending in -SUBCONSCIOUS.md belong to her inner voice; other files belong to
				her foreground voice.
			</Text>
			<Select
				label="SOUL module"
				data={filenames}
				value={name}
				onChange={(next) => next && setSelected(next)}
				allowDeselect={false}
			/>
			<CodeEditor
				key={name}
				value={value.modules[name]}
				onChange={(content) => onChange({ ...value, modules: { ...value.modules, [name]: content } })}
				documentId={`identity-soul-${name}`}
				filename={name}
				language="markdown"
				ariaLabel="SOUL"
				minHeight="420px"
			/>
			<Group align="end">
				<TextInput
					label="New module filename"
					description="SOUL-NAME.md, with uppercase letters, numbers and hyphens"
					placeholder="SOUL-NAME.md"
					value={newName}
					onChange={(event) => setNewName(event.currentTarget.value)}
					style={{ flex: 1 }}
				/>
				<Button
					leftSection={<Plus size={14} />}
					disabled={!SOUL_MODULE_NAME.test(newName) || Object.hasOwn(value.modules, newName)}
					onClick={() => {
						onChange({ ...value, modules: { ...value.modules, [newName]: "" } })
						setSelected(newName)
						setNewName("")
					}}
				>
					Add module
				</Button>
			</Group>
			<Button
				variant="subtle"
				color="red"
				leftSection={<Trash2 size={14} />}
				disabled={name === SOUL_CORE || name === SOUL_SUBCONSCIOUS_CORE}
				onClick={() => {
					const modules = { ...value.modules }
					delete modules[name]
					onChange({
						modules,
						compositions: Object.fromEntries(
							SOUL_MODES.map((mode) => [mode, value.compositions[mode].filter((item) => item !== name)]),
						) as SoulDefinition["compositions"],
					})
					setSelected(SOUL_CORE)
				}}
			>
				Remove selected module
			</Button>
			{SOUL_MODES.map((mode) => (
				<Stack key={mode} gap={4}>
					<Text size="sm" fw={500}>
						{labels[mode]}
					</Text>
					{value.compositions[mode].map((item, index, names) => (
						<Group key={item} gap="xs" wrap="nowrap">
							<Text size="xs" style={{ flex: 1, overflowWrap: "anywhere" }}>
								{item}
							</Text>
							{([-1, 1] as const).map((direction) => (
								<ActionIcon
									key={direction}
									variant="subtle"
									aria-label={`Move ${item} ${direction < 0 ? "up" : "down"} in ${labels[mode]}`}
									disabled={index + direction < 0 || index + direction >= names.length}
									onClick={() => {
										const next = [...names]
										;[next[index], next[index + direction]] = [next[index + direction], next[index]]
										changeComposition(mode, next)
									}}
								>
									{direction < 0 ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
								</ActionIcon>
							))}
							<ActionIcon
								variant="subtle"
								color="red"
								aria-label={`Exclude ${item} from ${labels[mode]}`}
								disabled={item === SOUL_CORE || item === SOUL_SUBCONSCIOUS_CORE}
								onClick={() =>
									changeComposition(
										mode,
										names.filter((entry) => entry !== item),
									)
								}
							>
								<X size={14} />
							</ActionIcon>
						</Group>
					))}
					<Select
						label={`Add module to ${labels[mode]}`}
						data={filenames.filter(
							(item) =>
								isSubconsciousModule(item) === (mode !== "chat") &&
								!value.compositions[mode].includes(item),
						)}
						value={null}
						placeholder="Choose a module"
						onChange={(item) => item && changeComposition(mode, [...value.compositions[mode], item])}
					/>
					<details>
						<summary>Preview {labels[mode]}</summary>
						<pre
							style={{
								whiteSpace: "pre-wrap",
								overflowWrap: "anywhere",
								fontSize: "0.8rem",
								maxHeight: 300,
								overflow: "auto",
							}}
						>
							{composeSoul(value, mode)}
						</pre>
					</details>
				</Stack>
			))}
		</Stack>
	)
}
