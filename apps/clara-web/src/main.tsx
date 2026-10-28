import "@mantine/core/styles.css"
import "@mantine/notifications/styles.css"
import "./styles.css"

import { MantineProvider } from "@mantine/core"
import { Notifications } from "@mantine/notifications"
import { QueryClientProvider } from "@tanstack/react-query"
import React from "react"
import ReactDOM from "react-dom/client"
import { BrowserRouter } from "react-router"
import { App } from "./App"
import { AuthGate } from "./components/AuthGate"
import { configureClaraClient } from "./client"
import { createClaraQueryClient } from "./query-client"
import { loadRuntimeConfig } from "./runtime-config"
import { installRouteRecovery } from "./route-recovery"
import { theme } from "./theme"

installRouteRecovery()
const queryClient = createClaraQueryClient()
const runtimeConfig = await loadRuntimeConfig()
configureClaraClient(runtimeConfig)

ReactDOM.createRoot(document.getElementById("root")!).render(
	<React.StrictMode>
		<QueryClientProvider client={queryClient}>
			<MantineProvider defaultColorScheme="dark" theme={theme}>
				<Notifications position="top-right" />
				<BrowserRouter basename={runtimeConfig.routerBasePath || undefined}>
					<AuthGate>
						<App />
					</AuthGate>
				</BrowserRouter>
			</MantineProvider>
		</QueryClientProvider>
	</React.StrictMode>,
)
