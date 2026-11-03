import {
	Accordion,
	Alert,
	Button,
	Group,
	Modal,
	MultiSelect,
	NumberInput,
	SegmentedControl,
	Select,
	SimpleGrid,
	Stack,
	Switch,
	Text,
	Textarea,
	TextInput,
} from "@mantine/core"
import { useMediaQuery } from "@mantine/hooks"
import { useQuery, useMutation } from "@tanstack/react-query"
import { ImagePlus, Film } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
	Asset,
	MediaGenerationField,
	MediaGenerationJob,
	MediaGenerationKind,
	MediaGenerationModel,
	MediaGenerationRequest,
} from "@clara/shared"
import { clientUuid } from "@clara/shared"
import { clara } from "@/client"
import { ErrorPane, LoadingPane, errorMessage } from "@/components/DataState"
import { GenerationReferences } from "./GenerationReferences"
import "./media-generation.css"
export const mediaGenerationsKey = ["media-generations"] as const
export function MediaCreateDialog({
	opened,
	onClose,
	onCreated,
	reference,
}: {
	opened: boolean
	onClose: () => void
	onCreated: (job: MediaGenerationJob) => void
	reference?: Asset
}) {
	const phone = useMediaQuery("(max-width:48em)")
	const [height, setHeight] = useState<number | undefined>(),
		[kind, setKind] = useState<MediaGenerationKind>(reference ? "video" : "image"),
		[modelId, setModelId] = useState("")
	const [prompt, setPrompt] = useState(""),
		[parameters, setParameters] = useState<Record<string, string | number | boolean | string[]>>({}),
		[identities, setIdentities] = useState<string[]>([]),
		[sensitive, setSensitive] = useState("auto")
	const [images, setImages] = useState<string[]>(reference ? [reference.id] : []),
		[videos, setVideos] = useState<string[]>([]),
		[audios, setAudios] = useState<string[]>([]),
		[start, setStart] = useState<string[]>(reference ? [reference.id] : []),
		[end, setEnd] = useState<string[]>([])
	const [sections, setSections] = useState<string[]>(reference ? ["references"] : [])
	const receipt = useRef<{ fingerprint: string; requestId: string } | null>(null)
	const catalog = useQuery({
		queryKey: ["media-generation-catalog"],
		queryFn: () => clara.media.generationCatalog(),
		enabled: opened,
		refetchOnWindowFocus: false,
	})
	const model = catalog.data?.models.find((m) => m.id === modelId && m.kind === kind)
	const chooseModel = useCallback((next: MediaGenerationModel) => {
		setModelId(next.id)
		if (next.references.startFrame) setSections((previous) => [...new Set([...previous, "references"])])
		setParameters(
			Object.fromEntries(
				next.fields.flatMap((f) => (next.defaults[f.key] === undefined ? [] : [[f.key, next.defaults[f.key]]])),
			),
		)
	}, [])
	if (!model && catalog.data) {
		const candidates = catalog.data.models.filter((m) => m.kind === kind)
		const next =
			candidates.find((m) => m.id === catalog.data.defaults[kind] && m.available !== false) ??
			candidates.find((m) => m.available !== false) ??
			candidates[0]
		if (next) chooseModel(next)
	}
	useEffect(() => {
		if (!phone || !opened) return
		const update = () => setHeight(window.visualViewport?.height)
		update()
		window.visualViewport?.addEventListener("resize", update)
		return () => window.visualViewport?.removeEventListener("resize", update)
	}, [phone, opened])
	const submit = useMutation({
		retry: false,
		mutationFn: (payload: Omit<MediaGenerationRequest, "requestId">) => {
			const fingerprint = JSON.stringify(payload)
			if (receipt.current?.fingerprint !== fingerprint) receipt.current = { fingerprint, requestId: clientUuid() }
			return clara.media.generate({ ...payload, requestId: receipt.current.requestId })
		},
		onSuccess: (job) => {
			receipt.current = null
			onCreated(job)
			onClose()
		},
	})
	function update(field: MediaGenerationField, value: string | number | boolean | string[]) {
		setParameters((previous) => {
			const next = { ...previous }
			if (value === "") delete next[field.key]
			else next[field.key] = value
			if (field.key === "steps" && modelId === "wan-remix" && Number(next.switch_step) >= Number(value))
				next.switch_step = Math.max(1, Math.floor(Number(value) / 2))
			if (field.key === "style") {
				const style = catalog.data?.styles.find((s) => s.id === value)
				if (style) next.style_strength = style.defaultStrength
			}
			return next
		})
	}
	function fieldControl(field: MediaGenerationField) {
		const value = parameters[field.key]
		if (field.type === "array") {
			const selected = Array.isArray(value) ? value : []
			return (
				<Stack key={field.key} gap="xs">
					<Text size="sm" fw={500}>
						{field.label}
					</Text>
					{field.options?.map((option) => (
						<Switch
							key={option}
							label={field.optionLabels?.[option] ?? option}
							checked={selected.includes(option)}
							onChange={(event) =>
								update(
									field,
									event.currentTarget.checked
										? [...selected, option]
										: selected.filter((id) => id !== option),
								)
							}
						/>
					))}
				</Stack>
			)
		}
		if (field.key === "style")
			return (
				<Select
					key={field.key}
					label={field.label}
					value={String(value ?? "none")}
					data={[
						{ value: "none", label: "None" },
						...(catalog.data?.styles.map((s) => ({ value: s.id, label: s.name })) ?? []),
					]}
					onChange={(v) => update(field, v ?? "none")}
					comboboxProps={{ withinPortal: false }}
				/>
			)
		if (field.key === "style_strength" && (!parameters.style || parameters.style === "none")) return null
		if (field.type === "boolean")
			return (
				<Switch
					key={field.key}
					label={field.label}
					checked={value === true}
					onChange={(e) => update(field, e.currentTarget.checked)}
				/>
			)
		if (field.type === "number" || field.type === "integer")
			return (
				<NumberInput
					key={field.key}
					label={field.label}
					description={field.description}
					value={typeof value === "number" ? value : ""}
					placeholder="Default"
					onChange={(v) => update(field, v)}
					min={field.min}
					max={field.max}
					step={field.step ?? (field.type === "integer" ? 1 : 0.1)}
					allowDecimal={field.type !== "integer"}
					allowNegative={field.min === undefined || field.min < 0}
				/>
			)
		if (field.options?.length)
			return (
				<Select
					key={field.key}
					label={field.label}
					value={typeof value === "string" ? value : null}
					data={field.options}
					searchable
					clearable
					onChange={(v) => update(field, v ?? "")}
					comboboxProps={{ withinPortal: false }}
				/>
			)
		if (field.key === "negative_prompt")
			return (
				<Textarea
					key={field.key}
					label={field.label}
					value={String(value ?? "")}
					onChange={(e) => update(field, e.currentTarget.value)}
					autosize
					minRows={2}
				/>
			)
		return (
			<TextInput
				key={field.key}
				label={field.label}
				value={String(value ?? "")}
				onChange={(e) => update(field, e.currentTarget.value)}
			/>
		)
	}
	const basic = model?.fields.filter((f) => ["width", "height", "duration_seconds", "fps"].includes(f.key)) ?? [],
		advanced = model?.fields.filter((f) => !basic.includes(f)) ?? []
	const refCount = images.length + videos.length + audios.length
	const refError =
		kind === "video" &&
		model &&
		(model.references.startFrame
			? !start.length
			: images.length > model.references.images ||
				videos.length > model.references.videos ||
				audios.length > model.references.audios ||
				refCount > model.references.total)
	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title="Create media"
			size="lg"
			fullScreen={phone}
			centered
			closeOnClickOutside={!submit.isPending}
			closeOnEscape={!submit.isPending}
			closeButtonProps={{ disabled: submit.isPending }}
			classNames={{ content: "media-create-dialog", body: "media-create-body", header: "media-create-header" }}
			styles={phone && height ? { content: { height, maxHeight: height } } : undefined}
		>
			<form
				className="media-create-form"
				onSubmit={(event) => {
					event.preventDefault()
					if (!model || !prompt.trim() || submit.isPending || refError) return
					const payload: Omit<MediaGenerationRequest, "requestId"> = {
						kind,
						model: model.id,
						prompt,
						parameters,
						identities,
						references:
							kind === "image"
								? undefined
								: model.references.startFrame
									? { startFrame: start[0], endFrame: end[0] }
									: { images, videos, audios },
						...(sensitive === "auto" ? {} : { nsfw: sensitive === "yes" }),
					}
					submit.mutate(payload)
				}}
			>
				<div className="media-create-scroll">
					<Stack gap="md">
						<SegmentedControl
							fullWidth
							aria-label="Creation type"
							value={kind}
							onChange={(v) => {
								setKind(v === "video" ? "video" : "image")
								if (v === "video" && images.length && !start.length) setStart([images[0]])
								setModelId("")
								setParameters({})
								submit.reset()
							}}
							data={[
								{
									value: "image",
									label: (
										<Group gap="xs" justify="center">
											<ImagePlus size={16} />
											Image
										</Group>
									),
								},
								{
									value: "video",
									label: (
										<Group gap="xs" justify="center">
											<Film size={16} />
											Video
										</Group>
									),
								},
							]}
						/>
						{catalog.isLoading ? (
							<LoadingPane label="Loading generation models" />
						) : catalog.isError ? (
							<ErrorPane error={catalog.error} onRetry={() => void catalog.refetch()} />
						) : (
							<>
								{catalog.data?.warnings.length ? (
									<Alert color="orange">
										{catalog.data.warnings.join(" ")}{" "}
										<Button variant="subtle" size="xs" onClick={() => void catalog.refetch()}>
											Check again
										</Button>
									</Alert>
								) : null}
								<Select
									label="Model"
									value={modelId}
									onChange={(id) => {
										const next = catalog.data?.models.find((m) => m.id === id)
										if (next) chooseModel(next)
									}}
									data={
										catalog.data?.models
											.filter((m) => m.kind === kind)
											.map((m) => ({
												value: m.id,
												label: m.name,
												disabled: m.available === false,
											})) ?? []
									}
									comboboxProps={{ withinPortal: false }}
								/>
								{model?.references.startFrame && (
									<Text size="sm" c="dimmed">
										WAN Remix starts with an image and creates a silent video.
									</Text>
								)}
								<Textarea
									label="Prompt"
									placeholder={
										kind === "image"
											? "Describe the image you want to create…"
											: "Describe the scene, motion and camera…"
									}
									value={prompt}
									onChange={(e) => setPrompt(e.currentTarget.value)}
									minRows={4}
									maxRows={10}
									autosize
									required
									maxLength={16000}
								/>
								{!!catalog.data?.identities.length && (
									<MultiSelect
										label="People (optional)"
										placeholder="Use a saved visual identity"
										data={catalog.data.identities}
										value={identities}
										onChange={setIdentities}
										searchable
										clearable
										comboboxProps={{ withinPortal: false }}
									/>
								)}
								<SimpleGrid cols={{ base: 2, sm: 2 }}>{basic.map(fieldControl)}</SimpleGrid>
								{model && (
									<Accordion multiple value={sections} onChange={setSections}>
										{kind === "video" && (
											<Accordion.Item value="references">
												<Accordion.Control>
													Reference files
													{reference || refCount
														? ` (${model.references.startFrame ? start.length + end.length : refCount})`
														: ""}
												</Accordion.Control>
												<Accordion.Panel>
													<Stack gap="md">
														{model.references.startFrame ? (
															<>
																<GenerationReferences
																	label="Starting image"
																	kind="image"
																	max={1}
																	values={start}
																	onChange={setStart}
																	opened={opened}
																/>
																<GenerationReferences
																	label="Ending image (optional)"
																	kind="image"
																	max={1}
																	values={end}
																	onChange={setEnd}
																	opened={opened}
																/>
															</>
														) : (
															<>
																{model.references.images > 0 && (
																	<GenerationReferences
																		label="Reference images"
																		kind="image"
																		max={model.references.images}
																		values={images}
																		onChange={setImages}
																		opened={opened}
																	/>
																)}
																{model.references.videos > 0 && (
																	<GenerationReferences
																		label="Reference videos"
																		kind="video"
																		max={model.references.videos}
																		values={videos}
																		onChange={setVideos}
																		opened={opened}
																	/>
																)}
																{model.references.audios > 0 && (
																	<GenerationReferences
																		label="Reference audio"
																		kind="audio"
																		max={model.references.audios}
																		values={audios}
																		onChange={setAudios}
																		opened={opened}
																	/>
																)}
															</>
														)}
														{refError && (
															<Text size="sm" c="red">
																{model.references.startFrame
																	? "Choose a starting image."
																	: `Adjust your selection to fit this model’s reference limits (${model.references.total} total).`}
															</Text>
														)}
													</Stack>
												</Accordion.Panel>
											</Accordion.Item>
										)}
										<Accordion.Item value="advanced">
											<Accordion.Control>Generation options</Accordion.Control>
											<Accordion.Panel>
												<Stack gap="md">
													{advanced.map(fieldControl)}
													<Select
														label="Sensitive content"
														value={sensitive}
														onChange={(v) => setSensitive(v ?? "auto")}
														description="Automatic follows reference files."
														data={[
															{ value: "auto", label: "Automatic" },
															{ value: "yes", label: "Yes" },
															{ value: "no", label: "No" },
														]}
														comboboxProps={{ withinPortal: false }}
													/>
												</Stack>
											</Accordion.Panel>
										</Accordion.Item>
									</Accordion>
								)}
								{submit.isError && <Alert color="red">{errorMessage(submit.error)}</Alert>}
							</>
						)}
					</Stack>
				</div>
				<Group className="media-create-footer" justify="space-between">
					<Button variant="default" disabled={submit.isPending} onClick={onClose}>
						Close
					</Button>
					<Button
						type="submit"
						leftSection={kind === "image" ? <ImagePlus size={17} /> : <Film size={17} />}
						loading={submit.isPending}
						disabled={!model || model.available === false || !prompt.trim() || Boolean(refError)}
					>
						{kind === "image" ? "Create image" : "Create video"}
					</Button>
				</Group>
			</form>
		</Modal>
	)
}
