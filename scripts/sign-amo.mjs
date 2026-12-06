import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const AMO_API_BASE = 'https://addons.mozilla.org/api/v5';
const APPROVAL_TIMEOUT_PATTERN = /Approval:\s*timeout exceeded/i;

/**
 * Create an HS256 JWT for Mozilla Add-ons (AMO) API v5 authentication.
 * @param {string} apiKey
 * @param {string} apiSecret
 * @param {{ nowSeconds?: number, expiresInSeconds?: number }} [options]
 * @returns {string}
 */
export function createAmoJwt(apiKey, apiSecret, { nowSeconds, expiresInSeconds = 300 } = {}) {
  if (!apiKey || !apiSecret) {
    throw new Error('apiKey and apiSecret are required to sign an AMO JWT.');
  }
  const iat = nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: apiKey,
      jti: randomUUID(),
      iat,
      exp: iat + expiresInSeconds
    })
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', apiSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

/**
 * Classify an AMO version API record into missing, approved, rejected, or pending.
 * @param {Record<string, any> | null | undefined} record
 */
export function classifyAmoVersion(record) {
  if (!record) {
    return { state: 'missing' };
  }
  const editUrl = record.edit_url ?? null;
  const status = record.file?.status || 'unknown';
  if (status === 'public' && record.file?.url) {
    return { state: 'approved', fileUrl: record.file.url, editUrl };
  }
  if (status === 'disabled') {
    return { state: 'rejected', fileStatus: 'disabled', editUrl };
  }
  return { state: 'pending', fileStatus: status, editUrl };
}

/**
 * Look up a specific extension version (including unlisted) from AMO API v5.
 * @param {{ addonId: string, version: string, apiKey: string, apiSecret: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<Record<string, any> | null>}
 */
export async function fetchAmoVersion({ addonId, version, apiKey, apiSecret, fetchImpl = fetch }) {
  const url = `${AMO_API_BASE}/addons/addon/${encodeURIComponent(addonId)}/versions/?filter=all_with_unlisted`;
  const token = createAmoJwt(apiKey, apiSecret);
  const response = await fetchImpl(url, {
    headers: {
      Authorization: `JWT ${token}`,
      Accept: 'application/json',
      'User-Agent': 'roomy-firefox-build'
    }
  });

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`AMO version lookup failed (${response.status} ${response.statusText}): ${body}`);
  }

  const data = await response.json();
  const matches = (data.results || []).filter(item => item && item.version === version);
  return matches.find(item => item.channel === 'unlisted') ?? matches[0] ?? null;
}

/**
 * Download an approved signed XPI file from AMO.
 * @param {{ fileUrl: string, destPath: string, apiKey: string, apiSecret: string, fetchImpl?: typeof fetch }} options
 */
