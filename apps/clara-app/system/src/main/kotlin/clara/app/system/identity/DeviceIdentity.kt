package clara.app.system.identity

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.bouncycastle.crypto.generators.Ed25519KeyPairGenerator
import org.bouncycastle.crypto.params.Ed25519KeyGenerationParameters
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * The phone's Ed25519 device credential.
 *
 * The exportable Ed25519 seed is encrypted by a non-exportable AES-GCM key in
 * Android Keystore. The public key remains a raw 32-byte app-private file. A
 * legacy installation that stored the AES key beside the ciphertext is
 * migrated in place on first load, then that legacy key file is deleted.
 */
class DeviceIdentity(
	context: Context,
) {
	private val keyFile = File(context.filesDir, "device_identity.bin")
	private val legacyDekFile = File(context.filesDir, "device_dek.bin")
	private val pubFile = File(context.filesDir, "device_pubkey.bin")

	private val seed: ByteArray by lazy { loadOrCreate() }

	/** Raw 32-byte Ed25519 public key recorded by the box. */
	val publicKeyRaw: ByteArray
		get() {
			seed
			return pubFile.readBytes().also { require(it.size == 32) { "Invalid phone public key" } }
		}

	val publicKeyBase64: String
		get() = Base64.encodeToString(publicKeyRaw, Base64.NO_WRAP)

	/** Sign the server's fresh connection challenge for auth possession proof. */
	fun signAuthChallenge(challenge: String): String =
		Base64.encodeToString(PhoneAuth.sign(seed, challenge, publicKeyBase64), Base64.NO_WRAP)

	private fun loadOrCreate(): ByteArray {
		val loaded = runCatching { loadExisting() }.getOrNull()
		if (loaded != null) return loaded

		// A restored/corrupt identity without its Keystore key is unusable. Start
		// a fresh credential; the box will require a deliberate re-pair.
		keyFile.delete()
		legacyDekFile.delete()
		pubFile.delete()
		val generated = generateIdentity()
		saveWithKeystore(generated.first, generated.second)
		return generated.first
	}

	private fun loadExisting(): ByteArray? {
		if (!keyFile.exists() || !pubFile.exists()) return null
		val publicKey = pubFile.readBytes()
		if (publicKey.size != 32) return null

		val privateSeed =
			if (legacyDekFile.exists()) {
				val migrated = decryptLegacy(keyFile.readBytes(), legacyDekFile.readBytes())
				saveWithKeystore(migrated, publicKey)
				legacyDekFile.delete()
				migrated
			} else {
				decryptWithKeystore(keyFile.readBytes())
			}
		if (privateSeed.size != 32) return null
		val derived = Ed25519PrivateKeyParameters(privateSeed, 0).generatePublicKey().encoded
		if (!derived.contentEquals(publicKey)) return null
		return privateSeed
	}

	private fun generateIdentity(): Pair<ByteArray, ByteArray> {
		val generator = Ed25519KeyPairGenerator()
		generator.init(Ed25519KeyGenerationParameters(SecureRandom()))
		val pair = generator.generateKeyPair()
		val privateSeed = (pair.private as Ed25519PrivateKeyParameters).encoded
		val publicKey = (pair.public as Ed25519PublicKeyParameters).encoded
		require(privateSeed.size == 32 && publicKey.size == 32)
		return privateSeed to publicKey
	}

	private fun saveWithKeystore(
		privateSeed: ByteArray,
		publicKey: ByteArray,
	) {
		val cipher = Cipher.getInstance(TRANSFORMATION)
		cipher.init(Cipher.ENCRYPT_MODE, keystoreKey())
		val encrypted = cipher.doFinal(privateSeed)
		val encoded = MAGIC + byteArrayOf(cipher.iv.size.toByte()) + cipher.iv + encrypted
		atomicWrite(keyFile, encoded)
		atomicWrite(pubFile, publicKey)
	}

	private fun decryptWithKeystore(encoded: ByteArray): ByteArray {
		require(encoded.size > MAGIC.size + 1 && encoded.copyOfRange(0, MAGIC.size).contentEquals(MAGIC)) {
			"Unsupported phone identity format"
		}
		val ivSize = encoded[MAGIC.size].toInt() and 0xff
		require(ivSize in 12..32 && encoded.size > MAGIC.size + 1 + ivSize)
		val start = MAGIC.size + 1
		val iv = encoded.copyOfRange(start, start + ivSize)
		val ciphertext = encoded.copyOfRange(start + ivSize, encoded.size)
		val cipher = Cipher.getInstance(TRANSFORMATION)
		cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), GCMParameterSpec(128, iv))
		return cipher.doFinal(ciphertext)
	}

	private fun decryptLegacy(
		encoded: ByteArray,
		dek: ByteArray,
	): ByteArray {
		require(encoded.size > LEGACY_IV_SIZE && dek.size == 32)
		val cipher = Cipher.getInstance(TRANSFORMATION)
		cipher.init(
			Cipher.DECRYPT_MODE,
			SecretKeySpec(dek, KeyProperties.KEY_ALGORITHM_AES),
			GCMParameterSpec(128, encoded.copyOfRange(0, LEGACY_IV_SIZE)),
		)
		val pkcs8 = cipher.doFinal(encoded.copyOfRange(LEGACY_IV_SIZE, encoded.size))
		require(pkcs8.size == PKCS8_PREFIX.size + 32 && pkcs8.copyOfRange(0, PKCS8_PREFIX.size).contentEquals(PKCS8_PREFIX))
		return pkcs8.copyOfRange(PKCS8_PREFIX.size, pkcs8.size)
	}

	private fun keystoreKey(): SecretKey {
		val store = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
		(store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
		val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
		generator.init(
			KeyGenParameterSpec
				.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
				.setBlockModes(KeyProperties.BLOCK_MODE_GCM)
				.setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
				.setRandomizedEncryptionRequired(true)
				.build(),
		)
		return generator.generateKey()
	}

	private fun atomicWrite(
		file: File,
		bytes: ByteArray,
	) {
		val temporary = File(file.parentFile, "${file.name}.tmp")
		temporary.writeBytes(bytes)
		chmod(temporary)
		try {
			Files.move(
				temporary.toPath(),
				file.toPath(),
				StandardCopyOption.ATOMIC_MOVE,
				StandardCopyOption.REPLACE_EXISTING,
			)
		} catch (_: AtomicMoveNotSupportedException) {
			Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
		}
		chmod(file)
	}

	private fun chmod(file: File) {
		file.setReadable(false, false)
		file.setWritable(false, false)
		file.setReadable(true, true)
		file.setWritable(true, true)
	}

	companion object {
		/** Erase the phone credential when the user deliberately unpairs. */
		fun clear(context: Context): Boolean {
			val filesCleared =
				listOf("device_identity.bin", "device_dek.bin", "device_pubkey.bin")
					.map { File(context.filesDir, it) }
					.all { file -> !file.exists() || file.delete() }
			val keyCleared = runCatching {
				KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }.let { store ->
					if (store.containsAlias(KEY_ALIAS)) store.deleteEntry(KEY_ALIAS)
				}
				true
			}.getOrDefault(false)
			return filesCleared && keyCleared
		}

		const val ANDROID_KEYSTORE = "AndroidKeyStore"
		const val KEY_ALIAS = "clara_phone_identity_aes_v1"
		const val TRANSFORMATION = "AES/GCM/NoPadding"
		const val LEGACY_IV_SIZE = 12
		val MAGIC = byteArrayOf('C'.code.toByte(), 'I'.code.toByte(), 'D'.code.toByte(), '1'.code.toByte())
		val PKCS8_PREFIX: ByteArray = hex("302e020100300506032b657004220420")
	}
}

/** Cross-platform auth message and Ed25519 signing contract. */
object PhoneAuth {
	fun message(
		challenge: String,
		phonePubkey: String,
	): ByteArray = "clara-pipe-auth-v1\n$challenge\n$phonePubkey".toByteArray(StandardCharsets.UTF_8)

	fun sign(
		seed: ByteArray,
		challenge: String,
		phonePubkey: String,
	): ByteArray {
		require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
		require(challenge.isNotBlank()) { "Auth challenge is required" }
		val signer = Ed25519Signer()
		signer.init(true, Ed25519PrivateKeyParameters(seed, 0))
		val message = message(challenge, phonePubkey)
		signer.update(message, 0, message.size)
		return signer.generateSignature()
	}
}

private fun hex(value: String): ByteArray =
	ByteArray(value.length / 2) { index -> value.substring(index * 2, index * 2 + 2).toInt(16).toByte() }
