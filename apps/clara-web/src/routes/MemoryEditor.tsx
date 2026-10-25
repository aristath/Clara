import {
	Accordion,
	ActionIcon,
	Alert,
	Button,
	Checkbox,
	Group,
	Modal,
	Stack,
	TagsInput,
	Text,
	Textarea,
	TextInput,
} from "@mantine/core"
import { useMediaQuery } from "@mantine/hooks"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronLeft, ChevronRight, Save, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"
import { errorStatus, formatMemoryTime, type MemoryRecord } from "@clara/shared"
import { clara } from "../client"
import { CodeEditor } from "../components/CodeEditor"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { queryKeys } from "../query-keys"
import { MemoryEvidence } from "./MemoryEvidence"
import {
	categorizedMetadata,
	editableMetadata,
	errorMessage,
	memoryCategories,
	requiredContent,
	normalizeTags,
} from "./memory-utils"

type EditorAction = { kind: "close" | "delete" } | { kind: "navigate"; id: string }

const draftFor = (memory: MemoryRecord | null) => ({
	content: memory?.content ?? "",
	title: memory?.title ?? "",
	categories: memory ? memoryCategories(memory) : [],
	tags: Array.isArray(memory?.tags) ? memory.tags.filter((tag): tag is string => typeof tag === "string") : [],
	metadata: memory ? editableMetadata(memory) : "{}",
	replaceEvidence: false,
	originalAccount: "",
})
export function MemoryEditor({
	id,
	position,
	previous,
	next,
	onNavigate,
	onClose,
	onSaved,
	onDeleted,
}: {
	id: string | null
	position?: string
	previous?: string
	next?: string
	onNavigate: (id: string) => void
	onClose: () => void
	onSaved: (id: string, created: boolean) => Promise<void>
	onDeleted: (id: string) => Promise<void>
}) {
	const mobile = useMediaQuery("(max-width: 48em)")
	const [viewportHeight, setViewportHeight] = useState<number>()
	useEffect(() => {
		const viewport = window.visualViewport
		if (!mobile || !viewport) return
		const resize = () => setViewportHeight(viewport.height)
		resize()
		viewport.addEventListener("resize", resize)
		return () => viewport.removeEventListener("resize", resize)
	}, [mobile])
	const queryClient = useQueryClient()
	const detail = useQuery({
		queryKey: queryKeys.memory.detail(id),
		queryFn: () => clara.memory.get(id!),
		enabled: Boolean(id),
		retry: false,
	})
	const selected = detail.data ?? null
	const [applied, setApplied] = useState<MemoryRecord | null>(null)
	const [draft, setDraft] = useState(() => draftFor(null))
	const [sections, setSections] = useState<string[]>([])
	const [pendingAction, setPendingAction] = useState<EditorAction | null>(null)
	const [sourceOpen, setSourceOpen] = useState(false)
	const [notice, setNotice] = useState("")
	const dirty = JSON.stringify(draft) !== JSON.stringify(draftFor(applied))
	const changedElsewhere = dirty && selected && applied && selected.hash !== applied.hash
	function apply(memory: MemoryRecord) {
		setApplied(memory)
		setDraft(draftFor(memory))
	}
	if (selected && selected !== applied && (!applied || !dirty)) apply(selected)
	useEffect(() => {
		const beforeUnload = (event: BeforeUnloadEvent) => {
			if (dirty) event.preventDefault()
		}
		window.addEventListener("beforeunload", beforeUnload)
		return () => window.removeEventListener("beforeunload", beforeUnload)
	}, [dirty])
	const updateDraft = (patch: Partial<typeof draft>) => {
		setDraft((current) => ({ ...current, ...patch }))
		setNotice("")
	}
	const save = useMutation({
		mutationFn: async (_advance: boolean) => {
			const input = {
				content: requiredContent(draft.content),
				tags: normalizeTags(draft.tags),
				metadata: categorizedMetadata(draft.metadata, draft.categories),
				...(id || draft.title.trim() ? { title: draft.title.trim() } : {}),
			}
			if (!id)
				return {
					id: (
						await clara.memory.create({
							...input,
							...(draft.originalAccount.trim() ? { originalAccount: draft.originalAccount } : {}),
						})
					).id,
				}
			if (!applied?.hash) throw new Error("Reload this memory before saving")
			return clara.memory.update(id, {
				...input,
				expectedHash: applied.hash,
				...(draft.replaceEvidence
					? { originalAccount: draft.originalAccount.trim() ? draft.originalAccount : null }
					: {}),
			})
		},
		onSuccess: (result, advance) => {
			if ("content" in result) {
				apply(result)
				queryClient.setQueryData(queryKeys.memory.detail(id ?? result.id), result)
			}
			setNotice("Saved")
			void onSaved(result.id, !id).catch(() => setNotice("Saved. Refresh the list to see the update."))
			if (!id) onClose()
			else if (advance && next) onNavigate(next)
		},
		onError: async (error) => {
			if (id && errorStatus(error) === 409)
				await queryClient.invalidateQueries({ queryKey: queryKeys.memory.detail(id) })
		},
	})
	const remove = useMutation({
		mutationFn: () => clara.memory.delete(id!),
		onSuccess: async () => {
			setPendingAction(null)
			await onDeleted(id!)
		},
	})
	const busy = save.isPending || remove.isPending
	function leave(action: EditorAction) {
		if (busy || sourceOpen) return
		if (dirty || action.kind === "delete") setPendingAction(action)
		else if (action?.kind === "close") onClose()
		else if (action.kind === "navigate") onNavigate(action.id)
	}
	function confirmAction() {
		const action = pendingAction
		setPendingAction(null)
		if (action?.kind === "delete") remove.mutate()
		else if (action?.kind === "close") onClose()
		else if (action?.kind === "navigate") onNavigate(action.id)
	}
	return (
		<>
			<Modal
				opened
				onClose={() => leave({ kind: "close" })}
				title={id ? "Edit memory" : "New memory"}
				fullScreen={mobile}
				styles={{ content: mobile && viewportHeight ? { height: viewportHeight } : {} }}
				size="xl"
				classNames={{ content: "memory-editor", body: "memory-editor-body", header: "memory-editor-header" }}
				closeButtonProps={{ "aria-label": "Close memory editor", disabled: busy }}
				closeOnEscape={!pendingAction && !sourceOpen}
			>
				{id && detail.isLoading ? (
					<LoadingPane label="Loading memory" />
				) : id && detail.isError ? (
					<ErrorPane error={detail.error} onRetry={() => void detail.refetch()} />
				) : (
					<form
						className="memory-editor-form"
						onSubmit={(event) => {
							event.preventDefault()
							if (!busy) save.mutate(false)
						}}
						onKeyDown={(event) => {
							if (
								!sourceOpen &&
								(event.ctrlKey || event.metaKey) &&
								event.key === "Enter" &&
								!busy &&
								draft.content.trim()
							) {
								event.preventDefault()
								save.mutate(false)
							}
						}}
					>
						<div className="memory-editor-scroll">
							<Stack gap="md">
								{save.isError && (
									<Alert color="red" role="alert" title="Could not save">
										{errorMessage(save.error)}
									</Alert>
								)}
								{remove.isError && (
									<Alert color="red" role="alert">
										{errorMessage(remove.error)}
									</Alert>
								)}
								{changedElsewhere && (
									<Alert color="orange" title="Your draft is kept">
										<Text size="sm">
											This memory changed elsewhere. Compare the latest version before saving
											again.
										</Text>
										<details>
											<summary>Latest saved memory</summary>
											<Text className="memory-prose">{selected.content}</Text>
										</details>
										<Button variant="light" size="sm" mt="xs" onClick={() => apply(selected)}>
											Replace draft with latest
										</Button>
									</Alert>
								)}
								<Textarea
									{...(!id ? { "data-autofocus": true } : {})}
									label="Memory"
									description="Make this understandable on its own."
									value={draft.content}
									onChange={(event) => updateDraft({ content: event.currentTarget.value })}
									minRows={8}
									autosize
									readOnly={busy}
								/>
								<Accordion multiple value={sections} onChange={setSections}>
									<Accordion.Item value="labels">
										<Accordion.Control>Title and labels</Accordion.Control>
										<Accordion.Panel>
											<Stack gap="sm">
												<TextInput
													label="Title (optional)"
													value={draft.title}
													onChange={(e) => updateDraft({ title: e.currentTarget.value })}
													readOnly={busy}
												/>
												<TagsInput
													label="Category labels"
													value={draft.categories}
													onChange={(categories) => updateDraft({ categories })}
													disabled={busy}
													clearable
												/>
												<TagsInput
													label="Tags"
													value={draft.tags}
													onChange={(tags) => updateDraft({ tags })}
													disabled={busy}
													clearable
												/>
											</Stack>
										</Accordion.Panel>
									</Accordion.Item>
									<Accordion.Item value="sources">
										<Accordion.Control>Original accounts and sources</Accordion.Control>
										<Accordion.Panel>
											<Stack gap="sm">
												{selected && (
													<MemoryEvidence memory={selected} onOpenChange={setSourceOpen} />
												)}
												{id && (
													<Checkbox
														label="Replace attached evidence"
														checked={draft.replaceEvidence}
														onChange={(e) =>
															updateDraft({ replaceEvidence: e.currentTarget.checked })
														}
														disabled={busy}
													/>
												)}
												{(!id || draft.replaceEvidence) && (
													<Textarea
														label={
															id
																? "Replacement original account"
																: "Original account (optional)"
														}
														description={
															id
																? "Replaces attached accounts and references. Leave blank to clear them."
																: "Keep original words alongside the memory, if useful."
														}
														value={draft.originalAccount}
														onChange={(e) =>
															updateDraft({ originalAccount: e.currentTarget.value })
														}
														minRows={3}
														autosize
														readOnly={busy}
													/>
												)}
											</Stack>
										</Accordion.Panel>
									</Accordion.Item>
									<Accordion.Item value="metadata">
										<Accordion.Control>Metadata</Accordion.Control>
										<Accordion.Panel>
											{sections.includes("metadata") && (
												<CodeEditor
													disabled={busy}
													ariaLabel="Memory metadata JSON"
													value={draft.metadata}
													onChange={(metadata) => updateDraft({ metadata })}
													documentId={`${id ?? "new"}-metadata`}
													filename="metadata.json"
													language="json"
													minHeight="180px"
												/>
											)}
										</Accordion.Panel>
									</Accordion.Item>
									{selected && (
										<Accordion.Item value="details">
											<Accordion.Control>Record details</Accordion.Control>
											<Accordion.Panel>
												<Stack gap={4}>
													<Text size="sm">
														Created {formatMemoryTime(selected.created_at ?? null)}
													</Text>
													<Text size="sm">
														Updated {formatMemoryTime(selected.updated_at ?? null)}
													</Text>
													<Text size="sm" c="dimmed" className="memory-prose">
														{selected.id}
													</Text>
												</Stack>
											</Accordion.Panel>
										</Accordion.Item>
									)}
								</Accordion>
							</Stack>
						</div>
						<div className="memory-editor-footer">
							<Group justify="space-between" wrap="nowrap" gap="xs">
								<Group gap={2} wrap="nowrap">
									{id ? (
										<ActionIcon
											size={44}
											color="red"
											aria-label="Delete memory"
											onClick={() => leave({ kind: "delete" })}
											disabled={busy}
										>
											<Trash2 size={18} />
										</ActionIcon>
									) : (
										<Button
											variant="subtle"
											size="sm"
											onClick={() => leave({ kind: "close" })}
											disabled={busy}
										>
											Cancel
										</Button>
									)}
									{position && (
										<Text size="sm" c="dimmed">
											{position}
										</Text>
									)}
								</Group>
								<Group gap={4} wrap="nowrap">
									{(previous ?? next) && (
										<>
											<ActionIcon
												size={44}
												aria-label="Previous memory"
												disabled={!previous || busy}
												onClick={() => previous && leave({ kind: "navigate", id: previous })}
											>
												<ChevronLeft size={20} />
											</ActionIcon>
											<ActionIcon
												size={44}
												aria-label="Next memory"
												disabled={!next || busy}
												onClick={() => next && leave({ kind: "navigate", id: next })}
											>
												<ChevronRight size={20} />
											</ActionIcon>
										</>
									)}
									<Button
										type="submit"
										size="sm"
										leftSection={<Save size={16} />}
										loading={busy}
										disabled={!draft.content.trim() || (id ? !applied?.hash : false)}
									>
										Save
									</Button>
								</Group>
							</Group>
							{next && (
								<Button
									variant="light"
									size="sm"
									onClick={() => save.mutate(true)}
									disabled={!draft.content.trim() || busy || !applied?.hash}
								>
									Save and next
								</Button>
							)}
							{notice && !save.isError && (
								<Text role="status" size="sm" c="dimmed">
									{notice}
								</Text>
							)}
						</div>
					</form>
				)}
			</Modal>
			<Modal
				opened={pendingAction !== null}
				onClose={() => setPendingAction(null)}
				title={pendingAction?.kind === "delete" ? "Delete memory?" : "Discard changes?"}
				centered
				size="sm"
				zIndex={220}
			>
				<Stack>
					<Text size="sm">
						{pendingAction?.kind === "delete"
							? "This removes the memory from Clara’s collection."
							: "Your changes haven’t been saved. Keep editing or discard them to continue."}
					</Text>
					<Group justify="flex-end">
						<Button variant="default" size="sm" onClick={() => setPendingAction(null)}>
							Keep editing
						</Button>
						<Button
							color={pendingAction?.kind === "delete" ? "red" : "gray"}
							size="sm"
							onClick={confirmAction}
						>
							{pendingAction?.kind === "delete" ? "Delete memory" : "Discard changes"}
						</Button>
					</Group>
				</Stack>
			</Modal>
		</>
	)
}
