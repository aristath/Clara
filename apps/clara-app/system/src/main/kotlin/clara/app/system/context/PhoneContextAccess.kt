package clara.app.system.context

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothManager
import android.content.Context
import android.content.pm.PackageManager
import android.util.Base64
import androidx.core.content.ContextCompat
import clara.app.system.automation.PhoneAutomationEventFactory
import clara.app.system.automation.PhoneAutomationEventKind
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.security.SecureRandom
import java.util.UUID

data class PhoneContextPermissions(
	val coarseLocation: Boolean,
	val preciseLocation: Boolean,
	val backgroundLocation: Boolean,
	val activityRecognition: Boolean,
	val bluetoothConnect: Boolean,
)

data class PhonePlace(
	val id: String,
	val name: String,
	val latitude: Double,
	val longitude: Double,
	val radiusMeters: Double,
	val enabled: Boolean,
)

data class PhoneContextAccessState(
	val consented: Boolean,
	val desired: PhoneContextConfiguration,
	val effective: PhoneContextConfiguration,
	val permissions: PhoneContextPermissions,
	val places: List<PhonePlace>,
	val retainedObservations: Int,
	val pendingChanges: Int,
	val failedChanges: Int,
	val lastCollectedAt: Long?,
	val lastSyncedAt: Long?,
	val pausedReasons: List<String>,
	val error: String?,
)

enum class PhoneContextChangeResult {
	QUEUED,
	UNCHANGED,
	FOREGROUND_LOCATION_REQUIRED,
	PRECISE_LOCATION_REQUIRED,
	BACKGROUND_LOCATION_REQUIRED,
	ACTIVITY_PERMISSION_REQUIRED,
	BLUETOOTH_PERMISSION_REQUIRED,
	INVALID,
}

/**
 * Owns local phone-context authority. The complete private state is encrypted
 * with Android Keystore before it reaches SharedPreferences; Core receives only
 * the explicit effective authority through the durable outbox.
 */
