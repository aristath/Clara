import { Badge, Button, Card, Group, PasswordInput, SimpleGrid, Stack, Text, TextInput, Title } from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Save } from "lucide-react"
import { useMemo, useState } from "react"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { queryKeys } from "../query-keys"

export function Profile() {
	const queryClient = useQueryClient()
	const profileQuery = useQuery({
		queryKey: queryKeys.userProfile,
		queryFn: () => clara.users.me(),
	})
	const [label, setLabel] = useState("")
	const [pin, setPin] = useState("")
	const [pinConfirm, setPinConfirm] = useState("")
	const [message, setMessage] = useState("")

	// Load the editable fields when a fresh profile snapshot arrives (render-phase reset
	// per React's "adjusting state when data changes" guidance — avoids a cascading render).
	const [appliedProfile, setAppliedProfile] = useState(profileQuery.data)
	if (profileQuery.data && profileQuery.data !== appliedProfile) {
		setAppliedProfile(profileQuery.data)
		setLabel(profileQuery.data.label)
		setPin("")
		setPinConfirm("")
		setMessage("")
	}

	const labelDirty = Boolean(profileQuery.data && label.trim() !== profileQuery.data.label)
	const pinDirty = pin.length > 0 || pinConfirm.length > 0
	const pinValid = !pinDirty || (pin.length === 4 && pin === pinConfirm)
	const dirty = labelDirty || pinDirty
	const saveDisabled = !dirty || !label.trim() || !pinValid
	const status = useMemo(() => {
		if (!profileQuery.data) return null
		return profileQuery.data.pinConfigured ? (
			<Badge color="teal" variant="light">
				PIN set
			</Badge>
		) : (
			<Badge color="orange" variant="light">
				default PIN
			</Badge>
		)
	}, [profileQuery.data])

	const saveMutation = useMutation({
		mutationFn: () =>
			clara.users.updateMe({
				label: label.trim(),
				...(pin ? { pin } : {}),
			}),
		onSuccess: async (profile) => {
			setLabel(profile.label)
			setPin("")
			setPinConfirm("")
			setMessage("Saved")
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.users }),
				queryClient.invalidateQueries({ queryKey: queryKeys.userProfile }),
				queryClient.invalidateQueries({ queryKey: queryKeys.auth }),
			])
		},
		onError: (error) => setMessage(error instanceof Error ? error.message : "Save failed"),
	})

	if (profileQuery.isLoading || !profileQuery.data) return <LoadingPane label="Loading profile" />
	if (profileQuery.isError)
		return <ErrorPane error={profileQuery.error} onRetry={() => void profileQuery.refetch()} />

	function onPinChange(value: string, setter: (next: string) => void) {
		setter(value.replace(/\D/g, "").slice(0, 4))
		setMessage("")
	}

	return (
		<Stack gap="md">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Profile</Title>
					<Text c="dimmed" size="sm">
						{profileQuery.data.id}
					</Text>
				</div>
				<Group gap="xs">
					{status}
					<Button
						leftSection={<Save size={15} />}
						loading={saveMutation.isPending}
						disabled={saveDisabled}
						onClick={() => saveMutation.mutate()}
					>
						Save
					</Button>
				</Group>
			</Group>

			{message ? (
				<Text c={message === "Saved" ? "teal" : "red"} size="sm">
					{message}
				</Text>
			) : null}
			{pinDirty && !pinValid ? (
				<Text c="red" size="sm">
					PINs must match and use 4 digits.
				</Text>
			) : null}

			<SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
				<Card className="panel">
					<Stack gap="sm">
						<Title order={2}>Name</Title>
						<TextInput
							label="Display name"
							value={label}
							onChange={(event) => {
								setLabel(event.currentTarget.value)
								setMessage("")
							}}
						/>
					</Stack>
				</Card>
				<Card className="panel">
					<Stack gap="sm">
						<Title order={2}>PIN</Title>
						<PasswordInput
							label="New PIN"
							value={pin}
							onChange={(event) => onPinChange(event.currentTarget.value, setPin)}
							inputMode="numeric"
							maxLength={4}
						/>
						<PasswordInput
							label="Confirm PIN"
							value={pinConfirm}
							onChange={(event) => onPinChange(event.currentTarget.value, setPinConfirm)}
							inputMode="numeric"
							maxLength={4}
						/>
					</Stack>
				</Card>
			</SimpleGrid>
		</Stack>
	)
}
