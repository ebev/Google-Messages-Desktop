#!/usr/bin/env node
// Release workflow helpers:
//   - check-baseline: blocks semantic-release until owner-authorized v2.0.0 tag exists in HEAD ancestry
//   - verify-tag-version: enforces exact full SemVer match between tag (minus one leading 'v') and Cargo.toml
//   - record-output: validates and emits GitHub Actions outputs when semantic-release publishes a release

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCargoPackageInfo, validateSemver } from './sync-version.mjs';

export const BASELINE_TAG = 'v2.0.0';
export const DEV_BASELINE_TAG = 'v2.0.0-dev.1';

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

function runGit(cwd, args) {
    try {
        execFileSync('git', args, { cwd, stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

export function checkBaselineTag(
    cwd = process.cwd(),
    baselineTag = BASELINE_TAG,
    branch = process.env.GITHUB_REF_NAME || '',
) {
    const candidates = branch === 'dev' && baselineTag === BASELINE_TAG
        ? [BASELINE_TAG, DEV_BASELINE_TAG]
        : [baselineTag];
    for (const tag of candidates) {
        const ref = `refs/tags/${tag}`;
        if (runGit(cwd, ['rev-parse', '-q', '--verify', ref]) &&
            runGit(cwd, ['merge-base', '--is-ancestor', ref, 'HEAD'])) {
            return {
                allowed: true,
                reason: `Baseline tag ${tag} verified in HEAD ancestry.`,
            };
        }
    }
    return {
        allowed: false,
        reason: `Baseline tag ${candidates.join(' or ')} is not in HEAD ancestry; semantic-release is a no-op until tagged.`,
    };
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
        if (cmd === 'check-baseline') {
            const [branchArg] = args;
            const res = checkBaselineTag(process.cwd(), BASELINE_TAG, branchArg || process.env.GITHUB_REF_NAME || '');
            console.log(res.reason);
            writeGitHubOutput(`allowed=${res.allowed}\n`);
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
                `Unknown subcommand: ${JSON.stringify(cmd)}. Expected check-baseline, verify-tag-version, or record-output.`,
            );
        }
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
}
