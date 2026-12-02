// Tests for semantic-release configuration, version synchronization,
// baseline safety gate, tag/version verification, and workflow wiring.
//
// Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const {
    validateSemver,
    syncVersions,
} = await import('../scripts/sync-version.mjs');

const {
    checkBaselineTag,
    isPrereleaseVersion,
    verifyTagMatchesCargoVersion,
    formatReleaseOutputs,
} = await import('../scripts/release-helpers.mjs');

function makeTempProject({ tauriConfVersion } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'gm-v31-sync-'));
    mkdirSync(join(dir, 'src-tauri'), { recursive: true });
    cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
    cpSync(join(ROOT, 'package-lock.json'), join(dir, 'package-lock.json'));
    cpSync(join(ROOT, 'src-tauri/Cargo.toml'), join(dir, 'src-tauri/Cargo.toml'));
    cpSync(join(ROOT, 'src-tauri/Cargo.lock'), join(dir, 'src-tauri/Cargo.lock'));
    cpSync(join(ROOT, 'src-tauri/tauri.conf.json'), join(dir, 'src-tauri/tauri.conf.json'));
    if (tauriConfVersion !== undefined) {
        const confPath = join(dir, 'src-tauri/tauri.conf.json');
        const conf = JSON.parse(readFileSync(confPath, 'utf8'));
        conf.version = tauriConfVersion;
        writeFileSync(confPath, JSON.stringify(conf, null, 2) + '\n', 'utf8');
    }
    return dir;
}

function readCargoPackageVersion(dir) {
    const toml = readFileSync(join(dir, 'src-tauri/Cargo.toml'), 'utf8');
    const pkgBlock = toml.split(/\r?\n(?=\[)/).find((section) => /^\[package\]\r?\n/.test(section));
    const match = pkgBlock && pkgBlock.match(/^version\s*=\s*"([^"]+)"/m);
    return match ? match[1] : null;
}

function readCargoLockPackageVersion(dir, pkgName = 'google-messages') {
    const lock = readFileSync(join(dir, 'src-tauri/Cargo.lock'), 'utf8');
    const blocks = lock.split(/\r?\n(?=\[\[package\]\])/);
    const matches = blocks.filter((b) => new RegExp(`^name\\s*=\\s*"${pkgName}"$`, 'm').test(b));
    assert.equal(matches.length, 1, `expected single Cargo.lock entry for ${pkgName}`);
    const match = matches[0].match(/^version\s*=\s*"([^"]+)"/m);
    return match ? match[1] : null;
}

function git(cwd, args) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
        },
    }).trim();
}

test('syncVersions updates all version-bearing manifests and lockfiles to 2.0.1-dev.1 then 2.0.1', (t) => {
    const dir = makeTempProject();
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Step 1: prerelease 2.0.1-dev.1
    syncVersions('2.0.1-dev.1', dir);

    const pkg1 = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const lock1 = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    const tauri1 = JSON.parse(readFileSync(join(dir, 'src-tauri/tauri.conf.json'), 'utf8'));
    assert.equal(pkg1.version, '2.0.1-dev.1');
    assert.equal(lock1.version, '2.0.1-dev.1');
    assert.equal(lock1.packages[''].version, '2.0.1-dev.1');
    assert.equal(readCargoPackageVersion(dir), '2.0.1-dev.1');
    assert.equal(readCargoLockPackageVersion(dir), '2.0.1-dev.1');
    assert.equal('version' in tauri1, false, 'tauri.conf.json keeps omitting version when not originally set');

    // Step 2: promote to stable 2.0.1
    syncVersions('2.0.1', dir);

    const pkg2 = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const lock2 = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    assert.equal(pkg2.version, '2.0.1');
    assert.equal(lock2.version, '2.0.1');
    assert.equal(lock2.packages[''].version, '2.0.1');
    assert.equal(readCargoPackageVersion(dir), '2.0.1');
    assert.equal(readCargoLockPackageVersion(dir), '2.0.1');
});

