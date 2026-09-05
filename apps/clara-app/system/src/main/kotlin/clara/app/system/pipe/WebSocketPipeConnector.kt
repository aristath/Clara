package clara.app.system.pipe

import clara.pipe.core.frames.FrameParser
import clara.pipe.core.frames.encodeFrame
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

class WebSocketPipeConnector(
	private val scope: CoroutineScope,
	val endpoint: BoxEndpoint,
	connectTimeoutMs: Int = 30_000,
) : PipeConnection {
	private val pending = ConcurrentHashMap<Long, CompletableDeferred<JsonObject>>()
	private val pendingStreams = ConcurrentHashMap<Long, Channel<JsonObject>>()
	private val pendingByType = ConcurrentLinkedQueue<TypeWaiter>()
	private val closed = AtomicBoolean(false)
	private val seqCounter = AtomicLong(0)
	private val opened = CountDownLatch(1)
	private val openFailure = AtomicReference<Throwable?>(null)
	private val client =
		OkHttpClient
			.Builder()
			.connectTimeout(connectTimeoutMs.toLong(), TimeUnit.MILLISECONDS)
			.readTimeout(0, TimeUnit.MILLISECONDS)
			.pingInterval(30, TimeUnit.SECONDS)
			.build()
	private val socket: WebSocket

	override val isOpen: Boolean
		get() = !closed.get()

	override val inFlightRequestCount: Int
		get() = pending.size + pendingStreams.size

	override var onPush: (JsonObject) -> Unit = {}
	override var onClosed: (String) -> Unit = {}

	private val inbound =
		SerialPipeFrameInbox(
			scope = scope,
			onFrame = ::dispatch,
			onError = { t -> connectionDied(t.message ?: "read error", t) },
		)

	init {
		val request =
			Request
				.Builder()
				.url(endpoint.wsUrl)
				.header("X-Clara-User", endpoint.accessUser)
				.header("Authorization", "Bearer ${endpoint.bearerToken}")
				.build()
		socket =
			client.newWebSocket(
				request,
				object : WebSocketListener() {
					override fun onOpen(
						webSocket: WebSocket,
						response: Response,
					) {
						opened.countDown()
					}

					override fun onMessage(
						webSocket: WebSocket,
						bytes: ByteString,
					) {
						inbound.offer(bytes.toByteArray())
					}

					override fun onClosing(
						webSocket: WebSocket,
						code: Int,
						reason: String,
					) {
						connectionDied(reason.ifBlank { "connection closing" }, PipeError("connection closing"))
					}

					override fun onClosed(
						webSocket: WebSocket,
						code: Int,
						reason: String,
					) {
						connectionDied(reason.ifBlank { "connection closed" }, PipeError("connection closed"))
					}

					override fun onFailure(
						webSocket: WebSocket,
						t: Throwable,
						response: Response?,
					) {
						openFailure.set(t)
						opened.countDown()
						connectionDied(t.message ?: "websocket failed", t)
					}
				},
			)
		if (!opened.await(connectTimeoutMs.toLong(), TimeUnit.MILLISECONDS)) {
			close()
			throw PipeError("websocket connection timed out")
		}
		openFailure.get()?.let { throw PipeError("websocket connection failed: ${it.message}", it) }
	}

	override suspend fun request(
		frame: JsonObject,
		timeoutMs: Long,
		expectTypes: Set<String>?,
	): JsonObject {
		val seq = seqCounter.incrementAndGet()
		val toSend =
			buildJsonObject {
				frame.forEach { (k, v) -> put(k, v) }
				put("seq", JsonPrimitive(seq))
			}
		val deferred = CompletableDeferred<JsonObject>()
		pending[seq] = deferred
		val waiter = expectTypes?.let { TypeWaiter(it, deferred) }
		if (waiter != null) pendingByType.add(waiter)
		try {
			writeWithSeq(toSend)
			return withTimeout(timeoutMs) { deferred.await() }
		} finally {
			pending.remove(seq)
			if (waiter != null) pendingByType.remove(waiter)
		}
	}

	override suspend fun collectFile(
		frame: JsonObject,
		timeoutMs: Long,
		onFrame: suspend (JsonObject) -> Unit,
	) {
		val seq = seqCounter.incrementAndGet()
		val channel = Channel<JsonObject>(capacity = 2)
		pendingStreams[seq] = channel
		var terminal = false
		try {
			writeWithSeq(withSeq(frame, seq))
			while (true) {
				val response = withTimeout(timeoutMs) { channel.receive() }
				val type = (response["t"] as? JsonPrimitive)?.content
				if (type != "file.chunk" && type != "file.reject") throw PipeError("unexpected file response: ${type ?: "missing type"}")
				val isFinal = (response["final"] as? JsonPrimitive)?.content == "true"
				if (type == "file.reject" || isFinal) terminal = true
				onFrame(response)
				if (type == "file.reject") throw PipeError((response["reason"] as? JsonPrimitive)?.content ?: "file rejected")
				if (isFinal) return
			}
		} finally {
			pendingStreams.remove(seq, channel)
			channel.close()
			if (!terminal && isOpen) {
				runCatching {
					sendFrame(
						buildJsonObject {
							put("t", "file.cancel")
							put("targetReq", seq)
						},
					)
				}
			}
		}
	}

	override fun sendFrame(frame: JsonObject) {
		writeWithSeq(withSeq(frame, seqCounter.incrementAndGet()))
	}

	private fun writeWithSeq(frame: JsonObject) {
		val bytes = encodeFrame(frame)
		if (!socket.send(bytes.toByteString())) {
			throw PipeError("websocket send failed")
		}
	}

	private fun withSeq(
		frame: JsonObject,
		seq: Long,
	): JsonObject =
		buildJsonObject {
			frame.forEach { (k, v) -> put(k, v) }
			put("seq", JsonPrimitive(seq))
		}

	private suspend fun dispatch(obj: JsonObject) {
		val req = (obj["req"] as? JsonPrimitive)?.content?.toLongOrNull()
		if (req != null) {
			val stream = pendingStreams[req]
			if (stream != null) {
				try {
					stream.send(obj)
				} catch (_: ClosedSendChannelException) {
				}
				return
			}
			val waiter = pending.remove(req)
			if (waiter != null) {
				waiter.complete(obj)
				return
			}
			onPush(obj)
			return
		}
		val t = (obj["t"] as? JsonPrimitive)?.content
		if (t != null && pendingByType.isNotEmpty()) {
			val rest = ArrayDeque<TypeWaiter>()
			var matched: TypeWaiter? = null
			while (pendingByType.isNotEmpty()) {
				val waiter = pendingByType.poll() ?: break
				if (matched == null && t in waiter.types) matched = waiter else rest.addLast(waiter)
			}
			rest.forEach { pendingByType.add(it) }
			matched?.let {
				it.deferred.complete(obj)
				return
			}
		}
		onPush(obj)
	}

	private fun connectionDied(
		reason: String,
		cause: Throwable,
	) {
		if (!closed.compareAndSet(false, true)) return
		inbound.close()
		failPending(cause)
		socket.cancel()
		client.dispatcher.executorService.shutdown()
		onClosed(reason)
	}

	private fun failPending(cause: Throwable) {
		for ((_, deferred) in pending) deferred.completeExceptionally(cause)
		pending.clear()
		for (waiter in pendingByType) waiter.deferred.completeExceptionally(cause)
		pendingByType.clear()
		for ((_, channel) in pendingStreams) channel.close(cause)
		pendingStreams.clear()
	}

	override fun close() {
		if (closed.compareAndSet(false, true)) {
			inbound.close()
			failPending(PipeError("connection closed"))
			socket.close(1000, "closed")
			client.dispatcher.executorService.shutdown()
		}
	}

	private class TypeWaiter(
		val types: Set<String>,
		val deferred: CompletableDeferred<JsonObject>,
	)
}

internal class SerialPipeFrameInbox(
	scope: CoroutineScope,
	private val onFrame: suspend (JsonObject) -> Unit,
	private val onError: (Throwable) -> Unit,
) {
	private val chunks = Channel<ByteArray>(Channel.UNLIMITED)
	private val parser = FrameParser()

	init {
		scope.launch {
			try {
				for (chunk in chunks) {
					for (frame in parser.feed(chunk)) onFrame(frame.payload)
				}
			} catch (t: Throwable) {
				onError(t)
			}
		}
	}

	fun offer(chunk: ByteArray) {
		chunks.trySend(chunk)
	}

	fun close() {
		chunks.close()
	}
}
