package clara.app.ui.assistant

import clara.app.system.chat.ChatMsg
import clara.app.system.chat.ChatPart
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class AssistantVoiceConversationTest {
	@Test
	fun `voice turn listens submits speaks and returns to listening`() {
		val input = FakeInput()
		val output = FakeOutput()
		val transcripts = mutableListOf<String>()
		val submissions = mutableListOf<String>()
		val states = mutableListOf<AssistantVoiceState>()
		val conversation =
			AssistantVoiceConversation(
				input,
				output,
				onTranscript = transcripts::add,
				onSubmit = { submissions += it; true },
				onState = states::add,
			)

		conversation.start()
		assertEquals(AssistantVoicePhase.LISTENING, conversation.state.phase)
		input.partial("How is")
		input.finish("How is my day?")
		assertEquals(listOf("How is", "How is my day?"), transcripts)
		assertEquals(listOf("How is my day?"), submissions)
		assertEquals(AssistantVoicePhase.WAITING, conversation.state.phase)

		conversation.assistantResponse("### Today\n\nYou have **two** events.")
		assertEquals(listOf("Today You have two events."), output.spoken)
		assertEquals(AssistantVoicePhase.SPEAKING, conversation.state.phase)
		output.completeSpeech()
		assertEquals(AssistantVoicePhase.LISTENING, conversation.state.phase)
		assertEquals(
			listOf(
				AssistantVoicePhase.PREPARING,
				AssistantVoicePhase.LISTENING,
				AssistantVoicePhase.WAITING,
				AssistantVoicePhase.SPEAKING,
				AssistantVoicePhase.LISTENING,
			),
			states.map(AssistantVoiceState::phase),
		)
	}

	@Test
	fun `stop cancels every audio side and stale callbacks cannot restart listening`() {
		val input = FakeInput()
		val output = FakeOutput(prepareImmediately = false)
		var draft = "keep this"
		val conversation =
			AssistantVoiceConversation(input, output, { draft = it }, { true }, {})

		conversation.start(draft)
		conversation.stop()
		output.completePreparation()

		assertEquals(AssistantVoicePhase.OFF, conversation.state.phase)
		assertEquals("keep this", draft)
		assertEquals(1, input.cancelCount)
		assertEquals(1, output.stopCount)
		assertEquals(0, input.startCount)
	}

	@Test
	fun `speaking can be interrupted without ending explicit voice mode`() {
		val input = FakeInput()
		val output = FakeOutput()
		val conversation = AssistantVoiceConversation(input, output, {}, { true }, {})
		conversation.start()
		input.finish("Hello")
		conversation.assistantResponse("Hello back")

		conversation.act()

		assertEquals(AssistantVoicePhase.LISTENING, conversation.state.phase)
		assertTrue(conversation.state.enabled)
		assertEquals(2, input.startCount)
		assertEquals(1, output.stopCount)
	}

	@Test
	fun `recognition and output failures stay visible and retryable`() {
		val input = FakeInput()
		val output = FakeOutput()
		val conversation = AssistantVoiceConversation(input, output, {}, { true }, {})
		conversation.start()
		input.fail("No speech")
		assertEquals(AssistantVoiceState(AssistantVoicePhase.ERROR, "No speech"), conversation.state)

		conversation.act()
		assertEquals(AssistantVoicePhase.LISTENING, conversation.state.phase)
		input.finish("Try again")
		conversation.assistantResponse("Response")
		output.failSpeech()
		assertEquals(AssistantVoicePhase.ERROR, conversation.state.phase)
		assertTrue(conversation.state.message!!.contains("couldn’t speak"))
	}

	@Test
	fun `markdown speech prose omits code and chunking respects engine bounds`() {
		val prose =
			spokenAssistantText(
				"""## Result

				- Read [the report](https://example.test).
				```kotlin
				secret()
				```
				""".trimIndent(),
			)
		assertEquals("Result Read the report. Code omitted.", prose)
		val chunks = splitSpeechText("First sentence. Second sentence is longer.", 20)
		assertEquals("First sentence.", chunks.first())
		assertTrue(chunks.all { it.length <= 20 })
		assertEquals("First sentence. Second sentence is longer.", chunks.joinToString(" "))
		assertFalse(splitSpeechText("   ", 20).isNotEmpty())
	}

	@Test
	fun `assistant speech selects prose and never reads tool or thinking detail`() {
		val response =
			ChatMsg(
				id = "answer",
				role = "assistant",
				content = "legacy fallback must not leak",
				createdAt = 1,
				parts =
					listOf(
						ChatPart.Thinking("private reasoning"),
						ChatPart.Tool("calendar", "private arguments", result = false, error = false),
						ChatPart.Text("Your meeting starts at **three**."),
						ChatPart.Tool("calendar", "private result", result = true, error = false),
					),
			)
		assertEquals("Your meeting starts at **three**.", assistantVoiceText(response))
		assertEquals(
			"",
			assistantVoiceText(
				response.copy(
					content = "(performed a tool call)",
					parts = response.parts.filterNot { it is ChatPart.Text },
				),
			),
		)
	}

	private class FakeInput : AssistantVoiceInput {
		var startCount = 0
		var cancelCount = 0
		private var partial: ((String) -> Unit)? = null
		private var final: ((String) -> Unit)? = null
		private var error: ((String) -> Unit)? = null

		override fun start(
			prefix: String,
			onPartial: (String) -> Unit,
			onFinal: (String) -> Unit,
			onError: (String) -> Unit,
		): Result<Unit> {
			startCount += 1
			partial = onPartial
			final = onFinal
			error = onError
			return Result.success(Unit)
		}

		override fun finish() = Unit

		override fun cancel() {
			cancelCount += 1
			partial = null
			final = null
			error = null
		}

		override fun destroy() = cancel()

		fun partial(text: String) = checkNotNull(partial)(text)
		fun finish(text: String) = checkNotNull(final)(text)
		fun fail(message: String) = checkNotNull(error)(message)
	}

	private class FakeOutput(
		private val prepareImmediately: Boolean = true,
	) : AssistantVoiceOutput {
		val spoken = mutableListOf<String>()
		var stopCount = 0
		private var preparation: ((Result<Unit>) -> Unit)? = null
		private var completion: ((Result<Unit>) -> Unit)? = null

		override fun prepare(onComplete: (Result<Unit>) -> Unit) {
			if (prepareImmediately) onComplete(Result.success(Unit)) else preparation = onComplete
		}

		override fun speak(
			text: String,
			onComplete: (Result<Unit>) -> Unit,
		) {
			spoken += text
			completion = onComplete
		}

		override fun stop() {
			stopCount += 1
			completion = null
		}

		override fun destroy() = stop()

		fun completePreparation() = checkNotNull(preparation)(Result.success(Unit))
		fun completeSpeech() = checkNotNull(completion)(Result.success(Unit))
		fun failSpeech() = checkNotNull(completion)(Result.failure(IllegalStateException("failed")))
	}
}
