import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Every workspace crate in rust/Cargo.lock whose version follows the unified app version. */
const CARGO_LOCK_CRATE = /(name = "berry-[^"]+"\nversion = ")[^"]+(")/g;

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
        // `replace` hands the callback (match, …capture groups, offset, string). A pattern with one group has
        // no suffix to keep, and the second parameter it used to read as one was the offset: 0.2.78 came out of
        // `berryVersionName=0.2.77` as `0.2.78273` (2026-12-25), and a `toContain` test let it through.
        const updated = content.replace(pattern, (...args: [string, ...string[], number, string]) => {
            matched = true;
            const [prefix, suffix = ''] = args.slice(1, -2) as string[];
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
        // Includes Debug/Release for both Berry Bot and BerryNotificationService.
        updateVersionFile(
            'ios/Berry.xcodeproj/project.pbxproj',
            /^([ \t]*MARKETING_VERSION\s*=\s*)[^;\r\n]+(;)/gm
        ),
        // Anchor the fallback to this property so unrelated defaults are never changed.
        updateVersionFile(
            'android/app/build.gradle.kts',
            /(versionName\s*=\s*providers\.gradleProperty\(\s*"berryVersionName"\s*\)\s*\.orElse\(\s*")[^"]+(")/
        ),
        // The Gradle property wins over the fallback above when it is set, so it is a release version too.
        updateVersionFile(
            'android/gradle.properties',
            /(^berryVersionName=)[^\r\n]+/m
        ),
        // The Rust workspace (hub, runner, protocol, store, clients) carries the
        // same unified app version; build identity stays the commit label.
        updateVersionFile(
            'rust/Cargo.toml',
            /(^version = ")[^"\r\n]+(")/m
        ),
        ...(() => {
            const lockPath = join(repoRoot, 'rust', 'Cargo.lock');
            if (!existsSync(lockPath)) return [];
            const before = readFileSync(lockPath, 'utf-8');
            if ([...before.matchAll(CARGO_LOCK_CRATE)].length === 0) {
                throw new Error(`Could not find workspace crate versions in rust/Cargo.lock`);
            }
            return [{ path: lockPath, content: before.replace(CARGO_LOCK_CRATE, `$1${version}$2`) }];
        })(),
        // The other workspaces carry the same unified app version.
        ...[
            ['shared/package.json'],
            ['hub/package.json'],
            ['web/package.json'],
        ].map(([relativePath]) => {
            const path = join(repoRoot, relativePath);
            const pkg = JSON.parse(readFileSync(path, 'utf-8'));
            return { path, content: JSON.stringify({ ...pkg, version }, null, 2) + '\n' };
        }),
    ];

    if (!dryRun) {
        for (const update of updates) {
            writeFileSync(update.path, update.content);
        }
    }
    return oldVersion;
}

/**
 * Every place the unified application version lives, read back from disk: the list a release must keep in step.
 * Returns one line per mismatching source (empty when all agree).
 */
export function checkReleaseVersions(repoRoot: string): string[] {
    const read = (relativePath: string): string => readFileSync(join(repoRoot, relativePath), 'utf-8');
    const expected = JSON.parse(read('cli/package.json')).version as string;
    const problems: string[] = [];
    const expect = (label: string, actual: string | null | undefined): void => {
        if (actual !== expected) problems.push(`${label}: ${actual ?? 'missing'} (expected ${expected})`);
    };
    for (const manifest of ['shared/package.json', 'hub/package.json', 'web/package.json']) {
        expect(manifest, JSON.parse(read(manifest)).version);
    }
    const buildInfo = /export const APP_VERSION = ['"]([^'"]+)['"]/.exec(read('shared/src/buildInfo.ts'));
    expect('shared/src/buildInfo.ts', buildInfo?.[1]);
    const gradleProps = /^berryVersionName=(.+)$/m.exec(read('android/gradle.properties'));
    expect('android/gradle.properties', gradleProps?.[1]?.trim());
    const gradleFallback = /\.orElse\(\s*"([^"]+)"\s*\)/.exec(read('android/app/build.gradle.kts'));
    expect('android/app/build.gradle.kts', gradleFallback?.[1]);
    const ios = [...read('ios/Berry.xcodeproj/project.pbxproj').matchAll(/^[ \t]*MARKETING_VERSION\s*=\s*([^;\r\n]+);/gm)].map((match) => match[1]!.trim());
    if (ios.length === 0) problems.push('ios/Berry.xcodeproj/project.pbxproj: no MARKETING_VERSION found');
    for (const value of ios) expect('ios/Berry.xcodeproj/project.pbxproj', value);
    const cargo = /^version\s*=\s*"([^"]+)"/m.exec(read('rust/Cargo.toml'));
    expect('rust/Cargo.toml', cargo?.[1]);
    if (existsSync(join(repoRoot, 'rust', 'Cargo.lock'))) {
        const locked = [...read('rust/Cargo.lock').matchAll(CARGO_LOCK_CRATE)];
        if (locked.length === 0) problems.push('rust/Cargo.lock: no workspace crate versions found');
        for (const match of locked) {
            const name = /name = "([^"]+)"/.exec(match[0])?.[1] ?? '?';
            const lockedVersion = /version = "([^"]+)"/.exec(match[0])?.[1];
            expect(`rust/Cargo.lock:${name}`, lockedVersion);
        }
    }
    return problems;
}

// `bun cli/scripts/release-version.ts --check` — the gate CI runs.
if (import.meta.main && process.argv.includes('--check')) {
    const root = join(import.meta.dir, '..', '..');
    const problems = checkReleaseVersions(root);
    if (problems.length > 0) {
        console.error('Version sources disagree:\n' + problems.map((line) => `  - ${line}`).join('\n'));
        process.exit(1);
    }
    console.log('All release version sources agree.');
}
