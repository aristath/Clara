plugins {
	alias(libs.plugins.android.application)
	alias(libs.plugins.kotlin.android)
}

android {
	namespace = "clara.app.healthfixture"
	compileSdk = 36

	defaultConfig {
		applicationId = "clara.app.healthfixture"
		minSdk = 36
		targetSdk = 36
		versionCode = 1
		versionName = "1"
		testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
	}

	compileOptions {
		sourceCompatibility = JavaVersion.VERSION_21
		targetCompatibility = JavaVersion.VERSION_21
	}
	kotlin {
		compilerOptions {
			jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
		}
	}
}

dependencies {
	implementation(libs.androidx.health.connect)
	androidTestImplementation(libs.androidx.test.core)
	androidTestImplementation(libs.androidx.test.runner)
	androidTestImplementation(libs.androidx.test.junit)
}