test('syncVersions also updates src-tauri/tauri.conf.json when it defines an explicit version field', (t) => {
    const dir = makeTempProject({ tauriConfVersion: '2.0.0' });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    syncVersions('2.0.1-dev.1', dir);
    assert.equal(
        JSON.parse(readFileSync(join(dir, 'src-tauri/tauri.conf.json'), 'utf8')).version,
        '2.0.1-dev.1',
    );

    syncVersions('2.0.1', dir);
    assert.equal(
        JSON.parse(readFileSync(join(dir, 'src-tauri/tauri.conf.json'), 'utf8')).version,
        '2.0.1',
    );
});

test('syncVersions fails closed on malformed version input without mutating any file', (t) => {
    const dir = makeTempProject();
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const beforePkg = readFileSync(join(dir, 'package.json'), 'utf8');
    const beforeLock = readFileSync(join(dir, 'package-lock.json'), 'utf8');
    const beforeCargo = readFileSync(join(dir, 'src-tauri/Cargo.toml'), 'utf8');
    const beforeCargoLock = readFileSync(join(dir, 'src-tauri/Cargo.lock'), 'utf8');

    const badVersions = [
        '',
        '   ',
        'v2.0.1',
        '2.0',
        '02.0.1',
        '2.0.1-',
        '2.0.1-dev.01',
        '2.0.1-dev..1',
        '2.0.1; echo pwned',
        '2.0.1\nname = "evil"',
        'snapshots',
    ];

    for (const bad of badVersions) {
        assert.throws(() => validateSemver(bad), `validateSemver rejects ${JSON.stringify(bad)}`);
        assert.throws(() => syncVersions(bad, dir), `syncVersions rejects ${JSON.stringify(bad)}`);
    }

    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), beforePkg);
    assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), beforeLock);
    assert.equal(readFileSync(join(dir, 'src-tauri/Cargo.toml'), 'utf8'), beforeCargo);
    assert.equal(readFileSync(join(dir, 'src-tauri/Cargo.lock'), 'utf8'), beforeCargoLock);
});

test('verifyTagMatchesCargoVersion requires exact full version match after stripping one leading v and reports prerelease flag', () => {
    assert.deepEqual(
        verifyTagMatchesCargoVersion('v2.0.1-dev.1', '2.0.1-dev.1'),
        { tag: 'v2.0.1-dev.1', version: '2.0.1-dev.1', prerelease: true },
    );
    assert.deepEqual(
        verifyTagMatchesCargoVersion('v2.0.1', '2.0.1'),
        { tag: 'v2.0.1', version: '2.0.1', prerelease: false },
    );
    assert.deepEqual(
        verifyTagMatchesCargoVersion('v2.0.0', '2.0.0'),
        { tag: 'v2.0.0', version: '2.0.0', prerelease: false },
    );

    // Must NOT strip prerelease suffix when matching against Cargo.toml
    assert.throws(() => verifyTagMatchesCargoVersion('v2.0.1-dev.1', '2.0.1'));
    assert.throws(() => verifyTagMatchesCargoVersion('v2.0.1', '2.0.1-dev.1'));
    assert.throws(() => verifyTagMatchesCargoVersion('v2.0.0-TEST1', '2.0.0'));
    // Must require exactly one leading 'v'
    assert.throws(() => verifyTagMatchesCargoVersion('2.0.1', '2.0.1'));
    assert.throws(() => verifyTagMatchesCargoVersion('vv2.0.1', '2.0.1'));
    assert.throws(() => verifyTagMatchesCargoVersion('snapshots', '2.0.0'));

    assert.equal(isPrereleaseVersion('2.0.1-dev.1'), true);
    assert.equal(isPrereleaseVersion('2.1.0-rc.1'), true);
    assert.equal(isPrereleaseVersion('2.0.1'), false);
    assert.equal(isPrereleaseVersion('2.0.0'), false);
});

