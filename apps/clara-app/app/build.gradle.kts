import java.util.Properties
import java.io.File

plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }
val releaseSigningFile =
	file(
		System.getenv("CLARA_ANDROID_SIGNING_PROPERTIES")
			?: "${System.getProperty("user.home")}/.config/clara/android-release.properties",
	)
val releaseSigning = Properties()
if (releaseSigningFile.isFile) releaseSigningFile.inputStream().use(releaseSigning::load)
fun releaseSigningPath(name: String) =
	releaseSigning.getProperty(name)?.trim()?.takeIf(String::isNotEmpty)?.let { configured ->
		File(configured).let { if (it.isAbsolute) it else releaseSigningFile.parentFile.resolve(configured) }
	}
fun releaseSigningSecret(name: String) =
	releaseSigning.getProperty(name)?.takeIf(String::isNotBlank)
		?: releaseSigningPath("${name}File")?.takeIf { it.isFile }?.readText()?.trim()?.takeIf(String::isNotEmpty)
val releaseStoreFile = releaseSigningPath("storeFile")
val releaseStorePassword = releaseSigningSecret("storePassword")
val releaseKeyAlias = releaseSigning.getProperty("keyAlias")?.trim()?.takeIf(String::isNotEmpty)
val releaseKeyPassword = releaseSigningSecret("keyPassword")
val hasReleaseSigning =
	releaseStoreFile != null && releaseStorePassword != null && releaseKeyAlias != null && releaseKeyPassword != null

android {
    namespace = "clara.app"
    compileSdk = 36
    defaultConfig { applicationId = "clara.app"; minSdk = 26; targetSdk = 36; versionCode = 26102401; versionName = "2026.10.24.1"; testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner" }
    signingConfigs { if (hasReleaseSigning) { create("release") { storeFile = releaseStoreFile; storePassword = releaseStorePassword; keyAlias = releaseKeyAlias; keyPassword = releaseKeyPassword; enableV1Signing = true; enableV2Signing = true; enableV3Signing = true } } }
    buildTypes { release { if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release"); isMinifyEnabled = true; isShrinkResources = true; proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro") } }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
}
dependencies {
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.0")
    implementation("androidx.camera:camera-core:1.6.1")
    implementation("androidx.camera:camera-camera2:1.6.1")
    implementation("androidx.camera:camera-lifecycle:1.6.1")
    implementation("androidx.camera:camera-view:1.6.1")
    implementation("com.google.zxing:core:3.5.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.1")
    implementation("com.squareup.okhttp3:okhttp:5.4.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.4.0")
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

val verifyReleaseSigning by tasks.registering { doLast { check(hasReleaseSigning && releaseStoreFile?.isFile == true) { "Configure Clara Android release signing before packaging a release." } } }
tasks.matching { it.name == "packageRelease" || it.name == "packageReleaseBundle" }.configureEach { dependsOn(verifyReleaseSigning) }
