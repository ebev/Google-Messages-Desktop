#!/usr/bin/env node
// Release workflow helpers:
//   - parseVersionBranch / nextDevReleaseVersion: map version branches (v2.0, v2.0.1, v2.1) to vX.Y.Z-dev.N
//   - next-dev-version: CI helper that computes the next dev tag from branch name + existing git tags
//   - verify-tag-version: enforces exact full SemVer match between tag (minus one leading 'v') and Cargo.toml
//   - record-output: validates and emits GitHub Actions outputs

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCargoPackageInfo, validateSemver } from './sync-version.mjs';

export function parseVersionBranch(branchName) {
    if (typeof branchName !== 'string') return null;
    const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/.exec(branchName.trim());
    if (!match) return null;
    const [, major, minor, patch] = match;
    return `${major}.${minor}.${patch ?? '0'}`;
}

export function nextDevReleaseVersion(branchName, currentVersion = '', existingTags = []) {
    const base = parseVersionBranch(branchName);
    if (!base) return null;

    const stableTag = `v${base}`;
    if (existingTags.includes(stableTag)) {
        throw new Error(`Stable tag ${stableTag} already exists; refusing to cut a dev prerelease.`);
    }

    let maxN = 0;
    if (typeof currentVersion === 'string') {
        const currentPrefix = `${base}-dev.`;
        if (currentVersion.startsWith(currentPrefix)) {
            const suffix = currentVersion.slice(currentPrefix.length);
            if (/^[1-9]\d*$/.test(suffix)) {
                maxN = Number.parseInt(suffix, 10);
            }
        }
    }

    const prefix = `v${base}-dev.`;
    for (const tag of existingTags) {
        if (typeof tag !== 'string' || !tag.startsWith(prefix)) continue;
        const suffix = tag.slice(prefix.length);
        if (!/^[1-9]\d*$/.test(suffix)) continue;
        const n = Number.parseInt(suffix, 10);
        if (n > maxN) maxN = n;
    }

    return `${base}-dev.${maxN + 1}`;
}

export function isPrereleaseVersion(version) {
    const valid = validateSemver(version);
    const withoutBuild = valid.split('+')[0];
    return withoutBuild.includes('-');
}

export function verifyTagMatchesCargoVersion(tag, cargoVersion) {
    if (typeof tag !== 'string' || !tag.startsWith('v') || tag.startsWith('vv')) {
        throw new Error(`Tag must start with a single leading "v": ${JSON.stringify(tag)}`);
    }
    const tagVersion = validateSemver(tag.slice(1));
    const crateVersion = validateSemver(cargoVersion);
    if (tagVersion !== crateVersion) {
        throw new Error(
            `Version mismatch: tag=${tag} (version ${tagVersion}) does not match Cargo.toml version ${crateVersion}`,
        );
    }
    return {
        tag,
        version: tagVersion,
        prerelease: isPrereleaseVersion(tagVersion),
    };
}

export function formatReleaseOutputs(tag, version, channel = '') {
    const checked = verifyTagMatchesCargoVersion(tag, version);
    const normalizedChannel =
        typeof channel === 'string' && channel.trim() !== '' ? channel.trim() : 'stable';
    if (!/^[a-zA-Z0-9._-]+$/.test(normalizedChannel)) {
        throw new Error(`Invalid release channel: ${JSON.stringify(channel)}`);
    }
    return [
        'released=true',
        `tag=${checked.tag}`,
        `version=${checked.version}`,
        `prerelease=${checked.prerelease}`,
        `channel=${normalizedChannel}`,
    ].join('\n') + '\n';
}

function readGitLines(cwd, args) {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8' });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function writeGitHubOutput(lines) {
    const outFile = process.env.GITHUB_OUTPUT;
    if (outFile) {
        appendFileSync(outFile, lines, 'utf8');
    }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const [, , cmd, ...args] = process.argv;
    try {
        if (cmd === 'next-dev-version') {
            const branch = args[0] || process.env.GITHUB_REF_NAME || '';
            const base = parseVersionBranch(branch);
            if (!base) {
                console.log(`Branch ${JSON.stringify(branch)} is not a version branch (vX.Y or vX.Y.Z); skipping dev release.`);
                writeGitHubOutput('should_release=false\n');
            } else {
                const headTags = readGitLines(process.cwd(), ['tag', '--points-at', 'HEAD']);
                const alreadyTagged = headTags.some((t) => t === `v${base}` || t.startsWith(`v${base}-dev.`));
                const commitMsg = execFileSync('git', ['log', '-1', '--pretty=%B'], { cwd: process.cwd(), encoding: 'utf8' });
                if (alreadyTagged || commitMsg.includes('[skip ci]')) {
                    console.log(`HEAD already tagged (${headTags.join(', ') || 'none'}) or marked [skip ci]; skipping dev release.`);
                    writeGitHubOutput('should_release=false\n');
                } else {
                    const cargoPath = join(process.cwd(), 'src-tauri', 'Cargo.toml');
                    const { version: currentVersion } = readCargoPackageInfo(readFileSync(cargoPath, 'utf8'));
                    const allTags = readGitLines(process.cwd(), ['tag', '-l']);
                    const version = nextDevReleaseVersion(branch, currentVersion, allTags);
                    const tag = `v${version}`;
                    console.log(`Computed next dev release for ${branch}: ${tag}`);
                    writeGitHubOutput(`should_release=true\nversion=${version}\ntag=${tag}\n`);
                }
            }
        } else if (cmd === 'verify-tag-version') {
            const [rawTag, cargoTomlPath] = args;
            const cargoPath = cargoTomlPath || join(process.cwd(), 'src-tauri', 'Cargo.toml');
            const { version: cargoVersion } = readCargoPackageInfo(readFileSync(cargoPath, 'utf8'));
            const res = verifyTagMatchesCargoVersion(rawTag, cargoVersion);
            console.log(
                `Tag ${res.tag} matches Cargo.toml version ${res.version} (prerelease=${res.prerelease})`,
            );
            writeGitHubOutput(
                `tag=${res.tag}\nversion=${res.version}\nprerelease=${res.prerelease}\n`,
            );
        } else if (cmd === 'record-output') {
            const [tag, version, channel] = args;
            const payload = formatReleaseOutputs(tag, version, channel);
            writeGitHubOutput(payload);
            console.log(payload.trim());
        } else {
            throw new Error(
                `Unknown subcommand: ${JSON.stringify(cmd)}. Expected next-dev-version, verify-tag-version, or record-output.`,
            );
        }
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
}