export async function downloadAmoXpi({ fileUrl, destPath, apiKey, apiSecret, fetchImpl = fetch }) {
  const token = createAmoJwt(apiKey, apiSecret);
  const response = await fetchImpl(fileUrl, {
    headers: {
      Authorization: `JWT ${token}`,
      'User-Agent': 'roomy-firefox-build'
    }
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to download signed XPI (${response.status} ${response.statusText}): ${body}`);
  }

  mkdirSync(path.dirname(destPath), { recursive: true });
  writeFileSync(destPath, Buffer.from(await response.arrayBuffer()));
}

function defaultRunWebExtSign({ sourceDir, artifactsDir, apiKey, apiSecret }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'npx',
      [
        'web-ext',
        'sign',
        '--channel=unlisted',
        '-s',
        sourceDir,
        '-a',
        artifactsDir,
        '--api-key',
        apiKey,
        '--api-secret',
        apiSecret
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32'
      }
    );

    let output = '';
    child.stdout.on('data', chunk => {
      const text = chunk.toString();
      output += text;
      process.stdout.write(text);
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString();
      output += text;
      process.stderr.write(text);
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`web-ext sign exited with code ${code}\n${output}`));
      }
    });
  });
}

/**
 * Fetch an already-approved XPI from AMO, wait cleanly if pending, or submit via web-ext sign.
 * @param {{
 *   sourceDir: string,
 *   artifactsDir: string,
 *   outFile: string,
 *   addonId: string,
 *   version: string,
 *   apiKey: string,
 *   apiSecret: string,
 *   fetchImpl?: typeof fetch,
 *   runWebExtSign?: (opts: { sourceDir: string, artifactsDir: string, apiKey: string, apiSecret: string }) => Promise<void>
 * }} options
 */
export async function signOrFetchAmo({
  sourceDir,
  artifactsDir,
  outFile,
  addonId,
  version,
  apiKey,
  apiSecret,
  fetchImpl = fetch,
  runWebExtSign = defaultRunWebExtSign
}) {
  const existing = await fetchAmoVersion({ addonId, version, apiKey, apiSecret, fetchImpl });
  const classification = classifyAmoVersion(existing);

  if (classification.state === 'approved') {
    await downloadAmoXpi({
      fileUrl: classification.fileUrl,
      destPath: outFile,
      apiKey,
      apiSecret,
      fetchImpl
    });
    return { status: 'signed', version, asset: outFile, source: 'amo-download' };
  }

  if (classification.state === 'pending') {
    return {
      status: 'pending',
      version,
      fileStatus: classification.fileStatus,
      editUrl: classification.editUrl
    };
  }

  if (classification.state === 'rejected') {
    throw new Error(
      `AMO version ${version} was rejected/disabled (${classification.editUrl ?? 'check AMO Developer Hub'}).`
    );
  }

  rmSync(artifactsDir, { recursive: true, force: true });
  mkdirSync(artifactsDir, { recursive: true });

  try {
    await runWebExtSign({ sourceDir, artifactsDir, apiKey, apiSecret });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (APPROVAL_TIMEOUT_PATTERN.test(message)) {
      return {
        status: 'pending',
        version,
        fileStatus: 'approval-timeout',
        editUrl: null
      };
    }
    throw error;
  }

  const xpis = readdirSync(artifactsDir).filter(name => name.endsWith('.xpi'));
  if (xpis.length !== 1) {
    throw new Error(`Expected exactly 1 signed .xpi in ${artifactsDir}, found ${xpis.length}.`);
  }

  mkdirSync(path.dirname(outFile), { recursive: true });
  copyFileSync(path.join(artifactsDir, xpis[0]), outFile);
  return { status: 'signed', version, asset: outFile, source: 'web-ext-sign' };
}

function writeGithubOutput(values) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${value}`);
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      'source-dir': { type: 'string', default: 'dist/firefox' },
      'artifacts-dir': { type: 'string', default: 'web-ext-artifacts' },
      'out-file': { type: 'string' }
    }
  });

  const apiKey = process.env.AMO_JWT_ISSUER;
  const apiSecret = process.env.AMO_JWT_SECRET;
  if (!apiKey || !apiSecret) {
    throw new Error('Missing AMO_JWT_ISSUER or AMO_JWT_SECRET environment variables.');
  }

  const sourceDir = path.resolve(values['source-dir']);
  const artifactsDir = path.resolve(values['artifacts-dir']);
  const manifest = JSON.parse(readFileSync(path.join(sourceDir, 'manifest.json'), 'utf8'));
  const version = manifest.version;
  const addonId = manifest.browser_specific_settings?.gecko?.id;
  if (!version || !addonId) {
    throw new Error('Built manifest.json must include version and browser_specific_settings.gecko.id.');
  }

  const outFile = values['out-file'] ? path.resolve(values['out-file']) : path.resolve(`roomy-firefox-${version}.xpi`);
  const result = await signOrFetchAmo({
    sourceDir,
    artifactsDir,
    outFile,
    addonId,
    version,
    apiKey,
    apiSecret
  });

  if (result.status === 'signed') {
    const assetName = path.basename(result.asset);
    console.log(`Signed XPI ready (${result.source}): ${assetName}`);
    writeGithubOutput({ status: 'signed', version, asset: assetName });
  } else {
    console.log(
      `AMO review pending for v${version} (state: ${result.fileStatus}${result.editUrl ? `, ${result.editUrl}` : ''}).`
    );
    writeGithubOutput({ status: 'pending', version });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
