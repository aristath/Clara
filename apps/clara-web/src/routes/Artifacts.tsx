import { ActionIcon, Badge, Button, Card, Group, Image, SimpleGrid, Stack, Text, Title, Tooltip } from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Copy, ExternalLink, FileImage, RefreshCw, Upload } from "lucide-react"
import { useRef, useState } from "react"
import type { Asset } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane, errorMessage } from "../components/DataState"
import { queryKeys } from "../query-keys"

export function Artifacts() {
	const queryClient = useQueryClient()
	const fileInputRef = useRef<HTMLInputElement>(null)
	const [notice, setNotice] = useState("")
	const [copiedId, setCopiedId] = useState<string | null>(null)

	const assetsQuery = useQuery({
		queryKey: queryKeys.assets,
		queryFn: () => clara.assets.list(100),
		refetchInterval: 30_000,
	})

	const uploadMutation = useMutation({
		mutationFn: (file: File) => clara.assets.upload(file),
		onSuccess: async (asset) => {
			setNotice(`Uploaded ${asset.filename}`)
			await queryClient.invalidateQueries({ queryKey: queryKeys.assets })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	if (assetsQuery.isLoading) return <LoadingPane label="Loading artifacts" />
	if (assetsQuery.isError) return <ErrorPane error={assetsQuery.error} onRetry={() => void assetsQuery.refetch()} />

	const assets = assetsQuery.data ?? []

	async function copyMarkdown(asset: Asset) {
		const markdown = asset.mimeType.startsWith("image/")
			? `![${asset.filename}](${asset.url})`
			: `[${asset.filename}](${asset.url})`
		await navigator.clipboard.writeText(markdown)
		setCopiedId(asset.id)
		window.setTimeout(() => {
			setCopiedId((current) => (current === asset.id ? null : current))
		}, 1500)
	}

	function uploadSelected(files: FileList | null) {
		const file = files?.item(0)
		if (!file) return
		uploadMutation.mutate(file)
		if (fileInputRef.current) fileInputRef.current.value = ""
	}

	return (
		<Stack gap="md" className="artifacts-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Artifacts</Title>
					<Text c="dimmed" size="sm">
						{assets.length} assets in the local library
					</Text>
				</div>
				<Group gap="xs">
					<input
						ref={fileInputRef}
						type="file"
						accept="image/*"
						className="hidden-input"
						onChange={(event) => uploadSelected(event.currentTarget.files)}
					/>
					<Button
						leftSection={<Upload size={15} />}
						onClick={() => fileInputRef.current?.click()}
						loading={uploadMutation.isPending}
						variant="light"
					>
						Upload
					</Button>
					<Tooltip label="Refresh artifacts">
						<ActionIcon
							aria-label="Refresh artifacts"
							onClick={() => void assetsQuery.refetch()}
							variant="light"
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			{notice ? (
				<div className={notice.toLowerCase().includes("failed") ? "status-banner error" : "status-banner"}>
					{notice}
				</div>
			) : null}

			{assets.length === 0 ? (
				<Card className="panel">
					<div className="empty-state">
						<Text fw={800}>No artifacts yet</Text>
						<Text c="dimmed" size="sm">
							Generated and uploaded images will appear here.
						</Text>
					</div>
				</Card>
			) : (
				<SimpleGrid cols={{ base: 1, xs: 2, md: 3, lg: 4, xl: 5 }} spacing="md">
					{assets.map((asset) => (
						<ArtifactCard
							key={asset.id}
							asset={asset}
							copied={copiedId === asset.id}
							onCopy={() => void copyMarkdown(asset)}
						/>
					))}
				</SimpleGrid>
			)}
		</Stack>
	)
}

function ArtifactCard({ asset, copied, onCopy }: { asset: Asset; copied: boolean; onCopy: () => void }) {
	const isImage = asset.mimeType.startsWith("image/")
	const sizeKb = Math.max(1, Math.round(asset.sizeBytes / 1024))
	const dimensions = asset.width && asset.height ? `${asset.width}x${asset.height}` : null

	return (
		<Card className="panel artifact-card" p="sm">
			<Stack gap="sm">
				<a href={asset.url} target="_blank" rel="noreferrer" className="artifact-preview">
					{isImage ? (
						<Image src={asset.url} alt={asset.filename} fit="cover" radius={7} />
					) : (
						<div className="artifact-file-icon">
							<FileImage size={34} />
						</div>
					)}
				</a>
				<div className="min-w-0">
					<Text size="sm" fw={800} lineClamp={1}>
						{asset.filename}
					</Text>
					<Text size="xs" c="dimmed" lineClamp={1}>
						{asset.mimeType} · {sizeKb} KB{dimensions ? ` · ${dimensions}` : ""}
					</Text>
				</div>
				<Group justify="space-between" gap="xs" wrap="nowrap">
					<Badge size="xs" variant="light">
						{asset.source ?? "asset"}
					</Badge>
					<Group gap={4} wrap="nowrap">
						<Tooltip label={copied ? "Copied" : "Copy Markdown"}>
							<ActionIcon aria-label="Copy Markdown" size="sm" variant="light" onClick={onCopy}>
								<Copy size={14} />
							</ActionIcon>
						</Tooltip>
						<Tooltip label="Open artifact">
							<ActionIcon
								aria-label="Open artifact"
								size="sm"
								variant="light"
								component="a"
								href={asset.url}
								target="_blank"
							>
								<ExternalLink size={14} />
							</ActionIcon>
						</Tooltip>
					</Group>
				</Group>
			</Stack>
		</Card>
	)
}
