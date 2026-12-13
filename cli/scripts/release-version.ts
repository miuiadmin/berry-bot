import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Update release versions without changing native build numbers or Gradle overrides. */
export function updateReleaseVersions(repoRoot: string, version: string, dryRun = false): string {
    const pkgPath = join(repoRoot, 'cli', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    const oldVersion: string = pkg.version;
    pkg.version = version;

    function updateVersionFile(relativePath: string, pattern: RegExp): { path: string; content: string } {
        const path = join(repoRoot, relativePath);
        const content = readFileSync(path, 'utf-8');
        let matched = false;
        const updated = content.replace(pattern, (_match, prefix: string, suffix: string) => {
            matched = true;
            return `${prefix}${version}${suffix}`;
        });
        // An already-current version is valid (e.g. when retrying a release).
        if (!matched) {
            throw new Error(`Could not find release version in ${relativePath}`);
        }
        return { path, content: updated };
    }

    // Read and validate every version field before writing any files.
    const updates = [
        { path: pkgPath, content: JSON.stringify(pkg, null, 2) + '\n' },
        updateVersionFile(
            'shared/src/buildInfo.ts',
            /(export const APP_VERSION = ['"])[^'"\r\n]+(['"])/
        ),
        // Includes Debug/Release for both Hapi and HapiNotificationService.
        updateVersionFile(
            'ios/Hapi.xcodeproj/project.pbxproj',
            /^([ \t]*MARKETING_VERSION\s*=\s*)[^;\r\n]+(;)/gm
        ),
        // Two shapes exist and both must match: `versionName = providers.gradleProperty("hapiVersionName")
        // .orElse("<ver>")`, and the berry reflow
        // `versionName = providers.gradleProperty("berryVersionName")
        //      .orElse(providers.gradleProperty("hapiVersionName").orElse("<ver>"))`.
        // The nesting is enumerated rather than wildcarded on purpose: a `[\s\S]*?` bridge happily walked past
        // the assignment into unrelated `.orElse("…")` literals, which is worse than not matching at all
        // (2026-12-12, the berry line broke this and the failure surfaced as a red cli test).
        updateVersionFile(
            'android/app/build.gradle.kts',
            /(versionName\s*=\s*providers\.gradleProperty\(\s*"berryVersionName"\s*\)[\s\S]{0,200}?\.orElse\(\s*providers\.gradleProperty\(\s*"hapiVersionName"\s*\)\.orElse\(\s*"|versionName\s*=\s*providers\.gradleProperty\(\s*"hapiVersionName"\s*\)\.orElse\(\s*")[^"]+(")/
        ),
    ];

    if (!dryRun) {
        for (const update of updates) {
            writeFileSync(update.path, update.content);
        }
    }
    return oldVersion;
}
