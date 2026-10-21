import { Button, Card, Checkbox, Group, Select, Stack, Text, Textarea, Title } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import type { ModelTemplateDocument } from "@clara/shared"
import { clara } from "../client"
import { CodeEditor } from "../components/CodeEditor"

const initialRequest = JSON.stringify(
	{
		messages: [
			{ role: "system", content: "You are a helpful assistant." },
			{ role: "user", content: "Hello" },
		],
		add_generation_prompt: true,
		chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
	},
	null,
	2,
)

export function ModelTemplateSettings({ onDirty }: { onDirty: (dirty: boolean) => void }) {
	const [model, setModel] = useState<string | null>(null)
	const inventory = useQuery({
		queryKey: ["model-templates", model],
		queryFn: () => clara.settings.modelTemplates(model ?? undefined),
		retry: false,
		refetchOnWindowFocus: false,
	})
	const document = inventory.data?.document ?? null
	const [loaded, setLoaded] = useState<ModelTemplateDocument | null>(null)
	const [template, setTemplate] = useState("")
	const [enabled, setEnabled] = useState(false)
	const [request, setRequest] = useState(initialRequest)
	const [prompt, setPrompt] = useState("")
	const [notice, setNotice] = useState("")
	const [busy, setBusy] = useState(false)
	// Reset the editor only when a different server revision is selected/published.
	if (document !== loaded) {
		setLoaded(document)
		setTemplate(document?.template ?? "")
		setEnabled(document?.enabled ?? false)
		setPrompt("")
	}
	const dirty = !!document && (document.template !== template || document.enabled !== enabled)
	useEffect(() => {
		onDirty(dirty)
		return () => onDirty(false)
	}, [dirty, onDirty])
	async function act(save: boolean) {
		if (!document) return
		setBusy(true)
		setNotice("")
		try {
			if (save) {
				await clara.settings.saveModelTemplate({
					model: document.model,
					template,
					enabled,
					revision: document.revision,
				})
				await inventory.refetch()
				setNotice(
					enabled
						? "Override saved. Applies on the next request."
						: "Override disabled. The model's template will be used.",
				)
			} else {
				const parsed: unknown = JSON.parse(request)
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
					throw new Error("Preview request must be a JSON object")
				const result = await clara.settings.previewModelTemplate({
					model: document.model,
					template,
					request: parsed,
				})
				setPrompt(result.prompt)
				setNotice(`Valid template · ${result.count.toLocaleString()} prompt tokens. No generation was run.`)
			}
		} catch (err) {
			setNotice(err instanceof Error ? err.message : "Template operation failed")
		} finally {
			setBusy(false)
		}
	}
	return (
		<Card className="panel settings-card">
			<Stack gap="sm">
				<Title order={2}>Model chat templates</Title>
				<Text size="sm" c="dimmed">
					Edit how each model receives messages, reasoning and tools. Copies live in Clara’s model-templates
					folder; model files stay untouched. Per-request overrides require vLLM with request templates
					enabled. Templates have their own Save button.
				</Text>
				<Select
					label="Template model"
					searchable
					allowDeselect={false}
					disabled={busy}
					value={model}
					data={(inventory.data?.models ?? []).map((m) => ({
						value: m.id,
						label: m.name,
						disabled: !m.supported,
					}))}
					onChange={(next) => {
						if (!dirty || window.confirm("Discard unsaved template changes?")) {
							setModel(next)
							setNotice("")
						}
					}}
				/>
				{inventory.isError && (
					<Text role="alert" c="red">
						{inventory.error.message}
					</Text>
				)}
				{inventory.isFetching && <Text size="sm">Loading template…</Text>}
				{document && (
					<>
						<Text size="xs" c="dimmed">
							{document.path}
						</Text>
						<Checkbox
							label="Use this template for this model"
							checked={enabled}
							disabled={busy}
							onChange={(event) => setEnabled(event.currentTarget.checked)}
						/>
						<Button
							variant="light"
							disabled={busy || !document.original}
							onClick={() => {
								setTemplate(document.original ?? "")
								setPrompt("")
							}}
						>
							Copy model template
						</Button>
						<CodeEditor
							value={template}
							onChange={setTemplate}
							documentId={document.model}
							filename="chat_template.jinja"
							language="jinja2"
							ariaLabel="Model chat template"
							disabled={busy}
						/>
						<Group>
							<Button loading={busy} disabled={!dirty || !template.trim()} onClick={() => void act(true)}>
								Save template
							</Button>
							<Button variant="light" disabled={busy || !template.trim()} onClick={() => void act(false)}>
								Validate and preview
							</Button>
						</Group>
						<Textarea
							label="Preview request (JSON)"
							description="Edit messages, tools and thinking options to exercise the template. Preview tokenizes only; it may load the selected model."
							value={request}
							disabled={busy}
							onChange={(event) => setRequest(event.currentTarget.value)}
							minRows={6}
							autosize
						/>
						{prompt && (
							<Textarea
								label="Rendered model prompt"
								value={prompt}
								readOnly
								minRows={8}
								maxRows={20}
								autosize
							/>
						)}
					</>
				)}
				{notice && (
					<Text role="status" size="sm">
						{notice}
					</Text>
				)}
			</Stack>
		</Card>
	)
}
