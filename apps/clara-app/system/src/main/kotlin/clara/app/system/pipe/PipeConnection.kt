package clara.app.system.pipe

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

interface PipeConnection : AutoCloseable {
	val isOpen: Boolean
	val inFlightRequestCount: Int
	var onPush: (JsonObject) -> Unit
	var onClosed: (String) -> Unit

	suspend fun request(
		frame: JsonObject,
		timeoutMs: Long = 30_000,
		expectTypes: Set<String>? = null,
	): JsonObject

	suspend fun collectFile(
		frame: JsonObject,
		timeoutMs: Long = 45_000,
		onFrame: suspend (JsonObject) -> Unit,
	)

	fun sendFrame(frame: JsonObject)
}

fun PipeConnection.hello(role: String = "phone"): JsonObject =
	buildJsonObject {
		put("t", "hello")
		put("role", role)
		putJsonObject("client") {
			put("name", "clara-android")
			put("version", "1")
		}
	}

fun PipeConnection.auth(
	phonePubkey: String,
	signature: String,
	user: String? = null,
	pin: String? = null,
	pairingToken: String? = null,
	label: String? = null,
): JsonObject =
	buildJsonObject {
		put("t", "auth")
		put("phonePubkey", phonePubkey)
		put("signature", signature)
		if (user != null) put("user", user)
		if (pin != null) put("pin", pin)
		if (pairingToken != null) put("pairingToken", pairingToken)
		if (label != null) put("label", label)
	}

fun PipeConnection.syncReq(
	cursors: JsonObject,
	batchCap: Int,
): JsonObject =
	buildJsonObject {
		put("t", "sync.req")
		put("cursors", cursors)
		put("batchCap", batchCap)
		put("messageHistory", "on-demand")
	}

fun PipeConnection.write(
	op: String,
	payload: JsonObject,
	idemKey: String,
): JsonObject =
	buildJsonObject {
		put("t", "write")
		put("op", op)
		put("payload", payload)
		put("idemKey", idemKey)
	}

fun PipeConnection.rpc(
	method: String,
	params: JsonObject = JsonObject(emptyMap()),
): JsonObject =
	buildJsonObject {
		put("t", "rpc.req")
		put("method", method)
		put("params", params)
	}

fun PipeConnection.streamSub(
	sessionId: String,
	runId: String? = null,
	afterEventIndex: Long? = null,
): JsonObject =
	buildJsonObject {
		put("t", "stream.sub")
		put("sessionId", sessionId)
		if (runId != null) put("runId", runId)
		if (afterEventIndex != null) put("afterEventIndex", afterEventIndex)
	}

fun PipeConnection.fileGet(
	source: String,
	key: String,
	offset: Long,
): JsonObject =
	buildJsonObject {
		put("t", "file.get")
		put("source", source)
		if (source == "asset") put("assetId", key) else put("path", key)
		put("offset", offset)
	}

fun PipeConnection.ping(): JsonObject = buildJsonObject { put("t", "ping") }

class PipeError(
	message: String,
	cause: Throwable? = null,
) : RuntimeException(message, cause)
