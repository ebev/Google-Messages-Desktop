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
    parseVersionBranch,
    nextDevReleaseVersion,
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

test('parseVersionBranch maps version branch names to SemVer base and rejects non-version branches', () => {
    assert.equal(parseVersionBranch('v2.0'), '2.0.0');
    assert.equal(parseVersionBranch('v2.1'), '2.1.0');
    assert.equal(parseVersionBranch('v2.0.1'), '2.0.1');
    assert.equal(parseVersionBranch('v10.2.3'), '10.2.3');
    assert.equal(parseVersionBranch('main'), null);
    assert.equal(parseVersionBranch('dev'), null);
    assert.equal(parseVersionBranch('kiro/v31b'), null);
    assert.equal(parseVersionBranch('v2'), null);
    assert.equal(parseVersionBranch('v2.0-foo'), null);
    assert.equal(parseVersionBranch('2.0.0'), null);
});

test('nextDevReleaseVersion increments dev.N from Cargo.toml (with tag floor) and blocks after stable tag', () => {
    assert.equal(nextDevReleaseVersion('v2.0', '2.0.0', []), '2.0.0-dev.1');
    assert.equal(nextDevReleaseVersion('v2.0', '2.0.0-dev.3', []), '2.0.0-dev.4');
    assert.equal(nextDevReleaseVersion('v2.0', '2.0.0-dev.9', []), '2.0.0-dev.10');
    assert.equal(
        nextDevReleaseVersion('v2.0', '2.0.0-dev.3', ['v2.0.0-dev.5']),
        '2.0.0-dev.6',
    );
    assert.equal(
        nextDevReleaseVersion('v2.1', '2.0.0-dev.4', ['v2.0.0']),
        '2.1.0-dev.1',
    );
    assert.equal(
        nextDevReleaseVersion('v2.0.1', '2.0.1-dev.3', ['v2.0.0']),
        '2.0.1-dev.4',
    );
    assert.equal(nextDevReleaseVersion('main', '2.0.0-dev.1', []), null);
    assert.throws(
        () => nextDevReleaseVersion('v2.0', '2.0.0-dev.1', ['v2.0.0']),
        /already exists/,
    );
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

test('GitHub Actions workflows enforce branch-based dev.N releases, gate, tag, and snapshot rules', () => {
    assert.equal(existsSync(join(ROOT, '.releaserc.json')), false, '.releaserc.json is removed');

    const ciYml = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    assert.match(ciYml, /needs:\s*\[script-tests,\s*rust,\s*windows\]/);
    assert.match(ciYml, /github\.server_url == 'https:\/\/github\.com'/);
    assert.match(ciYml, /github\.event_name == 'push'/);
    assert.match(ciYml, /startsWith\(github\.ref,\s*'refs\/heads\/v'\)/);
    assert.match(ciYml, /release-helpers\.mjs next-dev-version/);
    assert.match(ciYml, /uses:\s*\.\/\.github\/workflows\/release\.yml/);

    const releaseYml = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
    assert.match(releaseYml, /tags:\s*\['v\*'\]/);
    assert.match(releaseYml, /workflow_call:/);
    assert.match(releaseYml, /workflow_dispatch:/, 'packaging can be re-run for an existing tag');
    assert.match(releaseYml, /release-helpers\.mjs verify-tag-version/);
    assert.match(releaseYml, /prune-prereleases:/, 'older -dev.N releases are pruned');
    assert.match(releaseYml, /-X DELETE -H "\$auth" "\$API\/releases\/\$id"/,
        'pruning deletes superseded release objects');
    assert.match(releaseYml, /-X DELETE -H "\$auth" "\$API\/git\/refs\/tags\/\$del_tag"/,
        'pruning also deletes superseded -dev.N tags');
    assert.equal(
        /json\.load\(open\(sys\.argv\[1\]\)\)/.test(releaseYml),
        false,
        'JSON reads must specify encoding=utf-8; Windows defaults to cp1252 and chokes on non-ASCII release notes',
    );
    assert.equal(
        releaseYml.includes('json.load(sys.stdin)'),
        false,
        'stdin JSON must be decoded as UTF-8 bytes, not the platform locale',
    );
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


// --- Updater manifest (latest.json) ---

const MANIFEST_VER = '2.1.0-dev.1';
const MANIFEST_TAG = `v${MANIFEST_VER}`;
const DL = `https://github.com/ebev/Google-Messages-Desktop/releases/download/${MANIFEST_TAG}`;
const CANNED_ASSETS = [
    `Google-Messages-${MANIFEST_VER}-linux-amd64.deb`,
    `Google-Messages-${MANIFEST_VER}-linux-amd64.deb.sig`,
    `Google-Messages-${MANIFEST_VER}-linux-x86_64.rpm`,
    `Google-Messages-${MANIFEST_VER}-macos-aarch64.dmg`,
    `Google-Messages-${MANIFEST_VER}-macos-aarch64-app.tar.gz`,
    `Google-Messages-${MANIFEST_VER}-macos-aarch64-app.tar.gz.sig`,
    `Google-Messages-${MANIFEST_VER}-windows-x64-setup.exe`,
    `Google-Messages-${MANIFEST_VER}-windows-x64-setup.exe.sig`,
    `Google-Messages-${MANIFEST_VER}-windows-arm64-setup.exe`,
    `Google-Messages-${MANIFEST_VER}-windows-arm64-setup.exe.sig`,
].map((name) => ({ name }));
const CANNED_SIGNATURES = {
    [`Google-Messages-${MANIFEST_VER}-macos-aarch64-app.tar.gz`]: 'SIG-MAC\n',
    [`Google-Messages-${MANIFEST_VER}-windows-x64-setup.exe`]: 'SIG-X64',
    [`Google-Messages-${MANIFEST_VER}-windows-arm64-setup.exe`]: 'SIG-ARM64',
    [`Google-Messages-${MANIFEST_VER}-linux-amd64.deb`]: 'SIG-DEB',
};

test('buildLatestJson builds the updater manifest for macOS and both Windows arches, and no Linux entry', async () => {
    const { buildLatestJson } = await import('../scripts/make-latest-json.mjs');
    const manifest = buildLatestJson({
        tag: MANIFEST_TAG,
        version: MANIFEST_VER,
        notes: 'Line one\nLine "two"',
        pubDate: '2026-12-15T10:00:00Z',
        assets: CANNED_ASSETS,
        signatures: CANNED_SIGNATURES,
    });
    const mac = { signature: 'SIG-MAC', url: `${DL}/Google-Messages-${MANIFEST_VER}-macos-aarch64-app.tar.gz` };
    const x64 = { signature: 'SIG-X64', url: `${DL}/Google-Messages-${MANIFEST_VER}-windows-x64-setup.exe` };
    const arm64 = { signature: 'SIG-ARM64', url: `${DL}/Google-Messages-${MANIFEST_VER}-windows-arm64-setup.exe` };
    assert.deepEqual(manifest, {
        version: MANIFEST_VER,
        notes: 'Line one\nLine "two"',
        pub_date: '2026-12-15T10:00:00Z',
        platforms: {
            'darwin-aarch64': mac,
            'darwin-aarch64-app': mac,
            'windows-x86_64': x64,
            'windows-x86_64-nsis': x64,
            'windows-aarch64': arm64,
            'windows-aarch64-nsis': arm64,
        },
    });
    assert.equal(
        Object.keys(manifest.platforms).some((k) => k.startsWith('linux')),
        false,
        'Linux is spec-only (docs/updater-linux.md): no manifest entry',
    );
    // Serialized form escapes newlines and quotes in the notes.
    assert.match(JSON.stringify(manifest), /"notes":"Line one\\nLine \\"two\\""/);
});

test('buildLatestJson fails closed when an installer or its signature is missing, or the tag and version disagree', async () => {
    const { buildLatestJson } = await import('../scripts/make-latest-json.mjs');
    const base = {
        tag: MANIFEST_TAG,
        version: MANIFEST_VER,
        notes: '',
        pubDate: '2026-12-15T10:00:00Z',
        assets: CANNED_ASSETS,
        signatures: CANNED_SIGNATURES,
    };
    assert.doesNotThrow(() => buildLatestJson(base));
    assert.throws(
        () => buildLatestJson({ ...base, assets: CANNED_ASSETS.filter((a) => !a.name.includes('arm64-setup.exe')) }),
        /windows-arm64-setup\.exe/,
    );
    const noMacSig = { ...CANNED_SIGNATURES };
    delete noMacSig[`Google-Messages-${MANIFEST_VER}-macos-aarch64-app.tar.gz`];
    assert.throws(() => buildLatestJson({ ...base, signatures: noMacSig }), /signature/);
    assert.throws(() => buildLatestJson({ ...base, signatures: { ...CANNED_SIGNATURES, [`Google-Messages-${MANIFEST_VER}-windows-x64-setup.exe`]: '  ' } }), /signature/);
    assert.throws(() => buildLatestJson({ ...base, tag: 'v2.1.0' }), /tag/);
    assert.throws(() => buildLatestJson({ ...base, pubDate: '' }), /pub_date/);
});

test('changelogNotes takes the release section as plain text, falling back to Unreleased for prereleases', async () => {
    const { changelogNotes } = await import('../scripts/make-latest-json.mjs');
    const changelog = [
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '### Added',
        '- **In-app install** of updates via `latest.json` ([docs](docs/x.md)).',
        '',
        '## [2.0.1] - 2026-12-14',
        '',
        '### Fixed',
        '- Same-name replies.',
        '',
        '## [2.0.0] - 2026-12-02',
        '- Older.',
    ].join('\n');
    assert.equal(changelogNotes(changelog, '2.0.1'), 'Fixed\n- Same-name replies.');
    assert.equal(changelogNotes(changelog, '2.1.0-dev.1'), 'Added\n- In-app install of updates via latest.json (docs).');
    assert.equal(changelogNotes(changelog, '9.9.9'), '', 'stable versions never borrow Unreleased notes');
});

test('make-latest-json CLI writes latest.json from a release asset listing and downloaded .sig files', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gm-latest-json-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const sigDir = join(dir, 'sigs');
    mkdirSync(sigDir);
    for (const [name, sig] of Object.entries(CANNED_SIGNATURES)) writeFileSync(join(sigDir, `${name}.sig`), sig);
    writeFileSync(join(dir, 'release.json'), JSON.stringify({ tag_name: MANIFEST_TAG, published_at: '2026-12-15T10:00:00Z' }));
    writeFileSync(join(dir, 'assets.json'), JSON.stringify(CANNED_ASSETS));
    writeFileSync(join(dir, 'CHANGELOG.md'), '## [Unreleased]\n\n- New thing.\n');
    const out = join(dir, 'latest.json');

    execFileSync(process.execPath, [
        join(ROOT, 'scripts/make-latest-json.mjs'),
        '--tag', MANIFEST_TAG,
        '--release', join(dir, 'release.json'),
        '--assets', join(dir, 'assets.json'),
        '--sig-dir', sigDir,
        '--changelog', join(dir, 'CHANGELOG.md'),
        '--out', out,
    ]);

    const manifest = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(manifest.version, MANIFEST_VER);
    assert.equal(manifest.notes, '- New thing.');
    assert.equal(manifest.pub_date, '2026-12-15T10:00:00Z');
    assert.equal(manifest.platforms['windows-x86_64'].signature, 'SIG-X64');
    assert.equal(manifest.platforms['darwin-aarch64'].url, `${DL}/Google-Messages-${MANIFEST_VER}-macos-aarch64-app.tar.gz`);
});

test('release workflow signs updater artifacts, uploads them, and publishes latest.json after every leg', () => {
    const releaseYml = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
    assert.match(releaseYml, /TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/);
    assert.match(releaseYml, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD:\s*""/);
    assert.match(releaseYml, /npm run tauri build -- -b dmg,app/, 'macOS also builds the .app the updater tarball comes from');
    assert.match(releaseYml, /name: Upload updater artifacts and manifest/);
    assert.match(releaseYml, /-macos-aarch64-app\.tar\.gz/);
    assert.match(releaseYml, /setup\.exe\.sig/);

    const job = releaseYml.slice(releaseYml.indexOf('\n  updater-manifest:'));
    assert.ok(job.length > 1, 'updater-manifest job exists');
    assert.match(job, /needs:\s*\[packages\]/);
    assert.match(job, /if:\s*github\.server_url == 'https:\/\/github\.com'/);
    assert.match(job, /scripts\/make-latest-json\.mjs/);
    assert.match(job, /name=latest\.json/, 'uploads the manifest as an asset named exactly latest.json');
    assert.match(job, /secrets\.GITHUB_TOKEN/);

    // The private key is only handed to the build steps, never to npm ci.
    const npmCi = releaseYml.slice(releaseYml.indexOf('- name: Install npm dependencies'), releaseYml.indexOf('- name: Install Linux build dependencies'));
    assert.equal(npmCi.includes('TAURI_SIGNING_PRIVATE_KEY'), false);
});
