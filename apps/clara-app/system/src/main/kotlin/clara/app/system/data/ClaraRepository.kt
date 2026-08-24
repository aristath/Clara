package clara.app.system.data

import clara.app.system.service.ConnectionSnapshot
import clara.app.system.files.DownloadedFile
import clara.app.system.files.RemoteFile
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject

/**
 * App-facing Core repository. Domain screens depend on this class, never on a
 * Service singleton or socket, which keeps all state and interactions unit
 * testable with a fake [ClaraDataSource].
 */
class ClaraRepository(
	private val source: ClaraDataSource,
) : AutoCloseable {
	val connection: StateFlow<ConnectionSnapshot> = source.connection

	fun rows(entity: String): List<JsonObject> = source.rows(entity)

	fun observeRows(entity: String): Flow<List<JsonObject>> = source.revision.map { source.rows(entity) }

	fun mutate(
		op: String,
		payload: JsonObject = buildJsonObject {},
	): Result<Unit> =
		if (source.enqueue(op, payload)) Result.success(Unit) else Result.failure(IllegalStateException("Unable to queue change"))

	suspend fun read(
		method: String,
		params: JsonObject = buildJsonObject {},
	): Result<JsonElement> = runCatching { source.rpc(method, params) }

	suspend fun download(
		remote: RemoteFile,
		expectedSha256: String? = null,
	): Result<DownloadedFile> = runCatching { source.download(remote, expectedSha256) }

	override fun close() = source.close()
}
