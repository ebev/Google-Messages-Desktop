#!/usr/bin/env node
// Synchronizes all version-bearing manifests and lockfiles to a strict SemVer
// release version (e.g. "2.0.1-dev.1" or "2.0.1"). Fails closed on malformed
// input or missing/ambiguous version fields before mutating any file.

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function validateSemver(version) {
    if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
        throw new Error(`Invalid SemVer version: ${JSON.stringify(version)}`);
    }
    return version;
}

function detectEol(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
}

function formatJsonLike(obj, eol) {
    return JSON.stringify(obj, null, 2).replace(/\n/g, eol) + eol;
}

export function readCargoPackageInfo(cargoTomlText) {
    const eol = detectEol(cargoTomlText);
    const lines = cargoTomlText.split(/\r?\n/);
    let inPackage = false;
    let name = null;
    let versionLineIdx = -1;
    let version = null;

    for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim();
        if (/^\[/.test(trimmed)) {
            if (trimmed === '[package]') {
                inPackage = true;
                continue;
            }
            if (inPackage) break;
        }
        if (!inPackage) continue;

        const nameMatch = lines[i].match(/^(\s*name\s*=\s*)"([^"]+)"(\s*)$/);
        if (nameMatch) {
            name = nameMatch[2];
        }
        const verMatch = lines[i].match(/^(\s*version\s*=\s*)"([^"]+)"(\s*)$/);
        if (verMatch) {
            if (versionLineIdx !== -1) {
                throw new Error('Cargo.toml [package] has multiple version entries');
            }
            versionLineIdx = i;
            version = verMatch[2];
        }
    }

    if (!name || versionLineIdx === -1 || !version) {
        throw new Error('Cargo.toml is missing [package] name or version');
    }
    return { name, version, versionLineIdx, lines, eol };
}

function updateCargoToml(cargoTomlText, nextVersion) {
    const { name, versionLineIdx, lines, eol } = readCargoPackageInfo(cargoTomlText);
    lines[versionLineIdx] = lines[versionLineIdx].replace(
        /^(\s*version\s*=\s*)"[^"]+"(\s*)$/,
        `$1"${nextVersion}"$2`,
    );
    return { crateName: name, content: lines.join(eol) };
}

function updateCargoLock(cargoLockText, crateName, nextVersion) {
    const eol = detectEol(cargoLockText);
    const lines = cargoLockText.split(/\r?\n/);
    let inPkg = false;
    let currentMatchesCrate = false;
    const targetVersionLines = [];

    for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim();
        if (trimmed === '[[package]]') {
            inPkg = true;
            currentMatchesCrate = false;
            continue;
        }
        if (/^\[/.test(trimmed)) {
            inPkg = false;
            currentMatchesCrate = false;
            continue;
        }
        if (!inPkg) continue;

        const nameMatch = lines[i].match(/^name\s*=\s*"([^"]+)"\s*$/);
        if (nameMatch) {
            currentMatchesCrate = nameMatch[1] === crateName;
            continue;
        }
        if (currentMatchesCrate && /^version\s*=\s*"[^"]+"\s*$/.test(lines[i])) {
            targetVersionLines.push(i);
            currentMatchesCrate = false;
        }
    }

    if (targetVersionLines.length !== 1) {
        throw new Error(
            `Expected exactly 1 Cargo.lock [[package]] entry for "${crateName}", found ${targetVersionLines.length}`,
        );
    }

    const idx = targetVersionLines[0];
    lines[idx] = lines[idx].replace(/^(\s*version\s*=\s*)"[^"]+"(\s*)$/, `$1"${nextVersion}"$2`);
    return lines.join(eol);
}

export function syncVersions(version, rootDir = process.cwd()) {
    const nextVersion = validateSemver(version);
    const root = resolve(rootDir);

    const pkgPath = join(root, 'package.json');
    const pkgLockPath = join(root, 'package-lock.json');
    const cargoTomlPath = join(root, 'src-tauri', 'Cargo.toml');
    const cargoLockPath = join(root, 'src-tauri', 'Cargo.lock');
    const tauriConfPath = join(root, 'src-tauri', 'tauri.conf.json');

    const pkgRaw = readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(pkgRaw);
    if (typeof pkg.version !== 'string') {
        throw new Error('package.json is missing top-level string "version"');
    }
    pkg.version = nextVersion;

    const lockRaw = readFileSync(pkgLockPath, 'utf8');
    const lock = JSON.parse(lockRaw);
    if (typeof lock.version !== 'string') {
        throw new Error('package-lock.json is missing top-level string "version"');
    }
    if (!lock.packages || !lock.packages[''] || typeof lock.packages[''].version !== 'string') {
        throw new Error('package-lock.json is missing packages[""].version');
    }
    lock.version = nextVersion;
    lock.packages[''].version = nextVersion;

    const cargoRaw = readFileSync(cargoTomlPath, 'utf8');
    const { crateName, content: nextCargoToml } = updateCargoToml(cargoRaw, nextVersion);

    const cargoLockRaw = readFileSync(cargoLockPath, 'utf8');
    const nextCargoLock = updateCargoLock(cargoLockRaw, crateName, nextVersion);

    const tauriRaw = readFileSync(tauriConfPath, 'utf8');
    const tauriConf = JSON.parse(tauriRaw);
    let nextTauriConf = null;
    if (Object.prototype.hasOwnProperty.call(tauriConf, 'version')) {
        if (typeof tauriConf.version !== 'string') {
            throw new Error('src-tauri/tauri.conf.json has a non-string "version" field');
        }
        tauriConf.version = nextVersion;
        nextTauriConf = formatJsonLike(tauriConf, detectEol(tauriRaw));
    }

    // All validations succeeded — write files now.
    writeFileSync(pkgPath, formatJsonLike(pkg, detectEol(pkgRaw)), 'utf8');
    writeFileSync(pkgLockPath, formatJsonLike(lock, detectEol(lockRaw)), 'utf8');
    writeFileSync(cargoTomlPath, nextCargoToml, 'utf8');
    writeFileSync(cargoLockPath, nextCargoLock, 'utf8');
    if (nextTauriConf !== null) {
        writeFileSync(tauriConfPath, nextTauriConf, 'utf8');
    }

    return {
        version: nextVersion,
        updated: [
            'package.json',
            'package-lock.json',
            'src-tauri/Cargo.toml',
            'src-tauri/Cargo.lock',
            ...(nextTauriConf !== null ? ['src-tauri/tauri.conf.json'] : []),
        ],
    };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const [, , version, dir] = process.argv;
    try {
        const result = syncVersions(version, dir || process.cwd());
        console.log(`Synchronized version ${result.version}: ${result.updated.join(', ')}`);
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
}
