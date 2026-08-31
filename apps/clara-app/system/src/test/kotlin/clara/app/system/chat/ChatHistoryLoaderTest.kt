package clara.app.system.chat

import clara.app.system.sync.ChatHistoryCacheState
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class ChatHistoryLoaderTest {
	@Test
	fun `opening a fully cached conversation performs no network read`() =
		runTest {
			var networkReads = 0
			val requests =
				loadChatHistoryUntilComplete(
					readState = { ChatHistoryCacheState(started = true, complete = true, nextBeforeId = null) },
					fetchAndCommitPage = {
						networkReads += 1
						ChatHistoryPage(emptyMap(), null)
					},
				)

			assertEquals(0, requests)
			assertEquals(0, networkReads)
		}

	@Test
	fun `an uncached conversation shows its newest page then fills the rest in order`() =
		runTest {
			var state = ChatHistoryCacheState(started = false, complete = false, nextBeforeId = null)
			val requestedBeforeIds = mutableListOf<Long?>()
			val visiblePages = mutableListOf<List<String>>()
			val pages =
				mapOf(
					null to ChatHistoryPage(mapOf("messages:3" to "newest"), 3),
					3L to ChatHistoryPage(mapOf("messages:1" to "oldest", "messages:2" to "middle"), null),
				)

			val requests =
				loadChatHistoryUntilComplete(
					readState = { state },
					fetchAndCommitPage = { beforeId ->
						requestedBeforeIds += beforeId
						val page = requireNotNull(pages[beforeId])
						state = ChatHistoryCacheState(started = true, complete = page.nextBeforeId == null, nextBeforeId = page.nextBeforeId)
						page
					},
					onPageVisible = { visiblePages += requestedBeforeIds.map { it?.toString() ?: "newest" } },
				)

			assertEquals(2, requests)
			assertEquals(listOf(null, 3L), requestedBeforeIds)
			assertEquals(listOf(listOf("newest"), listOf("newest", "3")), visiblePages)
			assertEquals(true, state.complete)
		}

	@Test
	fun `a connection failure resumes from the last durable page`() =
		runTest {
			var state = ChatHistoryCacheState(started = false, complete = false, nextBeforeId = null)
			val firstRequested = mutableListOf<Long?>()
			assertFailsWith<IllegalStateException> {
				loadChatHistoryUntilComplete(
					readState = { state },
					fetchAndCommitPage = { beforeId ->
						firstRequested += beforeId
						if (beforeId != null) error("Clara unavailable")
						ChatHistoryPage(mapOf("messages:50" to "newest"), 50).also { page ->
							state = ChatHistoryCacheState(started = true, complete = false, nextBeforeId = page.nextBeforeId)
						}
					},
				)
			}
			assertEquals(listOf(null, 50L), firstRequested)

			val resumed = mutableListOf<Long?>()
			loadChatHistoryUntilComplete(
				readState = { state },
				fetchAndCommitPage = { beforeId ->
					resumed += beforeId
					ChatHistoryPage(mapOf("messages:1" to "oldest"), null).also {
						state = ChatHistoryCacheState(started = true, complete = true, nextBeforeId = null)
					}
				},
			)

			assertEquals(listOf<Long?>(50L), resumed)
		}
}
