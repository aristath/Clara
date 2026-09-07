package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class SensitiveSettingsDraftsTest {
	@Test
	fun memoryDraftRoundTripsCredentialsAndVectorConfiguration() {
		val draft =
			MemoryStoreDraft(
				userId = "user-1",
				collectionName = "phone_memories",
				vectorStoreProvider = "pgvector",
				vectorStoreConfig = "{\"host\":\"db\",\"password\":\"vector-secret\"}",
				embedderProvider = "openai",
				embeddingModel = "embed",
				embeddingBaseUrl = "https://embed.invalid/v1",
				embeddingApiKey = "embedding-secret",
				embeddingApiKeyConfigured = true,
				embeddingDims = "768",
				llmProvider = "openai",
				llmModel = "memory-model",
				llmBaseUrl = "https://memory.invalid/v1",
				llmApiKey = "llm-secret",
				llmApiKeyConfigured = true,
				disableHistory = true,
				infer = false,
				duplicateThreshold = "0.96",
			)

		assertEquals(draft, parseStoredMemoryStoreDraft(storedMemoryStoreDraft(draft)))
		assertNull(parseStoredMemoryStoreDraft("not-json"))
	}

	@Test
	fun mcpDraftRoundTripsWriteOnlyValuesAndRemovalState() {
		val draft =
			McpServerDraft(
				originalName = "private",
				name = "private-v2",
				title = "Private records",
				description = "Read private account records",
				transport = "http",
				endpoint = "https://mcp.invalid",
				headers =
					listOf(
						McpVariableDraft("Authorization", "Authorization", "Bearer replacement", configured = true),
						McpVariableDraft("X-Old", "X-Old", "", configured = false, removed = true),
					),
			)

		assertEquals(draft, parseStoredMcpServerDraft(storedMcpServerDraft(draft)))
		assertNull(parseStoredMcpServerDraft("not-json"))
	}
}
