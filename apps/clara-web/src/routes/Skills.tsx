import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Group,
	ScrollArea,
	Stack,
	Switch,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Ban, FilePlus2, RefreshCw, RotateCcw, Save, Trash2, Undo2 } from "lucide-react"
import { useState } from "react"
import type { SkillInput, SkillRecord } from "@clara/shared"
import { clara } from "../client"
import { CodeEditor } from "../components/CodeEditor"
import { ErrorPane, LoadingPane, errorMessage } from "../components/DataState"
import { queryKeys } from "../query-keys"

export function Skills() {
	const queryClient = useQueryClient()
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const [draftSkillId, setDraftSkillId] = useState("")
	const [draftName, setDraftName] = useState("")
	const [draftDescription, setDraftDescription] = useState("")
	const [draftContent, setDraftContent] = useState("")
	const [draftDisabled, setDraftDisabled] = useState(false)
	const [notice, setNotice] = useState("")

	const skillsQuery = useQuery({
		queryKey: queryKeys.skills,
		queryFn: () => clara.skills.list(),
	})
	const skills = skillsQuery.data ?? []
	const activeId =
		selectedId && skills.some((skill) => skill.id === selectedId) ? selectedId : (skills[0]?.id ?? null)
	const selected = skills.find((skill) => skill.id === activeId) ?? null

	// Load the active skill into the editable draft when the selection changes. Done during
	// render (not an effect) per React's "adjusting state when data changes" guidance; the
	// `draftSkillId` guards make it self-stabilizing with no cascading re-render.
	if (!selected) {
		if (draftSkillId !== "") {
			setDraftSkillId("")
			setDraftName("")
			setDraftDescription("")
			setDraftContent("")
			setDraftDisabled(false)
		}
	} else if (draftSkillId !== selected.id) {
		applySkillToDraft(selected)
	}

	const dirty = Boolean(
		selected &&
		(draftName !== selected.name ||
			draftDescription !== selected.description ||
			draftContent !== selected.content ||
			draftDisabled !== Boolean(selected.disabled)),
	)

	const createMutation = useMutation({
		mutationFn: () =>
			clara.skills.create({
				name: "new-skill",
				description: "Describe when this skill should be used.",
				content: "# New Skill\n\nDescribe the repeatable procedure this skill teaches.",
			}),
		onSuccess: async (skill) => {
			setNotice("Created")
			setSelectedId(skill.id)
			applySkillToDraft(skill)
			await queryClient.invalidateQueries({ queryKey: queryKeys.skills })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!selected) throw new Error("No skill selected")
			const input: SkillInput = {
				name: draftName,
				description: draftDescription,
				content: draftContent,
				disabled: draftDisabled,
			}
			return await clara.skills.save(selected.id, input)
		},
		onSuccess: async (skill) => {
			setNotice("Saved")
			setSelectedId(skill.id)
			applySkillToDraft(skill)
			queryClient.setQueryData<SkillRecord[]>(queryKeys.skills, (current = []) =>
				current.map((item) => (item.id === skill.id ? skill : item)),
			)
			await queryClient.invalidateQueries({ queryKey: queryKeys.skills })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const deleteMutation = useMutation({
		mutationFn: async (skill: SkillRecord) => {
			await clara.skills.delete(skill.id)
			return skill
		},
		onSuccess: async (skill) => {
			setNotice(skill.hasCore ? "Disabled" : "Deleted")
			if (skill.hasCore) setDraftSkillId("")
			else setSelectedId(null)
			await queryClient.invalidateQueries({ queryKey: queryKeys.skills })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const resetOverlayMutation = useMutation({
		mutationFn: async (skill: SkillRecord) => {
			await clara.skills.reset(skill.id)
			return skill.id
		},
		onSuccess: async (skillId) => {
			setNotice("Reset")
			setDraftSkillId("")
			setSelectedId(skillId)
			await queryClient.invalidateQueries({ queryKey: queryKeys.skills })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	if (skillsQuery.isLoading) return <LoadingPane label="Loading skills" />
	if (skillsQuery.isError) return <ErrorPane error={skillsQuery.error} onRetry={() => void skillsQuery.refetch()} />

	const groups = groupSkills(skills)
	const saving =
		createMutation.isPending || saveMutation.isPending || deleteMutation.isPending || resetOverlayMutation.isPending

	function applySkillToDraft(skill: SkillRecord) {
		setDraftSkillId(skill.id)
		setDraftName(skill.name)
		setDraftDescription(skill.description)
		setDraftContent(skill.content)
		setDraftDisabled(Boolean(skill.disabled))
	}

	function selectSkill(id: string) {
		if (id === activeId) return
		if (dirty && selected && !confirm(`Discard unsaved changes to "${selected.name}"?`)) return
		setNotice("")
		setDraftSkillId("")
		setSelectedId(id)
	}

	function resetDraft() {
		if (!selected) return
		applySkillToDraft(selected)
		setNotice("")
	}

	function deleteSelected() {
		if (!selected) return
		const message = selected.hasCore ? "Disable this bundled skill locally?" : `Delete skill "${selected.name}"?`
		if (!confirm(message)) return
		deleteMutation.mutate(selected)
	}

	function resetSelectedOverlay() {
		if (!selected?.hasOverlay) return
		if (!confirm(`Remove local override for "${selected.name}"?`)) return
		resetOverlayMutation.mutate(selected)
	}

	return (
		<Stack gap="md" className="skills-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Skills</Title>
					<Text c="dimmed" size="sm">
						{skills.length} configured skills
					</Text>
				</div>
				<Group gap="xs">
					<Button
						leftSection={<FilePlus2 size={15} />}
						onClick={() => createMutation.mutate()}
						loading={createMutation.isPending}
						variant="light"
					>
						New
					</Button>
					<Tooltip label="Refresh skills">
						<ActionIcon
							aria-label="Refresh skills"
							onClick={() => void skillsQuery.refetch()}
							variant="light"
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			<div className="skills-layout">
				<Card className="panel skills-list-panel">
					<ScrollArea h="100%">
						<Stack gap="md">
							{groups.map(([label, items]) => (
								<Stack gap="xs" key={label}>
									<Group justify="space-between">
										<Text size="xs" fw={800} c="dimmed" tt="uppercase">
											{label}
										</Text>
										<Badge variant="light">{items.length}</Badge>
									</Group>
									{items.map((skill) => (
										<button
											key={skill.id}
											className={skill.id === activeId ? "list-row active" : "list-row"}
											type="button"
											onClick={() => selectSkill(skill.id)}
										>
											<Group justify="space-between" wrap="nowrap" align="flex-start">
												<div className="min-w-0">
													<Text size="sm" fw={700} lineClamp={1}>
														{skill.name}
													</Text>
													<Text size="xs" c="dimmed" lineClamp={2}>
														{skill.description || skill.id}
													</Text>
												</div>
												<Stack gap={4} align="flex-end">
													<Badge
														size="xs"
														variant="light"
														color={
															skill.disabled
																? "gray"
																: skill.source === "overlay"
																	? "orange"
																	: "teal"
														}
													>
														{skill.disabled ? "disabled" : skill.source}
													</Badge>
													{skill.hasCore && skill.hasOverlay ? (
														<Badge size="xs" variant="outline">
															override
														</Badge>
													) : null}
												</Stack>
											</Group>
										</button>
									))}
								</Stack>
							))}
							{skills.length === 0 ? (
								<Text c="dimmed" size="sm">
									No skills yet.
								</Text>
							) : null}
						</Stack>
					</ScrollArea>
				</Card>

				<Card className="panel skills-editor-panel">
					{selected ? (
						<>
							<Group className="skills-toolbar" justify="space-between" align="center">
								<div className="min-w-0">
									<Title order={2}>{selected.id}</Title>
									<Text size="xs" c="dimmed" lineClamp={1}>
										{selected.source}
										{selected.hasCore && selected.hasOverlay ? " override" : ""}
									</Text>
								</div>
								<Group gap="xs">
									{dirty ? (
										<Badge color="orange" variant="light">
											unsaved
										</Badge>
									) : null}
									{selected.disabled ? (
										<Badge color="gray" variant="light">
											disabled
										</Badge>
									) : null}
									<Badge color={selected.source === "overlay" ? "orange" : "teal"} variant="light">
										{selected.source}
									</Badge>
								</Group>
							</Group>

							<Group className="skills-actions" justify="space-between">
								<Group gap="xs">
									{selected.hasOverlay ? (
										<Button
											leftSection={<Undo2 size={15} />}
											onClick={resetSelectedOverlay}
											loading={resetOverlayMutation.isPending}
											disabled={saving}
											variant="light"
										>
											Reset Overlay
										</Button>
									) : null}
									<Button
										color="red"
										leftSection={selected.hasCore ? <Ban size={15} /> : <Trash2 size={15} />}
										onClick={deleteSelected}
										loading={deleteMutation.isPending}
										disabled={saving}
										variant="light"
									>
										{selected.hasCore ? "Disable" : "Delete"}
									</Button>
								</Group>
								<Group gap="xs">
									<Button
										leftSection={<RotateCcw size={15} />}
										onClick={resetDraft}
										disabled={!dirty || saving}
										variant="subtle"
									>
										Reset
									</Button>
									<Button
										leftSection={<Save size={15} />}
										onClick={() => saveMutation.mutate()}
										loading={saveMutation.isPending}
										disabled={!dirty || saving}
									>
										Save
									</Button>
								</Group>
							</Group>

							{notice ? (
								<div
									className={
										notice.toLowerCase().includes("failed")
											? "status-banner error"
											: "status-banner"
									}
								>
									{notice}
								</div>
							) : null}

							<div className="skills-editor-body">
								<div className="skills-form-pane">
									<TextInput
										label="Name"
										value={draftName}
										onChange={(event) => setDraftName(event.currentTarget.value)}
									/>
									<Textarea
										label="Description"
										value={draftDescription}
										onChange={(event) => setDraftDescription(event.currentTarget.value)}
										minRows={5}
										autosize
									/>
									<Switch
										label="Disabled locally"
										checked={draftDisabled}
										onChange={(event) => setDraftDisabled(event.currentTarget.checked)}
									/>
									<Card withBorder radius={7} p="sm" className="skills-meta-card">
										<Stack gap={6}>
											<MetaRow label="Core" value={selected.hasCore ? "yes" : "no"} />
											<MetaRow label="Overlay" value={selected.hasOverlay ? "yes" : "no"} />
											<MetaRow label="Source" value={selected.source} />
										</Stack>
									</Card>
								</div>
								<div className="skills-code-pane">
									<Text size="xs" fw={800} c="dimmed" tt="uppercase">
										Instructions
									</Text>
									<CodeEditor
										value={draftContent}
										onChange={setDraftContent}
										documentId={selected.id}
										filename="SKILL.md"
										language="markdown"
										ariaLabel="Skill instructions"
										fillHeight
									/>
								</div>
							</div>
						</>
					) : (
						<div className="empty-state">
							<Text fw={800}>No skill selected</Text>
							<Text c="dimmed" size="sm">
								Create or select a skill to edit its instructions.
							</Text>
						</div>
					)}
				</Card>
			</div>
		</Stack>
	)
}

function groupSkills(skills: SkillRecord[]): [string, SkillRecord[]][] {
	const disabled = skills.filter((skill) => skill.disabled)
	const overlays = skills.filter((skill) => !skill.disabled && skill.source === "overlay")
	const core = skills.filter((skill) => !skill.disabled && skill.source === "core")
	return [
		["Overlay", overlays] as [string, SkillRecord[]],
		["Core", core] as [string, SkillRecord[]],
		["Disabled", disabled] as [string, SkillRecord[]],
	].filter(([, items]) => items.length > 0)
}

function MetaRow({ label, value }: { label: string; value: string }) {
	return (
		<Group justify="space-between" gap="sm" wrap="nowrap">
			<Text size="xs" c="dimmed" tt="uppercase">
				{label}
			</Text>
			<Text size="sm" fw={700}>
				{value}
			</Text>
		</Group>
	)
}
