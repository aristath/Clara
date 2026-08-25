package clara.app.system.pipe

import java.util.Base64

data class ManualPairingInfo(
	val boxPubkeyB64: String,
	val user: String,
	val host: String,
	val port: Int,
	val pin: String,
)

sealed interface ManualPairingValidation {
	data class Valid(val pairing: ManualPairingInfo) : ManualPairingValidation

	data class Invalid(val message: String) : ManualPairingValidation
}

/** Strict validation for the advanced PIN recovery path. */
object ManualPairing {
	private val USER = Regex("^[A-Za-z0-9_-]{1,64}$")
	private val HOST = Regex("^[A-Za-z0-9._:-]{1,253}$")
	private val PIN = Regex("^\\d{4}$")

	fun validate(
		boxPubkeyB64: String,
		user: String,
		host: String,
		port: String,
		pin: String,
	): ManualPairingValidation {
		val key = boxPubkeyB64.trim()
		val keyBytes = runCatching { Base64.getDecoder().decode(key) }.getOrNull()
		if (keyBytes?.size != 32) {
			return ManualPairingValidation.Invalid("Box public key must be the 32-byte base64 key shown by Clara")
		}

		val normalizedUser = user.trim()
		if (!USER.matches(normalizedUser)) {
			return ManualPairingValidation.Invalid("User must use only letters, numbers, hyphens, or underscores")
		}

		val normalizedHost = host.trim()
		if (!HOST.matches(normalizedHost) || normalizedHost.contains("..")) {
			return ManualPairingValidation.Invalid("Host must be a local name or IP address, without a scheme or path")
		}

		val normalizedPort = port.trim().toIntOrNull()
		if (normalizedPort !in 1..65535) {
			return ManualPairingValidation.Invalid("Port must be between 1 and 65535")
		}

		if (!PIN.matches(pin)) {
			return ManualPairingValidation.Invalid("PIN must be exactly 4 digits")
		}

		return ManualPairingValidation.Valid(
			ManualPairingInfo(
				boxPubkeyB64 = Base64.getEncoder().encodeToString(keyBytes),
				user = normalizedUser.lowercase(),
				host = normalizedHost,
				port = requireNotNull(normalizedPort),
				pin = pin,
			),
		)
	}
}
