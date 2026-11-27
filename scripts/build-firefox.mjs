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
  'src/background.js',
  'src/shared/sites.js',
  'src/shared/settings-utils.js',
  'src/popup/popup.html',
  'src/help/help.html',
  '_locales/en/messages.json',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png'
];

const SRC_EXTENSIONS = new Set(['.js', '.css', '.html']);
const ICON_FILES = ['icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png'];
const IMPORT_SCRIPTS_PATTERN = /^importScripts\((['"])shared\/sites\.js\1\);/m;
const GUARDED_IMPORT_LINE = "if (typeof importScripts === 'function') importScripts('shared/sites.js');";
const SHARED_GLOBAL_EXPORTS = {
  'src/shared/sites.js': 'widerRoomySites',
  'src/shared/settings-utils.js': 'widerGeminiSettings'
};
const GEMINI_STATUS_PATTERN = /function getLayoutStatus\(\)\s*\{[\s\S]*?\n\s*\}/;
const GEMINI_STATUS_TARGET = 'width: { active: widthActive }, reading: { active: siteActive }';
const GEMINI_STATUS_REPLACEMENT =
  "width: { active: widthActive }, reading: { active: siteActive }, capabilities: { width: status, reading: siteActive ? 'active' : 'idle' }";
const BG_ON_PERMISSIONS_PATTERN = /\bfunction\s+onPermissionsChanged\s*\(/;
const BG_ON_PERMISSIONS_TARGET = 'await Promise.all([updateOptionalPermissions(), refreshIntro()]);';
const BG_ON_PERMISSIONS_REPLACEMENT =
  'await Promise.all([injectIntoOpenTabs(contentScripts), updateOptionalPermissions(), refreshIntro()]);';
const POPUP_PERMISSIONS_INIT_PATTERN =
  /Promise\.all\(siteRegistry\.optional\(\)\.map\(async site => \{\s*granted\[site\.id\] = await chrome\.permissions\.contains\(\{ origins: site\.matches \}\);/;
const STATE_PERMISSIONS_REFRESH_PATTERN =
  /await Promise\.all\(siteRegistry\.optional\(\)\.map\(async site => \{\s*granted\[site\.id\] = await chrome\.permissions\.contains\(\{ origins: site\.matches \}\);/;
const POPUP_STATE_TRANSFORMS = [
  [
    /return Boolean\(site\) && \(site\.access === 'required' \|\| granted\[id\] === true\);/,
    'return Boolean(site) && granted[id] === true;',
    'isGranted()'
  ],
  [
    /const permitted = record\.access === 'required'\s*\?\s*Promise\.resolve\(true\)\s*:\s*chrome\.permissions\.contains\(\{ origins: record\.matches \}\);/,
    'const permitted = chrome.permissions.contains({ origins: record.matches });',
    'siteTabs()'
  ],
  [
    STATE_PERMISSIONS_REFRESH_PATTERN,
    match => match.replace('siteRegistry.optional()', 'siteRegistry.sites'),
    'refreshPermissions()'
  ],
  [
    /if \(!record \|\| record\.access !== 'optional'\) return;/,
    'if (!record) return;',
    'requestSiteAccess()'
  ]
];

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
  if (manifest.background?.service_worker !== 'src/background.js') {
    throw new Error(
      `Expected background.service_worker to be "src/background.js", got ${JSON.stringify(manifest.background)}.`
    );
  }
  if (!config?.gecko?.id || !config?.gecko?.strict_min_version) {
    throw new Error('Firefox config must include gecko.id and gecko.strict_min_version.');
  }

  const next = structuredClone(manifest);
  delete next.version_name;
  next.background = {
    scripts: ['src/shared/sites.js', 'src/background.js']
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

/**
 * Guard importScripts('shared/sites.js') so src/background.js runs safely in Firefox event pages.
 * @param {string} source
 * @returns {string}
 */
export function transformBackgroundJs(source) {
  if (typeof source !== 'string' || !IMPORT_SCRIPTS_PATTERN.test(source)) {
    throw new Error("Expected importScripts('shared/sites.js'); in src/background.js.");
  }

  let transformed = source.replace(IMPORT_SCRIPTS_PATTERN, GUARDED_IMPORT_LINE);
  const withoutGuarded = transformed.replaceAll(GUARDED_IMPORT_LINE, '');
  if (/\bimportScripts\s*\(/.test(withoutGuarded)) {
    throw new Error('Unexpected unguarded importScripts() call found in src/background.js.');
  }

  if (BG_ON_PERMISSIONS_PATTERN.test(transformed)) {
    if (!transformed.includes(BG_ON_PERMISSIONS_TARGET)) {
      throw new Error('Expected updateOptionalPermissions() call in onPermissionsChanged() in src/background.js.');
    }
    transformed = transformed.replace(BG_ON_PERMISSIONS_TARGET, BG_ON_PERMISSIONS_REPLACEMENT);
  }

  return transformed;
}

/**
 * Check actual host permissions for all sites (including required sites) in src/popup/popup.js.
 * @param {string} source
 * @returns {string}
 */
export function transformPopupJs(source) {
  if (typeof source !== 'string' || !POPUP_PERMISSIONS_INIT_PATTERN.test(source)) {
    throw new Error('Expected siteRegistry.optional() permission initialization in src/popup/popup.js.');
  }

  return source.replace(POPUP_PERMISSIONS_INIT_PATTERN, match =>
    match.replace('siteRegistry.optional()', 'siteRegistry.sites')
  );
}

/**
 * Treat Firefox MV3 required host permissions as revocable/grantable at runtime in src/popup/state.js.
 * @param {string} source
 * @returns {string}
 */
export function transformPopupStateJs(source) {
  if (typeof source !== 'string') {
    throw new Error('src/popup/state.js must be a string.');
  }

  let transformed = source;
  for (const [pattern, replacement, label] of POPUP_STATE_TRANSFORMS) {
    if (!pattern.test(transformed)) {
      throw new Error(`Expected ${label} permission pattern in src/popup/state.js.`);
    }
    transformed = transformed.replace(pattern, replacement);
  }

  return transformed;
}

/**
 * Mirror a shared globalThis export onto window when globalThis !== window (Firefox content script sandboxes).
 * @param {string} source
 * @param {string} exportName
 * @returns {string}
 */
export function transformSharedGlobalExport(source, exportName) {
  const marker = `global.${exportName} =`;
  if (typeof source !== 'string' || !source.includes(marker)) {
    throw new Error(`Expected "${marker}" in shared script.`);
  }

  const suffix =
    `\nif (typeof window !== 'undefined' && typeof globalThis !== 'undefined' && window !== globalThis && globalThis.${exportName}) {\n` +
    `    window.${exportName} = globalThis.${exportName};\n` +
    `}\n`;
  return `${source.trimEnd()}\n${suffix}`;
}

/**
 * Self-healing patch for upstream gemini-content.js omitting capabilities in getLayoutStatus().
 * Becomes a no-op if upstream already reports capabilities.
 * @param {string} source
 * @returns {string}
 */
export function transformGeminiContentJs(source) {
  if (typeof source !== 'string') {
    throw new Error('src/content/gemini-content.js must be a string.');
  }

  const statusBlock = source.match(GEMINI_STATUS_PATTERN);
  if (statusBlock && /\bcapabilities\s*:/.test(statusBlock[0])) {
    return source;
  }
  if (!source.includes(GEMINI_STATUS_TARGET)) {
    return source;
  }

  return source.replace(GEMINI_STATUS_TARGET, GEMINI_STATUS_REPLACEMENT);
}

function collectFilesRecursive(dir, baseDir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath, baseDir));
    } else if (entry.isFile() && SRC_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(path.relative(baseDir, fullPath).replaceAll('\\', '/'));
    }
  }
  return results;
}

function collectAllowlistedFiles(upstreamDir) {
  const files = new Set(['manifest.json', 'LICENSE', ...ICON_FILES]);

  const srcDir = path.join(upstreamDir, 'src');
  if (existsSync(srcDir) && statSync(srcDir).isDirectory()) {
    for (const rel of collectFilesRecursive(srcDir, upstreamDir)) {
      files.add(rel);
    }
  }

  const localesDir = path.join(upstreamDir, '_locales');
  if (existsSync(localesDir) && statSync(localesDir).isDirectory()) {
    for (const entry of readdirSync(localesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        files.add(`_locales/${entry.name}/messages.json`);
      }
    }
  }

  const sorted = [...files].sort();
  for (const required of REQUIRED_FILES) {
    if (!files.has(required)) {
      throw new Error(`Missing required package file in allowlist: ${required}`);
    }
  }
  for (const rel of sorted) {
    const abs = path.join(upstreamDir, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`Missing package file: ${rel}`);
    }
  }

  return sorted;
}

/**
 * Build the Firefox extension directory from an upstream Roomy source directory.
 * @param {{ upstreamDir: string, outDir: string, config: Record<string, any> }} options
 * @returns {{ version: string, outDir: string, fileCount: number }}
 */
export function buildFirefox({ upstreamDir, outDir, config }) {
  const resolvedUpstream = path.resolve(upstreamDir);
  const resolvedOut = path.resolve(outDir);
  const files = collectAllowlistedFiles(resolvedUpstream);

  const rawManifest = JSON.parse(readFileSync(path.join(resolvedUpstream, 'manifest.json'), 'utf8'));
  const nextManifest = transformManifest(rawManifest, config);

  const rawBackground = readFileSync(path.join(resolvedUpstream, 'src/background.js'), 'utf8');
  const nextBackground = transformBackgroundJs(rawBackground);

  const transformedShared = Object.fromEntries(
    Object.entries(SHARED_GLOBAL_EXPORTS).map(([rel, exportName]) => [
      rel,
      transformSharedGlobalExport(readFileSync(path.join(resolvedUpstream, rel), 'utf8'), exportName)
    ])
  );

  rmSync(resolvedOut, { recursive: true, force: true });
  mkdirSync(resolvedOut, { recursive: true });

  for (const rel of files) {
    const dest = path.join(resolvedOut, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    if (rel === 'manifest.json') {
      writeFileSync(dest, `${JSON.stringify(nextManifest, null, 4)}\n`, 'utf8');
    } else if (rel === 'src/background.js') {
      writeFileSync(dest, nextBackground, 'utf8');
    } else if (rel === 'src/content/gemini-content.js') {
      const rawGemini = readFileSync(path.join(resolvedUpstream, rel), 'utf8');
      writeFileSync(dest, transformGeminiContentJs(rawGemini), 'utf8');
    } else if (rel === 'src/popup/popup.js') {
      const rawPopup = readFileSync(path.join(resolvedUpstream, rel), 'utf8');
      writeFileSync(dest, transformPopupJs(rawPopup), 'utf8');
    } else if (rel === 'src/popup/state.js') {
      const rawState = readFileSync(path.join(resolvedUpstream, rel), 'utf8');
      writeFileSync(dest, transformPopupStateJs(rawState), 'utf8');
    } else if (Object.hasOwn(transformedShared, rel)) {
      writeFileSync(dest, transformedShared[rel], 'utf8');
    } else {
      copyFileSync(path.join(resolvedUpstream, rel), dest);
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

  return {
    tempRoot,
    upstreamDir: path.join(extractDir, entries[0].name)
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
