import { Button, Group, NumberInput, Select, Stack, Text } from "@mantine/core"
import type { MediaGenerationField, MediaGenerationSelection, MediaGenerationValue } from "@clara/shared"

export function GenerationSelection({
	field,
	value,
	onChange,
}: {
	field: MediaGenerationField
	value: MediaGenerationValue | undefined
	onChange: (value: MediaGenerationSelection[]) => void
}) {
	const selected = Array.isArray(value)
		? value.filter((item): item is MediaGenerationSelection => typeof item === "object" && item !== null)
		: []
	const choices = field.choices ?? []
	const byId = new Map(choices.map((choice) => [choice.id, choice]))
	function move(index: number, delta: number) {
		const next = [...selected]
		;[next[index], next[index + delta]] = [next[index + delta], next[index]]
		onChange(next)
	}
	return (
		<Stack gap="xs">
			<Text size="sm" fw={500}>
				{field.label}
			</Text>
			{selected.map((item, index) => {
				const choice = byId.get(item.id)
				const name = choice?.name ?? item.id
				return (
					<Stack key={item.id} gap={4}>
						<Group wrap="nowrap" gap="xs">
							<Text size="sm" style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
								{name}
							</Text>
							<NumberInput
								aria-label={`${name} strength`}
								w={88}
								value={item.strength ?? choice?.strength ?? 1}
								min={field.min}
								max={field.max}
								step={field.step ?? 0.05}
								onChange={(strength) => {
									if (typeof strength === "number")
										onChange(
											selected.map((entry, i) => (i === index ? { ...entry, strength } : entry)),
										)
								}}
							/>
							<Button
								variant="subtle"
								size="compact-xs"
								aria-label={`Move ${name} up`}
								disabled={index === 0}
								onClick={() => move(index, -1)}
							>
								↑
							</Button>
							<Button
								variant="subtle"
								size="compact-xs"
								aria-label={`Move ${name} down`}
								disabled={index === selected.length - 1}
								onClick={() => move(index, 1)}
							>
								↓
							</Button>
							<Button
								variant="subtle"
								size="compact-xs"
								aria-label={`Remove ${name}`}
								onClick={() => onChange(selected.filter((_, i) => i !== index))}
							>
								×
							</Button>
						</Group>
						{choice?.description && (
							<Text size="xs" c="dimmed">
								{choice.description}
							</Text>
						)}
					</Stack>
				)
			})}
			<Select
				aria-label={`Add ${field.label.toLowerCase()}`}
				placeholder="Search and add…"
				searchable
				value={null}
				limit={30}
				data={choices
					.filter((choice) => !selected.some((item) => item.id === choice.id))
					.map((choice) => ({ value: choice.id, label: choice.name }))}
				filter={({ options, search, limit }) =>
					options
						.filter((option) => {
							if (!("value" in option)) return false
							const choice = byId.get(option.value)
							return `${option.label} ${choice?.description ?? ""} ${choice?.tags?.join(" ") ?? ""}`
								.toLowerCase()
								.includes(search.toLowerCase())
						})
						.slice(0, limit)
				}
				onChange={(id) => {
					if (id) onChange([...selected, { id }])
				}}
				comboboxProps={{ withinPortal: false }}
			/>
			{!selected.length && (
				<Text size="xs" c="dimmed">
					No optional adapters or styles selected.
				</Text>
			)}
		</Stack>
	)
}
