import { Alert, Button, Stack, Text } from "@mantine/core"
import { Component, useEffect, type ErrorInfo, type ReactNode } from "react"
import { markRouteLoaded } from "../route-recovery"

/** Keep the shell and navigation available if a route import or render fails. */
export class RouteErrorBoundary extends Component<
	{ children: ReactNode; path: string },
	{ failed: boolean; path: string }
> {
	state = { failed: false, path: this.props.path }

	static getDerivedStateFromProps(props: { path: string }, state: { path: string }) {
		return props.path === state.path ? null : { failed: false, path: props.path }
	}

	static getDerivedStateFromError() {
		return { failed: true }
	}

	componentDidCatch(error: Error, info: ErrorInfo) {
		console.error("Page could not be opened", error, info)
	}

	render() {
		if (!this.state.failed) return this.props.children
		return (
			<Alert color="red" title="This page could not be opened">
				<Stack gap="sm">
					<Text size="sm">Reload to try again, or use navigation to open another page.</Text>
					<Button onClick={() => window.location.reload()}>Reload page</Button>
				</Stack>
			</Alert>
		)
	}
}

/** Inside Suspense: a loading fallback or failed import must not reset the reload guard. */
export function RouteLoaded({ path }: { path: string }) {
	useEffect(markRouteLoaded, [path])
	return null
}
