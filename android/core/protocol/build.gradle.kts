import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Pure Kotlin/JVM module: hub wire types, chat pipeline, pagination/window logic,
// patch application, BindLink parsing. NO Android dependencies -- tests run in
// milliseconds on any JVM and validate against contracts/fixtures/** golden files
// (the TS-free transitional bundle extracted from shared/ for 2.2-W3-03).
plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    api(libs.kotlinx.serialization.json)

    // CommonMark parsing lives in this pure-JVM module so parser configuration
    // (GFM extensions, disabled indented code blocks) is covered by millisecond
    // JVM tests together with the source-level transforms that feed it.
    // `api`: :app walks the commonmark AST directly in the Compose renderer.
    api(libs.commonmark)
    api(libs.commonmark.ext.gfm.tables)
    api(libs.commonmark.ext.gfm.strikethrough)
    api(libs.commonmark.ext.autolink)

    testImplementation(libs.junit)
    testImplementation(libs.kotlin.test)
    testImplementation(libs.kotlinx.coroutines.test)
}

// The renderer only honors hub rules matching this client's supported catalog.
tasks.processResources {
    from(rootDir.parentFile.resolve("contracts/src/toolSemantics.v1.json"))
}

tasks.test {
    // Golden fixtures live at the repo root under contracts/ (outside the Gradle
    // root dir): the TS-free bundle Android reads instead of shared/ (W3-03).
    systemProperty("berry.fixtures.dir", rootDir.parentFile.resolve("contracts/fixtures").absolutePath)
}