test('formatReleaseOutputs validates tag/version consistency and reports prerelease flag', () => {
    const devOut = formatReleaseOutputs('v2.0.1-dev.1', '2.0.1-dev.1', 'dev');
    assert.match(devOut, /^released=true$/m);
    assert.match(devOut, /^tag=v2\.0\.1-dev\.1$/m);
    assert.match(devOut, /^version=2\.0\.1-dev\.1$/m);
    assert.match(devOut, /^prerelease=true$/m);
    assert.match(devOut, /^channel=dev$/m);

    const stableOut = formatReleaseOutputs('v2.0.1', '2.0.1', '');
    assert.match(stableOut, /^released=true$/m);
    assert.match(stableOut, /^tag=v2\.0\.1$/m);
    assert.match(stableOut, /^version=2\.0\.1$/m);
    assert.match(stableOut, /^prerelease=false$/m);
    assert.match(stableOut, /^channel=stable$/m);

    assert.throws(() => formatReleaseOutputs('v2.0.1', '2.0.1-dev.1', 'dev'));
    assert.throws(() => formatReleaseOutputs('bad-tag', '2.0.1', ''));
});

test('checkBaselineTag blocks semantic-release until owner-authorized v2.0.0 tag exists in HEAD ancestry', (t) => {
    const repo = mkdtempSync(join(tmpdir(), 'gm-v31-git-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));

    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'chore: initial 2.0.0 candidate']);

    // Historical unrelated tags must NOT unlock semantic-release
    git(repo, ['tag', '2.1.0-beta.1']);
    git(repo, ['tag', 'snapshots']);
    const before = checkBaselineTag(repo);
    assert.equal(before.allowed, false, 'no-op while v2.0.0 baseline tag does not exist');
    assert.equal(checkBaselineTag(repo, undefined, 'dev').allowed, false, 'dev also no-ops without v2.0.0 or v2.0.0-dev.1');

    // Tagging v2.0.0-dev.1 unlocks dev prereleases while keeping main gated until v2.0.0
    git(repo, ['checkout', '-b', 'dev-pre']);
    git(repo, ['tag', 'v2.0.0-dev.1']);
    assert.equal(checkBaselineTag(repo, undefined, 'dev').allowed, true, 'dev allowed once v2.0.0-dev.1 is in ancestry');
    assert.equal(checkBaselineTag(repo, undefined, 'main').allowed, false, 'main remains gated until v2.0.0 exists');
    git(repo, ['checkout', 'main']);

    // Create an unmerged branch before v2.0.0 is tagged on main
    git(repo, ['checkout', '-b', 'stale-dev']);
    writeFileSync(join(repo, 'README.md'), 'stale\n', 'utf8');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'fix: stale branch change']);

    // Tag v2.0.0 on main (not an ancestor of stale-dev)
    git(repo, ['checkout', 'main']);
    writeFileSync(join(repo, 'README.md'), 'v2.0.0\n', 'utf8');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'chore: finalize v2.0.0']);
    git(repo, ['tag', 'v2.0.0']);

    const onMainAtTag = checkBaselineTag(repo);
    assert.equal(onMainAtTag.allowed, true, 'allowed on main once v2.0.0 exists');

    // Branch dev from v2.0.0 and add a fix commit
    git(repo, ['checkout', '-b', 'dev']);
    writeFileSync(join(repo, 'README.md'), 'v2.0.1-dev.1\n', 'utf8');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'fix: first dev fix after v2.0.0']);
    const onDevAfterTag = checkBaselineTag(repo);
    assert.equal(onDevAfterTag.allowed, true, 'allowed on dev when v2.0.0 is in ancestry');

    // Stale branch without v2.0.0 in ancestry stays blocked
    git(repo, ['checkout', 'stale-dev']);
    const onStaleDev = checkBaselineTag(repo);
    assert.equal(onStaleDev.allowed, false, 'blocked when v2.0.0 is not an ancestor of HEAD');
});

