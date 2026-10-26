import { ActionIcon, Button, Group, Image, MultiSelect, Stack, Text } from "@mantine/core"
import { useDebouncedValue } from "@mantine/hooks"
import { useQuery, useMutation } from "@tanstack/react-query"
import { ArrowUp, ArrowDown, Upload } from "lucide-react"
import { useRef, useState } from "react"
import { clara } from "@/client"
import { errorMessage } from "@/components/DataState"
export function GenerationReferences({
	label,
	kind,
	max,
	values,
	onChange,
	opened,
}: {
	label: string
	kind: "image" | "video" | "audio"
	max: number
	values: string[]
	onChange: (ids: string[]) => void
	opened: boolean
}) {
	const [search, setSearch] = useState(""),
		[query] = useDebouncedValue(search, 200),
		file = useRef<HTMLInputElement>(null)
	const options = useQuery({
		queryKey: ["generation-references", kind, query],
		queryFn: () => clara.media.list({ kind, search: query, limit: 100 }),
		enabled: opened,
		refetchOnWindowFocus: false,
	})
	const selected = useQuery({
		queryKey: ["generation-reference-values", values],
		queryFn: () => Promise.all(values.map((id) => clara.assets.get(id))),
		enabled: opened && values.length > 0,
		refetchOnWindowFocus: false,
	})
	const items = [
		...new Map(
			[...(selected.data ?? []), ...(options.data?.items ?? [])]
				.filter((a) => a.source !== "breathing")
				.map((a) => [a.id, a]),
		).values(),
	]
	const upload = useMutation({
		mutationFn: (f: File) => clara.assets.upload(f),
		onSuccess: (asset) => {
			onChange([...values, asset.id])
			void options.refetch()
		},
	})
	function move(index: number, delta: number) {
		const copy = [...values]
		;[copy[index], copy[index + delta]] = [copy[index + delta], copy[index]]
		onChange(copy)
	}
	return (
		<Stack gap="xs">
			<MultiSelect
				label={label}
				placeholder={`Choose ${kind} files…`}
				searchable
				searchValue={search}
				onSearchChange={setSearch}
				data={items.map((a) => ({ value: a.id, label: a.filename }))}
				value={values}
				onChange={onChange}
				maxValues={max}
				clearable
				nothingFoundMessage={options.isFetching ? "Loading files…" : "No matching files"}
				comboboxProps={{ withinPortal: false }}
			/>
			<input
				type="file"
				accept={kind + "/*"}
				ref={file}
				className="hidden-input"
				aria-label={`Upload ${label.toLowerCase()}`}
				onChange={(e) => {
					const chosen = e.currentTarget.files?.[0]
					if (chosen) upload.mutate(chosen)
					e.currentTarget.value = ""
				}}
			/>
			<Group justify="space-between">
				<Text size="xs" c="dimmed">
					{values.length}/{max} selected
				</Text>
				<Button
					variant="subtle"
					size="xs"
					leftSection={<Upload size={14} />}
					loading={upload.isPending}
					disabled={values.length >= max}
					onClick={() => file.current?.click()}
				>
					Upload reference
				</Button>
			</Group>
			{(upload.isError || options.isError || selected.isError) && (
				<Text size="sm" c="red">
					{errorMessage(upload.error ?? options.error ?? selected.error)}
				</Text>
			)}
			{values.length > 0 && (
				<Stack gap={5}>
					{values.map((id, index) => {
						const asset = items.find((a) => a.id === id)
						return (
							<Group key={id} gap="xs" wrap="nowrap" className="media-reference-row">
								{kind === "image" && asset && (
									<Image
										src={asset.url}
										alt=""
										w={44}
										h={44}
										fit="cover"
										radius="sm"
										style={asset.nsfw ? { filter: "blur(12px)" } : undefined}
									/>
								)}
								<Text size="sm" className="media-reference-name">
									{index + 1}. {asset?.filename ?? id}
								</Text>
								{values.length > 1 && (
									<>
										<ActionIcon
											variant="subtle"
											aria-label={`Move reference ${index + 1} earlier`}
											disabled={index === 0}
											onClick={() => move(index, -1)}
										>
											<ArrowUp size={16} />
										</ActionIcon>
										<ActionIcon
											variant="subtle"
											aria-label={`Move reference ${index + 1} later`}
											disabled={index === values.length - 1}
											onClick={() => move(index, 1)}
										>
											<ArrowDown size={16} />
										</ActionIcon>
									</>
								)}
							</Group>
						)
					})}
				</Stack>
			)}
		</Stack>
	)
}
