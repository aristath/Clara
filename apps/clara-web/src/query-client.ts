import { QueryClient } from "@tanstack/react-query"

export function createClaraQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: {
				refetchOnWindowFocus: false,
				retry: 1,
				staleTime: 10_000,
			},
		},
	})
}