test('NSIS template upgrades newer versions in place without uninstall and blocks downgrades', () => {
    const conf = JSON.parse(readFileSync(join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
    assert.equal(conf.bundle.windows.allowDowngrades, false, 'downgrades remain disabled');
    assert.equal(conf.bundle.windows.nsis.template, 'windows/nsis/installer.nsi');

    const template = readFileSync(join(ROOT, 'src-tauri/windows/nsis/installer.nsi'), 'utf8');
    const start = template.indexOf('Function PageReinstall');
    const end = template.indexOf('Function PageReinstallUpdateSelection', start);
    assert.ok(start >= 0 && end > start, 'pinned template contains Tauri PageReinstall implementation');
    const page = template.slice(start, end);
    assert.match(page, /; BEGIN GOOGLE MESSAGES: default in-place upgrade; preserve WiX migration\./);
    assert.match(page, /\$R0 = 1[\s\S]*?\$WixMode = 0[\s\S]*?Abort/);
    assert.match(page, /ALLOWDOWNGRADES/);
    assert.match(page, /StrCpy \$R2 "\$\(addOrReinstall\)"/,
        'same-version reinstall still uses Tauri maintenance page');
    assert.match(template, /Derived from tauri-apps\/tauri tauri-v2\.11\.2/);
    assert.ok(existsSync(join(ROOT, 'src-tauri/windows/nsis/LICENSE_MIT')),
        'pinned Tauri template retains its MIT license notice');
});

test('semantic-release config and GitHub Actions workflows enforce branch, gate, tag, and snapshot rules', () => {
    const releaserc = JSON.parse(readFileSync(join(ROOT, '.releaserc.json'), 'utf8'));
    assert.deepEqual(releaserc.branches, [
        'main',
        { name: 'dev', channel: 'dev', prerelease: 'dev' },
    ]);
    assert.equal(releaserc.tagFormat, 'v${version}');

    const pluginNames = releaserc.plugins.map((p) => (Array.isArray(p) ? p[0] : p));
    assert.ok(pluginNames.includes('@semantic-release/commit-analyzer'));
    assert.ok(pluginNames.includes('@semantic-release/release-notes-generator'));
    assert.ok(pluginNames.includes('@semantic-release/exec'));
    assert.ok(pluginNames.includes('@semantic-release/git'));
    assert.ok(pluginNames.includes('@semantic-release/github'));

    const analyzer = releaserc.plugins.find((p) => Array.isArray(p) && p[0] === '@semantic-release/commit-analyzer');
    assert.equal(analyzer[1].preset, 'conventionalcommits');

    const gitPlugin = releaserc.plugins.find((p) => Array.isArray(p) && p[0] === '@semantic-release/git');
    for (const asset of [
        'package.json',
        'package-lock.json',
        'src-tauri/Cargo.toml',
        'src-tauri/Cargo.lock',
        'src-tauri/tauri.conf.json',
    ]) {
        assert.ok(gitPlugin[1].assets.includes(asset), `@semantic-release/git includes ${asset}`);
    }

    const ciYml = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    assert.match(ciYml, /needs:\s*\[script-tests,\s*rust,\s*windows\]/);
    assert.match(ciYml, /github\.server_url == 'https:\/\/github\.com'/);
    assert.match(ciYml, /github\.event_name == 'push'/);
    assert.match(ciYml, /refs\/heads\/main/);
    assert.match(ciYml, /refs\/heads\/dev/);
    assert.match(ciYml, /release-helpers\.mjs check-baseline/);
    assert.match(ciYml, /uses:\s*\.\/\.github\/workflows\/release\.yml/);

    const releaseYml = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
    assert.match(releaseYml, /tags:\s*\['v\*'\]/);
    assert.match(releaseYml, /workflow_call:/);
    assert.match(releaseYml, /release-helpers\.mjs verify-tag-version/);
    assert.equal(
        releaseYml.includes('%%-*'),
        false,
        'release.yml must NOT strip prerelease suffix when matching tag to Cargo.toml',
    );

    const artifactsYml = readFileSync(join(ROOT, '.github/workflows/build-artifacts.yml'), 'utf8');
    assert.equal(/^\s*push:\s*$/m.test(artifactsYml), false, 'build-artifacts.yml must not auto-trigger on push');
    assert.equal(
        artifactsYml.includes('/releases/tags/$snaptag'),
        false,
        'build-artifacts.yml must not mutate the historical snapshots release',
    );
});
