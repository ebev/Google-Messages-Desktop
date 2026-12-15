#!/usr/bin/env node
// Builds the tauri-plugin-updater manifest (latest.json) for one release from
// its asset list and the contents of the updater `.sig` files, and writes it
// for release.yml's updater-manifest job to upload. Node stdlib only.
//
// Usage:
//   node scripts/make-latest-json.mjs --tag vX.Y.Z[-dev.N] --release release.json \
//     --assets assets.json --sig-dir DIR --changelog CHANGELOG.md --out latest.json \
//     [--repo owner/name]
//
// release.json is GET /releases/tags/<tag>; assets.json is GET
// /releases/<id>/assets; DIR holds each downloaded `<asset>.sig`.
//
// Platforms: macOS (aarch64, the .app.tar.gz updater artifact) and Windows
// x64/arm64 (the NSIS setup.exe, which the plugin runs with /UPDATE). Each is
// listed under both the plain `{os}-{arch}` key and the `{os}-{arch}-{bundle}`
// key the plugin tries first. Linux is deliberately absent: it is spec-only
// (docs/updater-linux.md), so a Linux build finds no entry and keeps the
// release-page link.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_REPO = 'ebev/Google-Messages-Desktop';

// [manifest keys, release asset name] per platform, for version `ver`. The
// asset names match target_name() and the updater upload step in release.yml.
export function updaterTargets(ver) {
    return [
        [['darwin-aarch64', 'darwin-aarch64-app'], `Google-Messages-${ver}-macos-aarch64-app.tar.gz`],
        [['windows-x86_64', 'windows-x86_64-nsis'], `Google-Messages-${ver}-windows-x64-setup.exe`],
        [['windows-aarch64', 'windows-aarch64-nsis'], `Google-Messages-${ver}-windows-arm64-setup.exe`],
    ];
}

export function buildLatestJson({ tag, version, notes = '', pubDate, assets, signatures, repo = DEFAULT_REPO }) {
    if (typeof tag !== 'string' || tag !== `v${version}`) {
        throw new Error(`tag ${JSON.stringify(tag)} does not match version ${JSON.stringify(version)}`);
    }
    if (typeof pubDate !== 'string' || !pubDate.trim()) {
        throw new Error('pub_date (release published_at) is required');
    }
    const names = new Set((assets || []).map((a) => a && a.name));
    const platforms = {};
    for (const [keys, asset] of updaterTargets(version)) {
        if (!names.has(asset)) throw new Error(`release ${tag} has no asset ${asset}`);
        const signature = String((signatures || {})[asset] ?? '').trim();
        if (!signature) throw new Error(`missing or empty signature for ${asset} (${asset}.sig)`);
        const entry = {
            signature,
            url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`,
        };
        for (const key of keys) platforms[key] = { ...entry };
    }
    return { version, notes, pub_date: pubDate.trim(), platforms };
}

// The CHANGELOG section for `version` as plain text (heading markers, bold,
// code ticks and link targets removed). Prereleases fall back to
// [Unreleased], since -dev.N versions have no section of their own.
export function changelogNotes(changelog, version) {
    const lines = String(changelog || '').split(/\r?\n/);
    const find = (label) => lines.findIndex((l) => l.startsWith(`## [${label}]`));
    let start = find(version);
    if (start < 0 && version.includes('-')) start = find('Unreleased');
    if (start < 0) return '';
    let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
    if (end < 0) end = lines.length;
    return lines
        .slice(start + 1, end)
        .map((l) =>
            l
                .replace(/^#{1,6}\s+/, '')
                .replace(/\*\*(.+?)\*\*/g, '$1')
                .replace(/`([^`]*)`/g, '$1')
                .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'),
        )
        .join('\n')
        .trim();
}

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i += 2) {
        const key = argv[i];
        if (!key.startsWith('--') || i + 1 >= argv.length) throw new Error(`bad argument: ${key}`);
        args[key.slice(2)] = argv[i + 1];
    }
    return args;
}

function main(argv) {
    const args = parseArgs(argv);
    for (const required of ['tag', 'release', 'assets', 'sig-dir', 'changelog', 'out']) {
        if (!args[required]) throw new Error(`--${required} is required`);
    }
    const tag = args.tag;
    if (!tag.startsWith('v')) throw new Error(`tag ${tag} must start with v`);
    const version = tag.slice(1);
    const release = JSON.parse(readFileSync(args.release, 'utf8'));
    const assets = JSON.parse(readFileSync(args.assets, 'utf8'));
    const signatures = {};
    for (const [, asset] of updaterTargets(version)) {
        const path = join(args['sig-dir'], `${asset}.sig`);
        if (existsSync(path)) signatures[asset] = readFileSync(path, 'utf8');
    }
    const manifest = buildLatestJson({
        tag,
        version,
        notes: changelogNotes(readFileSync(args.changelog, 'utf8'), version),
        pubDate: release.published_at || release.created_at || '',
        assets,
        signatures,
        repo: args.repo || DEFAULT_REPO,
    });
    writeFileSync(args.out, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(`Wrote ${args.out}: ${Object.keys(manifest.platforms).join(', ')}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    try {
        main(process.argv.slice(2));
    } catch (e) {
        console.error(`make-latest-json: ${e.message}`);
        process.exit(1);
    }
}
