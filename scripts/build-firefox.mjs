import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const REQUIRED_FILES = [
  'manifest.json',
  'LICENSE',
  'background.js',
  'content/gemini.js',
  'content/gemini.css',
  'popup/popup.html',
  'popup/popup.js',
  'options/options.html',
  'options/options.js',
  '_locales/en/messages.json',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png'
];

const BG_ON_PERMISSIONS_PATTERN = /\bfunction\s+onPermissionsChanged\s*\(/;
const BG_ON_PERMISSIONS_TARGET = 'await Promise.all([reconcileAll(optional()), refreshIntro()]);';
const BG_ON_PERMISSIONS_REPLACEMENT = 'await Promise.all([reconcileAll(SITES), refreshIntro()]);';
const BG_ON_PERMISSIONS_NATIVE_PATTERN = /reconcileAll\(\[\.\.\.restored,\s*\.\.\.optional\(\)\]\)|reconcileAll\(SITES\)/;
const BG_ASK_FOR_ACCESS_SIGNATURE = 'async function askForAccess(tabId)';
const POPUP_GET_CONTEXTS_TARGET =
  'chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] }).catch(() => [])';
const POPUP_GET_CONTEXTS_REPLACEMENT =
  '(typeof chrome.runtime.getContexts === "function" ? chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] }) : chrome.tabs.query({ url: `${page}*` }).then((tabs) => tabs.map((tab) => ({ documentUrl: tab.url, tabId: tab.id ?? -1, windowId: tab.windowId })))).catch(() => [])';

/**
 * Transform an upstream Chrome MV3 manifest into a Firefox MV3 manifest.
 * @param {Record<string, any>} manifest
 * @param {{ gecko: { id: string, strict_min_version: string, update_url?: string, data_collection_permissions?: Record<string, any> } }} config
 * @returns {Record<string, any>}
 */
export function transformManifest(manifest, config) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('Manifest must be a JSON object.');
  }
  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}.`);
  }
  if (manifest.background?.service_worker !== 'background.js') {
    throw new Error(
      `Expected background.service_worker to be "background.js", got ${JSON.stringify(manifest.background)}.`
    );
  }
  if (!config?.gecko?.id || !config?.gecko?.strict_min_version) {
    throw new Error('Firefox config must include gecko.id and gecko.strict_min_version.');
  }

  const next = structuredClone(manifest);
  delete next.version_name;
  delete next.minimum_chrome_version;
  next.background = {
    scripts: ['background.js']
  };

  const gecko = {
    id: config.gecko.id,
    strict_min_version: config.gecko.strict_min_version,
    ...(config.gecko.data_collection_permissions
      ? { data_collection_permissions: structuredClone(config.gecko.data_collection_permissions) }
      : {}),
    ...(config.gecko.update_url ? { update_url: config.gecko.update_url } : {})
  };

  next.browser_specific_settings = {
    ...(next.browser_specific_settings || {}),
    gecko
  };

  return next;
}

function replaceFunctionBlock(source, signature, replacement) {
  const start = source.indexOf(signature);
  if (start === -1) {
    throw new Error(`Expected "${signature}" in background.js.`);
  }
  const openBrace = source.indexOf('{', start + signature.length);
  if (openBrace === -1) {
    throw new Error(`Expected opening brace for "${signature}" in background.js.`);
  }

  let depth = 0;
  let end = -1;
  for (let i = openBrace; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) {
    throw new Error(`Could not find closing brace for "${signature}" in background.js.`);
  }

  return source.slice(0, start) + replacement + source.slice(end);
}

/**
 * Adapt bundled upstream background.js for Firefox MV3 runtime permissions and linting.
 * @param {string} source
 * @returns {string}
 */
export function transformBackgroundJs(source) {
  if (typeof source !== 'string') {
    throw new Error('background.js must be a string.');
  }

  let transformed = source;
  if (BG_ON_PERMISSIONS_PATTERN.test(transformed)) {
    if (transformed.includes(BG_ON_PERMISSIONS_TARGET)) {
      transformed = transformed.replace(BG_ON_PERMISSIONS_TARGET, BG_ON_PERMISSIONS_REPLACEMENT);
    } else if (!BG_ON_PERMISSIONS_NATIVE_PATTERN.test(transformed)) {
      throw new Error('Expected reconcileAll(optional()) call in onPermissionsChanged() in background.js.');
    }
  }

  if (transformed.includes('chrome.permissions.addHostAccessRequest')) {
    transformed = replaceFunctionBlock(transformed, BG_ASK_FOR_ACCESS_SIGNATURE, 'async function askForAccess() {}');
    if (transformed.includes('chrome.permissions.addHostAccessRequest')) {
      throw new Error('Unexpected chrome.permissions.addHostAccessRequest reference remaining in background.js.');
    }
  }

  return transformed;
}

/**
 * Add Firefox fallback for chrome.runtime.getContexts in bundled popup/popup.js.
 * @param {string} source
 * @returns {string}
 */
export function transformPopupJs(source) {
  if (typeof source !== 'string' || !source.includes(POPUP_GET_CONTEXTS_TARGET)) {
    throw new Error('Expected chrome.runtime.getContexts call in popup/popup.js.');
  }

  return source.replace(POPUP_GET_CONTEXTS_TARGET, POPUP_GET_CONTEXTS_REPLACEMENT);
}

function resolveBuiltUpstreamDir(upstreamDir) {
  const resolved = path.resolve(upstreamDir);
  if (existsSync(path.join(resolved, 'background.js')) && statSync(path.join(resolved, 'background.js')).isFile()) {
    return resolved;
  }
  const distCandidate = path.join(resolved, 'dist');
  if (
    existsSync(path.join(distCandidate, 'background.js')) &&
    statSync(path.join(distCandidate, 'background.js')).isFile()
  ) {
    return distCandidate;
  }
  throw new Error(
    `Built upstream files not found in ${resolved}. Run "npm ci && npm run build" in the upstream repository or pass its dist/ directory.`
  );
}

function collectFilesRecursive(dir, baseDir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, fullPath).replaceAll('\\', '/'));
    }
  }
  return results;
}

function collectBuiltFiles(builtDir) {
  const files = collectFilesRecursive(builtDir, builtDir).sort();
  const fileSet = new Set(files);
  for (const required of REQUIRED_FILES) {
    if (!fileSet.has(required)) {
      throw new Error(`Missing required package file in built upstream directory: ${required}`);
    }
  }
  return files;
}

/**
 * Build the Firefox extension directory from a built upstream Roomy directory (dist/ or extracted release ZIP).
 * @param {{ upstreamDir: string, outDir: string, config: Record<string, any> }} options
 * @returns {{ version: string, outDir: string, fileCount: number }}
 */
export function buildFirefox({ upstreamDir, outDir, config }) {
  const builtDir = resolveBuiltUpstreamDir(upstreamDir);
  const resolvedOut = path.resolve(outDir);
  const files = collectBuiltFiles(builtDir);

  const rawManifest = JSON.parse(readFileSync(path.join(builtDir, 'manifest.json'), 'utf8'));
  const nextManifest = transformManifest(rawManifest, config);

  const rawBackground = readFileSync(path.join(builtDir, 'background.js'), 'utf8');
  const nextBackground = transformBackgroundJs(rawBackground);

  const rawPopup = readFileSync(path.join(builtDir, 'popup/popup.js'), 'utf8');
  const nextPopup = transformPopupJs(rawPopup);

  rmSync(resolvedOut, { recursive: true, force: true });
  mkdirSync(resolvedOut, { recursive: true });

  for (const rel of files) {
    const dest = path.join(resolvedOut, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    if (rel === 'manifest.json') {
      writeFileSync(dest, `${JSON.stringify(nextManifest, null, 4)}\n`, 'utf8');
    } else if (rel === 'background.js') {
      writeFileSync(dest, nextBackground, 'utf8');
    } else if (rel === 'popup/popup.js') {
      writeFileSync(dest, nextPopup, 'utf8');
    } else {
      copyFileSync(path.join(builtDir, rel), dest);
    }
  }

  return {
    version: nextManifest.version,
    outDir: resolvedOut,
    fileCount: files.length
  };
}

async function downloadUpstreamSource(repo, ref) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'roomy-upstream-'));
  const archivePath = path.join(tempRoot, 'upstream.tar.gz');
  const extractDir = path.join(tempRoot, 'extracted');
  mkdirSync(extractDir, { recursive: true });

  const url = `https://codeload.github.com/${repo}/tar.gz/${encodeURIComponent(ref)}`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'roomy-firefox-build' }
  });
  if (!response.ok) {
    rmSync(tempRoot, { recursive: true, force: true });
    throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  writeFileSync(archivePath, buffer);
  execFileSync('tar', ['-xzf', archivePath, '-C', extractDir], { stdio: 'inherit' });

  const entries = readdirSync(extractDir, { withFileTypes: true }).filter(e => e.isDirectory());
  if (entries.length !== 1) {
    rmSync(tempRoot, { recursive: true, force: true });
    throw new Error(`Expected 1 top-level directory in upstream archive, found ${entries.length}.`);
  }

  const sourceDir = path.join(extractDir, entries[0].name);
  const npmOpts = { cwd: sourceDir, stdio: 'inherit', shell: process.platform === 'win32' };
  execFileSync('npm', ['ci'], npmOpts);
  execFileSync('npm', ['run', 'build'], npmOpts);

  return {
    tempRoot,
    upstreamDir: path.join(sourceDir, 'dist')
  };
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      'upstream-dir': { type: 'string' },
      ref: { type: 'string' },
      'out-dir': { type: 'string', default: 'dist/firefox' },
      'no-update-url': { type: 'boolean', default: false }
    }
  });

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const config = JSON.parse(readFileSync(path.join(repoRoot, 'firefox.config.json'), 'utf8'));
  if (values['no-update-url'] && config.gecko) {
    delete config.gecko.update_url;
  }

  const outDir = path.resolve(repoRoot, values['out-dir']);
  let tempRoot = null;
  let upstreamDir = values['upstream-dir'];

  try {
    if (!upstreamDir) {
      const ref = values.ref || config.upstreamRef || 'main';
      const downloaded = await downloadUpstreamSource(config.upstreamRepo, ref);
      tempRoot = downloaded.tempRoot;
      upstreamDir = downloaded.upstreamDir;
    }

    const result = buildFirefox({ upstreamDir, outDir, config });
    console.log(`Built Firefox MV3 extension v${result.version} (${result.fileCount} files) at ${result.outDir}`);
  } finally {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
