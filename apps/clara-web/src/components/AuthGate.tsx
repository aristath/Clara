import { AuthContext } from "./auth-context"
import { Button, Card, Center, Group, PasswordInput, Select, Stack, Text, Title } from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { LogIn } from "lucide-react"
import { useMemo, useState, type ReactNode } from "react"
import { ClaraApiError } from "@clara/shared"
import { clara } from "../client"
import { formatTime } from "../format"
import { ErrorPane, LoadingPane } from "./DataState"
import { queryKeys } from "../query-keys"
import { writeStoredActiveSessionId } from "../session-storage"
import { NotificationRegistration } from "../notifications/NotificationSettings"

interface AuthGateProps {
	children: ReactNode
}

export function AuthGate({ children }: AuthGateProps) {
	const queryClient = useQueryClient()
	const authQuery = useQuery({
		queryKey: queryKeys.auth,
		queryFn: () => clara.auth.status(),
		retry: false,
	})

	if (authQuery.isLoading) return <LoadingPane label="Loading" />
	if (authQuery.isError) return <ErrorPane error={authQuery.error} onRetry={() => void authQuery.refetch()} />
	if (!authQuery.data?.authenticated) {
		return (
			<LoginView
				users={authQuery.data?.users ?? []}
				onLoggedIn={async () => {
					writeStoredActiveSessionId(null)
					queryClient.clear()
					await authQuery.refetch()
				}}
			/>
		)
	}
	return (
		<AuthContext.Provider value={authQuery.data}>
			<NotificationRegistration userId={authQuery.data.activeUserId} />
			{children}
		</AuthContext.Provider>
	)
}

interface LoginViewProps {
	users: { id: string; label: string }[]
	onLoggedIn: () => Promise<void>
}

function LoginView({ users, onLoggedIn }: LoginViewProps) {
	const [userId, setUserId] = useState<string | null>(users[0]?.id ?? null)
	const [pin, setPin] = useState("")
	const [message, setMessage] = useState("")
	const userOptions = useMemo(() => users.map((user) => ({ value: user.id, label: user.label })), [users])
	const loginMutation = useMutation({
		mutationFn: () => clara.auth.login(userId ?? "", pin),
		onSuccess: async () => {
			setMessage("")
			await onLoggedIn()
		},
		onError: (error) => setMessage(loginErrorMessage(error)),
	})

	// Default to the first user once the list loads. Render-phase guard (not an effect):
	// once `userId` is set the condition is false, so it self-stabilizes with no extra render.
	if (!userId && users[0]) setUserId(users[0].id)

	function submit() {
		if (!userId || pin.length !== 4 || loginMutation.isPending) return
		loginMutation.mutate()
	}

	return (
		<Center className="login-screen">
			<Card className="panel login-card">
				<Stack gap="md">
					<div>
						<Title order={1}>Clara</Title>
						<Text c="dimmed" size="sm">
							runtime console
						</Text>
					</div>
					<Select
						label="Username"
						data={userOptions}
						value={userId}
						onChange={setUserId}
						disabled={loginMutation.isPending || users.length === 0}
					/>
					<PasswordInput
						label="PIN"
						value={pin}
						onChange={(event) => {
							setPin(event.currentTarget.value.replace(/\D/g, "").slice(0, 4))
							setMessage("")
						}}
						onKeyDown={(event) => {
							if (event.key === "Enter") submit()
						}}
						inputMode="numeric"
						maxLength={4}
						disabled={loginMutation.isPending}
					/>
					{message ? (
						<Text c="red" size="sm">
							{message}
						</Text>
					) : null}
					<Group justify="flex-end">
						<Button
							leftSection={<LogIn size={15} />}
							loading={loginMutation.isPending}
							disabled={!userId || pin.length !== 4}
							onClick={submit}
						>
							Login
						</Button>
					</Group>
				</Stack>
			</Card>
		</Center>
	)
}

function loginErrorMessage(error: unknown): string {
	if (!(error instanceof ClaraApiError)) return error instanceof Error ? error.message : "Login failed"
	try {
		const body = JSON.parse(error.body) as Record<string, unknown>
		if (body.status === "locked" && typeof body.lockedUntil === "number") {
			return `Locked until ${formatTime(body.lockedUntil)}`
		}
		if (typeof body.remainingAttempts === "number") {
			return `Wrong PIN. ${body.remainingAttempts} attempt${body.remainingAttempts === 1 ? "" : "s"} left.`
		}
	} catch {
		// Use the API error below.
	}
	return error.message
}