class PhoneContextAccess(
	context: Context,
	private val permissionState: (() -> PhoneContextPermissions)? = null,
	private val workReconciler: (Context) -> Unit = PhoneContextWork::reconcile,
) {
	private val appContext = context.applicationContext
	private val preferences = appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
	private val codec = SensitivePayloadCodec(appContext)

	fun permissions(): PhoneContextPermissions =
		permissionState?.invoke() ?: PhoneContextPermissions(
			coarseLocation = granted(Manifest.permission.ACCESS_COARSE_LOCATION),
			preciseLocation = granted(Manifest.permission.ACCESS_FINE_LOCATION),
			backgroundLocation = granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION),
			activityRecognition = granted(Manifest.permission.ACTIVITY_RECOGNITION),
			bluetoothConnect = granted(Manifest.permission.BLUETOOTH_CONNECT),
		)

	fun state(): PhoneContextAccessState {
		val stored = load()
		val grants = permissions()
		val effective = effectivePhoneContextConfiguration(stored.desired, grants)
		val summary = withDb(MirrorDb::phoneContextDataSummary)
		return PhoneContextAccessState(
			consented = stored.consented,
			desired = stored.desired,
			effective = effective,
			permissions = grants,
			places = places(),
			retainedObservations = summary.retained,
			pendingChanges = summary.pending,
			failedChanges = summary.failed,
			lastCollectedAt = stored.lastCollectedAt ?: summary.lastCollectedAt,
			lastSyncedAt = stored.lastSyncedAt,
			pausedReasons = pausedPhoneContextReasons(stored.desired, grants),
			error = stored.error,
		)
	}

	fun configure(configuration: PhoneContextConfiguration): PhoneContextChangeResult {
		permissionFailure(configuration, permissions())?.let { return it }
		val current = load()
		if (current.consented && current.desired == configuration && current.published == configuration && current.pendingIdemKey == null) {
			return PhoneContextChangeResult.UNCHANGED
		}
		return publish(current.copy(consented = true, desired = configuration), configuration)
	}

	/** Re-publish a safely reduced authority after permission revocation, and restore it after a grant returns. */
	fun reconcile(db: MirrorDb? = null): PhoneContextChangeResult {
		val current = load()
		if (!current.consented) return PhoneContextChangeResult.UNCHANGED
		val effective = effectivePhoneContextConfiguration(current.desired, permissions())
		val pending = current.pendingIdemKey
		if (pending != null) {
			val pendingAvailable = withDb(db) { local ->
				local.outboxItem(pending) != null || local.enqueuePhoneContextConfiguration(current.published.toPayload(), pending)
			}
			if (!pendingAvailable) return PhoneContextChangeResult.INVALID
			if (effective != current.published) return publish(current, effective, db)
			nudge()
			return PhoneContextChangeResult.QUEUED
		}
		if (effective == current.published) return PhoneContextChangeResult.UNCHANGED
		return publish(current, effective, db)
	}

	fun disable(): PhoneContextChangeResult {
		val current = load()
		val disabled =
			current.desired.copy(
				locationMode = PhoneLocationMode.OFF,
				activityEnabled = false,
				deviceStateEnabled = false,
				bluetoothEnabled = false,
				approvedBluetoothDevices = emptyList(),
			)
		return publish(current.copy(consented = true, desired = disabled), disabled)
	}

	fun deleteData(scope: String = "all"): PhoneContextChangeResult {
		val idemKey = "phone-context-purge-${UUID.randomUUID()}"
		val queued = withDb { it.purgePhoneContext(scope, idemKey) }
		if (!queued) return PhoneContextChangeResult.INVALID
		nudge()
		return PhoneContextChangeResult.QUEUED
	}

	fun retryFailedChanges(): Int {
		val retried = withDb(MirrorDb::retryFailedPhoneContextOutbox)
		if (retried > 0) nudge()
		return retried
	}

	fun savePlace(place: PhonePlace): PhoneContextChangeResult {
		if (!PHONE_CONTEXT_UUID.matches(place.id) || place.name.isBlank() || place.name.length > 100) return PhoneContextChangeResult.INVALID
		if (!place.latitude.isFinite() || place.latitude !in -90.0..90.0) return PhoneContextChangeResult.INVALID
		if (!place.longitude.isFinite() || place.longitude !in -180.0..180.0) return PhoneContextChangeResult.INVALID
		if (!place.radiusMeters.isFinite() || place.radiusMeters !in 50.0..10_000.0) return PhoneContextChangeResult.INVALID
		if (state().effective.locationMode == PhoneLocationMode.OFF) return PhoneContextChangeResult.FOREGROUND_LOCATION_REQUIRED
		val payload =
			buildJsonObject {
				put("id", place.id)
				put("name", place.name.trim())
				put("latitude", place.latitude)
				put("longitude", place.longitude)
				put("radiusMeters", place.radiusMeters)
				put("enabled", place.enabled)
			}
		val queued = withDb { it.enqueuePhonePlaceUpsert(payload, "phone-place-${place.id}-${UUID.randomUUID()}") }
		if (queued) {
			workReconciler(appContext)
			nudge()
		}
		return if (queued) PhoneContextChangeResult.QUEUED else PhoneContextChangeResult.INVALID
	}

	fun removePlace(id: String): PhoneContextChangeResult {
		if (!PHONE_CONTEXT_UUID.matches(id)) return PhoneContextChangeResult.INVALID
		val queued = withDb { it.enqueuePhonePlaceRemove(id, "phone-place-remove-$id-${UUID.randomUUID()}") }
		if (queued) {
			workReconciler(appContext)
			nudge()
		}
		return if (queued) PhoneContextChangeResult.QUEUED else PhoneContextChangeResult.INVALID
	}

	fun queueObservation(
		observation: PhoneContextObservation,
		db: MirrorDb? = null,
	): Boolean {
		val stored = load()
		val effective = effectivePhoneContextConfiguration(stored.desired, permissions())
		if (!observationAllowed(observation, effective)) return false
		val queued =
			withDb(db) { local ->
				val retained = local.enqueuePhoneContextObservation(
					observation.toPayload(),
					effective.retentionDays,
					"phone-context-observation-${observation.id}",
				)
				if (retained) queueAutomationEvents(local, observation, effective.retentionDays)
				retained
			}
		if (queued) {
			save(stored.copy(lastCollectedAt = observation.observedAt, error = null))
			nudge()
		}
		return queued
	}

	private fun queueAutomationEvents(
		db: MirrorDb,
		observation: PhoneContextObservation,
		retentionDays: Int,
	) {
		PhoneAutomationEventFactory.context(observation, retentionDays)?.let(db::enqueueAutomationEvent)
		if (observation.kind != PhoneContextKind.DEVICE_STATE) return
		val candidates = PhoneAutomationEventFactory.deviceState(observation, retentionDays)
		val expiresAt = observation.observedAt + retentionDays * DAY_MS
		val chargingState = candidates.charging.payload["state"]!!.jsonPrimitive.content
		val connectivityState = candidates.connectivity.payload.toString()
		db.enqueueAutomationSourceChange(
			sourceKey = "device-state:charging",
			sourceKind = PhoneAutomationEventKind.CHARGING,
			fingerprint = chargingState,
			initialEvent = null,
			changedEvent = candidates.charging,
			expiresAt = expiresAt,
			now = observation.observedAt,
		)
		db.enqueueAutomationSourceChange(
			sourceKey = "device-state:connectivity",
			sourceKind = PhoneAutomationEventKind.CONNECTIVITY,
			fingerprint = connectivityState,
			initialEvent = null,
			changedEvent = candidates.connectivity,
			expiresAt = expiresAt,
			now = observation.observedAt,
		)
	}

	fun bluetoothIdentity(providerIdentity: String): String {
		val current = load()
		if (!preferences.contains(KEY_STATE)) check(save(current)) { "Phone context identity could not be retained" }
		return bluetoothDeviceId(current.bluetoothSalt, providerIdentity)
	}

	@SuppressLint("MissingPermission")
	fun availableBluetoothDevices(): List<ApprovedBluetoothDevice> {
		if (!permissions().bluetoothConnect) return emptyList()
		val manager = appContext.getSystemService(BluetoothManager::class.java) ?: return emptyList()
		return runCatching {
			manager.adapter?.bondedDevices.orEmpty().map { device ->
				ApprovedBluetoothDevice(
					id = bluetoothIdentity(device.address),
					name = device.name?.trim()?.takeIf(String::isNotEmpty)?.take(200) ?: "Unnamed Bluetooth device",
				)
			}.distinctBy(ApprovedBluetoothDevice::id).sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER, ApprovedBluetoothDevice::name))
		}.getOrElse {
			recordError(it.message ?: "Android could not list paired Bluetooth devices")
			emptyList()
		}
	}

	fun markSynced(
		idemKey: String,
		at: Long = System.currentTimeMillis(),
	) {
		require(at > 0)
		val current = load()
		save(
			current.copy(
				pendingIdemKey = current.pendingIdemKey?.takeUnless { it == idemKey },
				lastSyncedAt = at,
				error = null,
			),
		)
	}

	fun recordError(message: String) {
		save(load().copy(error = message.trim().take(500).ifBlank { "Phone context collection failed" }))
	}

	private fun publish(
		state: PrivateState,
		configuration: PhoneContextConfiguration,
		db: MirrorDb? = null,
	): PhoneContextChangeResult {
		val idemKey = "phone-context-config-${UUID.randomUUID()}"
		val next = state.copy(published = configuration, pendingIdemKey = idemKey, error = null)
		if (!save(next)) return PhoneContextChangeResult.INVALID
		val queued = withDb(db) { it.enqueuePhoneContextConfiguration(configuration.toPayload(), idemKey) }
		if (!queued) return PhoneContextChangeResult.INVALID
		workReconciler(appContext)
		nudge()
		return PhoneContextChangeResult.QUEUED
	}

	private fun places(): List<PhonePlace> =
		withDb { db ->
			val resolved =
				db.rows("contextPlaces").values.mapNotNull(::parsePhonePlace).associateByTo(linkedMapOf(), PhonePlace::id)
			for (pending in db.phoneContextPendingPlaces()) {
				if (pending.deleted) {
					if (pending.id !in resolved) db.removePhoneContextPendingPlace(pending.id)
					resolved.remove(pending.id)
				} else {
					val desired = parsePhonePlace(pending.payload) ?: continue
					if (resolved[pending.id] == desired) db.removePhoneContextPendingPlace(pending.id)
					resolved[pending.id] = desired
				}
			}
			resolved.values.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER, PhonePlace::name).thenBy(PhonePlace::id))
		}

	private fun load(): PrivateState {
		val sealed = preferences.getString(KEY_STATE, null) ?: return PrivateState()
		return runCatching {
			val row = Json.parseToJsonElement(codec.decode(PREFERENCE_SCOPE, sealed)).jsonObject
			PrivateState(
				consented = row["consented"]?.jsonPrimitive?.booleanOrNull == true,
				desired = phoneContextConfiguration(row["desired"]?.jsonObject ?: JsonObject(emptyMap())),
				published = phoneContextConfiguration(row["published"]?.jsonObject ?: JsonObject(emptyMap())),
				pendingIdemKey = row.string("pendingIdemKey"),
				lastCollectedAt = row["lastCollectedAt"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.longOrNull,
				lastSyncedAt = row["lastSyncedAt"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.longOrNull,
				error = row.string("error"),
				bluetoothSalt = row.string("bluetoothSalt")?.let { Base64.decode(it, Base64.NO_WRAP) }?.takeIf { it.size == SALT_BYTES }
					?: newSalt(),
			)
		}.getOrElse { PrivateState(error = "Encrypted phone-context settings could not be read") }
	}

	private fun save(state: PrivateState): Boolean {
		val payload =
			buildJsonObject {
				put("consented", state.consented)
				put("desired", state.desired.toPayload())
				put("published", state.published.toPayload())
				put("pendingIdemKey", state.pendingIdemKey?.let(::JsonPrimitive) ?: JsonNull)
				put("lastCollectedAt", state.lastCollectedAt?.let(::JsonPrimitive) ?: JsonNull)
				put("lastSyncedAt", state.lastSyncedAt?.let(::JsonPrimitive) ?: JsonNull)
				put("error", state.error?.let(::JsonPrimitive) ?: JsonNull)
				put("bluetoothSalt", Base64.encodeToString(state.bluetoothSalt, Base64.NO_WRAP))
			}
		return preferences.edit().putString(KEY_STATE, codec.encode(PREFERENCE_SCOPE, payload.toString())).commit()
	}

	private fun granted(permission: String): Boolean =
		ContextCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED

	private fun nudge() {
		DataSyncService.INSTANCE?.nudgeWrites() ?: ClaraBackgroundSync.enqueueCatchUp(appContext)
	}

	private inline fun <T> withDb(block: (MirrorDb) -> T): T = MirrorDb(appContext).use(block)

	private inline fun <T> withDb(
		db: MirrorDb?,
		block: (MirrorDb) -> T,
	): T = db?.let(block) ?: withDb(block)

	private data class PrivateState(
		val consented: Boolean = false,
		val desired: PhoneContextConfiguration = PhoneContextConfiguration(),
		val published: PhoneContextConfiguration = PhoneContextConfiguration(),
		val pendingIdemKey: String? = null,
		val lastCollectedAt: Long? = null,
		val lastSyncedAt: Long? = null,
		val error: String? = null,
		val bluetoothSalt: ByteArray = newSalt(),
	) {
		override fun equals(other: Any?): Boolean =
			other is PrivateState &&
				consented == other.consented && desired == other.desired && published == other.published &&
				pendingIdemKey == other.pendingIdemKey && lastCollectedAt == other.lastCollectedAt &&
				lastSyncedAt == other.lastSyncedAt && error == other.error && bluetoothSalt.contentEquals(other.bluetoothSalt)

		override fun hashCode(): Int = 31 * desired.hashCode() + bluetoothSalt.contentHashCode()
	}

	companion object {
		private const val PREFERENCES = "clara_phone_context_v1"
		private const val KEY_STATE = "sealed_state"
		private const val PREFERENCE_SCOPE = "phone-context-preferences:v1"
		private const val SALT_BYTES = 32

		private fun newSalt(): ByteArray = ByteArray(SALT_BYTES).also(SecureRandom()::nextBytes)

		fun clear(context: Context): Boolean =
			context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().clear().commit()
	}
}

internal fun effectivePhoneContextConfiguration(
	desired: PhoneContextConfiguration,
	permissions: PhoneContextPermissions,
): PhoneContextConfiguration {
	val foreground = permissions.coarseLocation || permissions.preciseLocation
	val locationMode =
		when {
			!foreground -> PhoneLocationMode.OFF
			desired.locationMode == PhoneLocationMode.BACKGROUND && !permissions.backgroundLocation -> PhoneLocationMode.ON_DEMAND
			else -> desired.locationMode
		}
	val precise = desired.precision == PhoneLocationPrecision.PRECISE && permissions.preciseLocation
	val bluetooth = desired.bluetoothEnabled && desired.deviceStateEnabled && permissions.bluetoothConnect
	return desired.copy(
		locationMode = locationMode,
		precision = if (precise) PhoneLocationPrecision.PRECISE else PhoneLocationPrecision.APPROXIMATE,
		activityEnabled = desired.activityEnabled && permissions.activityRecognition,
		bluetoothEnabled = bluetooth,
		approvedBluetoothDevices = if (bluetooth) desired.approvedBluetoothDevices else emptyList(),
	)
}

internal fun pausedPhoneContextReasons(
	desired: PhoneContextConfiguration,
	permissions: PhoneContextPermissions,
): List<String> =
	buildList {
		if (desired.locationMode != PhoneLocationMode.OFF && !permissions.coarseLocation && !permissions.preciseLocation) {
			add("Android location access is off")
		} else {
			if (desired.precision == PhoneLocationPrecision.PRECISE && !permissions.preciseLocation) add("Precise location is unavailable")
			if (desired.locationMode == PhoneLocationMode.BACKGROUND && !permissions.backgroundLocation) add("Background location is off")
		}
		if (desired.activityEnabled && !permissions.activityRecognition) add("Activity recognition is off")
		if (desired.bluetoothEnabled && !permissions.bluetoothConnect) add("Nearby-device access is off")
	}

private fun permissionFailure(
	configuration: PhoneContextConfiguration,
	permissions: PhoneContextPermissions,
): PhoneContextChangeResult? =
	when {
		configuration.locationMode != PhoneLocationMode.OFF && !permissions.coarseLocation && !permissions.preciseLocation ->
			PhoneContextChangeResult.FOREGROUND_LOCATION_REQUIRED
		configuration.locationMode != PhoneLocationMode.OFF && configuration.precision == PhoneLocationPrecision.PRECISE && !permissions.preciseLocation ->
			PhoneContextChangeResult.PRECISE_LOCATION_REQUIRED
		configuration.locationMode == PhoneLocationMode.BACKGROUND && !permissions.backgroundLocation ->
			PhoneContextChangeResult.BACKGROUND_LOCATION_REQUIRED
		configuration.activityEnabled && !permissions.activityRecognition -> PhoneContextChangeResult.ACTIVITY_PERMISSION_REQUIRED
		configuration.bluetoothEnabled && !permissions.bluetoothConnect -> PhoneContextChangeResult.BLUETOOTH_PERMISSION_REQUIRED
		else -> null
	}

private fun observationAllowed(
	observation: PhoneContextObservation,
	configuration: PhoneContextConfiguration,
): Boolean =
	when (observation.kind) {
		PhoneContextKind.LOCATION -> {
			val precision = observation.data["precision"]?.jsonPrimitive?.content
			configuration.locationMode != PhoneLocationMode.OFF &&
				(precision != "precise" || configuration.precision == PhoneLocationPrecision.PRECISE) &&
				(observation.data["captureReason"]?.jsonPrimitive?.content != "background_sample" ||
					configuration.locationMode == PhoneLocationMode.BACKGROUND)
		}
		PhoneContextKind.GEOFENCE ->
			configuration.locationMode == PhoneLocationMode.BACKGROUND &&
				configuration.precision == PhoneLocationPrecision.PRECISE
		PhoneContextKind.ACTIVITY -> configuration.activityEnabled
		PhoneContextKind.DEVICE_STATE -> configuration.deviceStateEnabled
	}

private fun parsePhonePlace(raw: String): PhonePlace? =
	runCatching {
		val row = Json.parseToJsonElement(raw).jsonObject
		PhonePlace(
			id = row["id"]!!.jsonPrimitive.content.lowercase(),
			name = row["name"]!!.jsonPrimitive.content,
			latitude = row["latitude"]!!.jsonPrimitive.content.toDouble(),
			longitude = row["longitude"]!!.jsonPrimitive.content.toDouble(),
			radiusMeters = row["radiusMeters"]!!.jsonPrimitive.content.toDouble(),
			enabled = row["enabled"]!!.jsonPrimitive.booleanOrNull == true,
		)
	}.getOrNull()

private fun JsonObject.string(key: String): String? =
	(this[key] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.trim()?.takeIf(String::isNotEmpty)

private val PHONE_CONTEXT_UUID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
private const val DAY_MS = 24L * 60 * 60 * 1_000
