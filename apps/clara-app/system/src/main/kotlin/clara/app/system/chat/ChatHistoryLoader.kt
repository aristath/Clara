package clara.app.system.chat

import clara.app.system.sync.ChatHistoryCacheState

data class ChatHistoryPage(
	val rows: Map<String, String>,
	val nextBeforeId: Long?,
)

/**
 * Fills one conversation's local cache newest-first. Each applied page stores
 * its continuation atomically, so a killed process resumes instead of
 * repeating or discarding useful history.
 */
suspend fun loadChatHistoryUntilComplete(
	readState: () -> ChatHistoryCacheState,
	fetchAndCommitPage: suspend (beforeId: Long?) -> ChatHistoryPage,
	onPageVisible: () -> Unit = {},
): Int {
	var state = readState()
	if (state.complete) return 0
	var requests = 0
	while (!state.complete) {
		val beforeId = state.nextBeforeId.takeIf { state.started }
		val page = fetchAndCommitPage(beforeId)
		require(page.nextBeforeId == null || page.nextBeforeId > 0) { "Invalid chat history continuation" }
		if (beforeId != null && page.nextBeforeId != null) {
			require(page.nextBeforeId < beforeId) { "Chat history pagination made no progress" }
		}
		requests += 1
		onPageVisible()
		state = readState()
		require(state.started) { "Chat history page was not checkpointed" }
		if (page.nextBeforeId == null) require(state.complete) { "Completed chat history was not checkpointed" }
	}
	return requests
}
