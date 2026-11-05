import { ActionIcon, Alert, Box, Button, Card, Group, Stack, Text, Tooltip } from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ExternalLink, QrCode, RefreshCw, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"
import { formatDateTime } from "@clara/shared"
import { pairingQrDataUrl } from "../features/connect/view"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { queryKeys } from "../query-keys"
import { NotificationSettings } from "../notifications/NotificationSettings"

/**
 * Connect — QR pairing and revocation for the Android web wrapper.
 *
 * Scan the QR with the Clara app to pair a phone — scanning IS the pairing
 * (the code carries a one-time token for THIS web session's user; no PIN,
 * no manual entry). The code is single-use and expires after 5 minutes;
 * refresh it with the button. Paired devices are listed below with
 * per-device + revoke-all controls (lost phone = credential compromise →
 * revoke here).
 */
export function Connect() {
	const queryClient = useQueryClient()

	const statusQuery = useQuery({
		queryKey: queryKeys.mobile.status,
		queryFn: clara.mobile.status,
		enabled: true,
	})
	const qrQuery = useQuery({
		queryKey: queryKeys.mobile.qr,
		queryFn: clara.mobile.qr,
		enabled: statusQuery.data?.enabled === true,
	})
	const devicesQuery = useQuery({
		queryKey: queryKeys.mobile.devices,
		queryFn: clara.mobile.devices,
	})

	const invalidate = () => {
		void queryClient.invalidateQueries({ queryKey: ["mobile"] })
	}

	const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
	useEffect(() => {
		const payload = qrQuery.data?.payload
		if (!payload) return
		let cancelled = false
		void pairingQrDataUrl(payload).then((url) => {
			if (!cancelled) setQrDataUrl(url)
		})
		return () => {
			cancelled = true
		}
	}, [qrQuery.data])

	const revokeMutation = useMutation({
		mutationFn: clara.mobile.revokeDevice,
		onSettled: invalidate,
	})
	const revokeAllMutation = useMutation({
		mutationFn: clara.mobile.revokeAllDevices,
		onSettled: invalidate,
	})

	if (statusQuery.isPending || devicesQuery.isPending) return <LoadingPane label="Loading connect…" />
	if (statusQuery.isError) {
		return <ErrorPane error={statusQuery.error} onRetry={() => void statusQuery.refetch()} />
	}

	const status = statusQuery.data
	const devices = devicesQuery.data?.devices ?? []

	return (
		<Stack gap="md" w="100%">
			<NotificationSettings />
			<Card withBorder padding="lg">
				<Stack gap="sm">
					<Group justify="space-between" wrap="nowrap">
						<Group gap="xs">
							<QrCode size={18} />
							<Text fw={600}>Pair a device</Text>
						</Group>
						<ActionIcon variant="subtle" onClick={() => invalidate()}>
							<RefreshCw size={16} />
						</ActionIcon>
					</Group>

					{status.enabled ? (
						<Stack gap="sm" align="center">
							{qrDataUrl ? (
								<img src={qrDataUrl} alt="Pairing QR code" width={280} height={280} />
							) : (
								<Box style={{ width: 280, height: 280, display: "grid", placeItems: "center" }}>
									<Text c="dimmed">Generating QR…</Text>
								</Box>
							)}
							{qrQuery.data?.payload ? (
								<Button
									component="a"
									href={qrQuery.data.payload}
									leftSection={<ExternalLink size={16} />}
								>
									Open Clara on this phone
								</Button>
							) : null}
							<Text size="sm" c="dimmed" ta="center">
								Scan the code from another screen, or open the link here. It's single-use and valid for
								5 minutes — refresh for a new one.
							</Text>
						</Stack>
					) : (
						<Alert color="yellow" title="Remote web access is not running">
							Configure the existing Cloudflare origin proxy and restart Clara after activation.
						</Alert>
					)}
				</Stack>
			</Card>

			<Card withBorder padding="lg">
				<Stack gap="sm">
					<Group justify="space-between" wrap="nowrap">
						<Text fw={600}>Paired devices ({devices.length})</Text>
						{devices.length > 0 && (
							<Tooltip label="Revoke every paired device">
								<Button
									color="red"
									variant="light"
									size="xs"
									leftSection={<Trash2 size={14} />}
									loading={revokeAllMutation.isPending}
									onClick={() => {
										if (window.confirm("Revoke ALL paired devices? They must pair again.")) {
											void revokeAllMutation.mutateAsync()
										}
									}}
								>
									Revoke all
								</Button>
							</Tooltip>
						)}
					</Group>

					{devices.length === 0 ? (
						<Text size="sm" c="dimmed">
							No devices paired yet.
						</Text>
					) : (
						<Stack gap="xs">
							{devices.map((device) => (
								<Group key={device.id} justify="space-between" wrap="nowrap">
									<Group gap="sm" wrap="nowrap">
										<Text
											size="sm"
											fw={500}
											style={{ textDecoration: device.revoked ? "line-through" : undefined }}
										>
											{device.label}
										</Text>
										<Text size="xs" c="dimmed">
											{device.user}
											{device.lastSeen
												? ` · seen ${formatDateTime(device.lastSeen)}`
												: " · never seen"}
											{device.revoked ? " · revoked" : ""}
										</Text>
									</Group>
									<ActionIcon
										variant="subtle"
										color="red"
										disabled={device.revoked}
										loading={revokeMutation.isPending && revokeMutation.variables === device.id}
										onClick={() => {
											if (window.confirm(`Revoke "${device.label}"? It must pair again.`)) {
												void revokeMutation.mutateAsync(device.id)
											}
										}}
									>
										<Trash2 size={14} />
									</ActionIcon>
								</Group>
							))}
						</Stack>
					)}
				</Stack>
			</Card>
		</Stack>
	)
}
