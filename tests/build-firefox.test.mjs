import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFirefox,
  transformBackgroundJs,
  transformGeminiContentJs,
  transformManifest,
  transformPopupJs,
  transformPopupStateJs,
  transformSharedGlobalExport
} from '../scripts/build-firefox.mjs';
import { upsertUpdateEntry } from '../scripts/update-manifest.mjs';

const TEST_CONFIG = {
  gecko: {
    id: 'roomy-firefox@beroberobaa.github.io',
    strict_min_version: '142.0',
    update_url: 'https://raw.githubusercontent.com/beroberobaa/roomy-firefox/main/updates.json',
    data_collection_permissions: {
      required: ['none']
    }
  }
};

test('transformManifest converts service_worker to scripts, adds gecko settings, and strips version_name', () => {
  const upstreamManifest = {
    manifest_version: 3,
    name: '__MSG_appName__',
    version: '3.3.1',
    version_name: '3.3.1-rc.1',
    background: {
      service_worker: 'src/background.js'
    }
  };

  const result = transformManifest(upstreamManifest, TEST_CONFIG);

  assert.equal(result.version_name, undefined);
  assert.deepEqual(result.background, {
    scripts: ['src/shared/sites.js', 'src/background.js']
  });
  assert.deepEqual(result.browser_specific_settings, {
    gecko: {
      id: 'roomy-firefox@beroberobaa.github.io',
      strict_min_version: '142.0',
      update_url: 'https://raw.githubusercontent.com/beroberobaa/roomy-firefox/main/updates.json',
      data_collection_permissions: {
        required: ['none']
      }
    }
  });
  assert.equal(upstreamManifest.version_name, '3.3.1-rc.1');
});

test('transformManifest throws when background.service_worker diverges from expected path', () => {
  assert.throws(
    () => transformManifest({ manifest_version: 3, background: { service_worker: 'other.js' } }, TEST_CONFIG),
    /Expected background\.service_worker/
  );
});

test('transformBackgroundJs guards importScripts and injects open tabs on permission change', () => {
  const input = [
    "importScripts('shared/sites.js');",
    '',
    'async function onPermissionsChanged() {',
    '    await Promise.all([updateOptionalPermissions(), refreshIntro()]);',
    '}'
  ].join('\n');
  const output = transformBackgroundJs(input);

  assert.match(output, /^if \(typeof importScripts === 'function'\) importScripts\('shared\/sites\.js'\);/m);
  assert.match(output, /await Promise\.all\(\[injectIntoOpenTabs\(contentScripts\), updateOptionalPermissions\(\), refreshIntro\(\)\]\);/);
});

test('transformBackgroundJs throws if importScripts or onPermissionsChanged body is unexpected', () => {
  assert.throws(
    () => transformBackgroundJs('console.log("no import");'),
    /Expected importScripts/
  );
  assert.throws(
    () => transformBackgroundJs("importScripts('shared/sites.js');\nimportScripts('extra.js');"),
    /Unexpected unguarded importScripts/
  );
  assert.throws(
    () => transformBackgroundJs("importScripts('shared/sites.js');\nasync function onPermissionsChanged() { return; }"),
    /Expected updateOptionalPermissions/
  );
});

test('transformPopupJs checks all sites instead of only optional sites', () => {
  const input = [
    'const [result] = await Promise.all([',
    '    Promise.all(siteRegistry.optional().map(async site => {',
    '        granted[site.id] = await chrome.permissions.contains({ origins: site.matches });',
    '    }))',
    ']);'
  ].join('\n');

  const output = transformPopupJs(input);
  assert.match(output, /Promise\.all\(siteRegistry\.sites\.map\(async site =>/);
  assert.doesNotMatch(output, /siteRegistry\.optional\(\)/);
  assert.throws(() => transformPopupJs('console.log("other");'), /Expected siteRegistry\.optional\(\)/);
});

test('transformPopupStateJs enables runtime permission checks and requests for all sites', () => {
  const input = [
    'function isGranted(id) {',
    '    const site = siteRegistry.get(id);',
    "    return Boolean(site) && (site.access === 'required' || granted[id] === true);",
    '}',
    'function siteTabs(site) {',
    "    const permitted = record.access === 'required'",
    '        ? Promise.resolve(true)',
    '        : chrome.permissions.contains({ origins: record.matches });',
    '    return permitted;',
    '}',
    'async function refreshPermissions() {',
    '    await Promise.all(siteRegistry.optional().map(async site => {',
    '        granted[site.id] = await chrome.permissions.contains({ origins: site.matches });',
    '    }));',
    '}',
    'function requestSiteAccess(site, button) {',
    "    if (!record || record.access !== 'optional') return;",
    '}'
  ].join('\n');

  const output = transformPopupStateJs(input);
  assert.match(output, /return Boolean\(site\) && granted\[id\] === true;/);
  assert.match(output, /const permitted = chrome\.permissions\.contains\(\{ origins: record\.matches \}\);/);
  assert.match(output, /await Promise\.all\(siteRegistry\.sites\.map\(async site =>/);
  assert.match(output, /if \(!record\) return;/);

  assert.throws(() => transformPopupStateJs('function isGranted() {}'), /Expected isGranted\(\) permission pattern/);
});

test('transformSharedGlobalExport mirrors globalThis export onto window and validates marker', () => {
  const input = '(function (global) { global.widerRoomySites = {}; })(globalThis);\n';
  const output = transformSharedGlobalExport(input, 'widerRoomySites');

  assert.match(output, /window !== globalThis && globalThis\.widerRoomySites/);
  assert.match(output, /window\.widerRoomySites = globalThis\.widerRoomySites;/);

  assert.throws(
    () => transformSharedGlobalExport('(function () {})();', 'widerRoomySites'),
    /Expected "global\.widerRoomySites ="/
  );
});

test('transformGeminiContentJs injects capabilities when missing and is a no-op when present', () => {
  const missingCaps = [
    '    function getLayoutStatus() {',
    "        const status = 'active';",
    '        return {',
    "            site: 'gemini', protocolVersion: 2,",
    '            width: { active: widthActive }, reading: { active: siteActive }',
    '        };',
    '    }'
  ].join('\n');

  const patched = transformGeminiContentJs(missingCaps);
  assert.match(patched, /capabilities: \{ width: status, reading: siteActive \? 'active' : 'idle' \}/);

  const alreadyHasCaps = [
    '    function getLayoutStatus() {',
    '        return {',
    "            site: 'gemini', protocolVersion: 2,",
    '            width: { active: widthActive }, reading: { active: siteActive },',
    "            capabilities: { width: 'active' }",
    '        };',
    '    }'
  ].join('\n');

  assert.equal(transformGeminiContentJs(alreadyHasCaps), alreadyHasCaps);
});

test('buildFirefox copies allowlisted files and writes transformed manifest and background script', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'roomy-ff-test-'));
  const upstreamDir = path.join(tempRoot, 'upstream');
  const outDir = path.join(tempRoot, 'out');

  try {
    for (const rel of [
      'src/shared/sites.js',
      'src/shared/settings-utils.js',
      'src/content/gemini-content.js',
      'src/popup/popup.html',
      'src/popup/popup.js',
      'src/popup/state.js',
      'src/help/help.html',
      'src/help/help.html',
      '_locales/en/messages.json',
      'icons/icon16.png',
      'icons/icon48.png',
      'icons/icon128.png',
      'LICENSE',
      'tests/ignored.test.js',
      'README.md'
    ]) {
      const target = path.join(upstreamDir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      const content =
        rel === '_locales/en/messages.json'
          ? '{}'
          : rel === 'src/shared/sites.js'
            ? '(function (global) { global.widerRoomySites = {}; })(globalThis);\n'
            : rel === 'src/shared/settings-utils.js'
              ? '(function (global) { global.widerGeminiSettings = {}; })(globalThis);\n'
              : rel === 'src/content/gemini-content.js'
                ? 'function getLayoutStatus() {\n    return {\n        width: { active: widthActive }, reading: { active: siteActive }\n    };\n}\n'
                : rel === 'src/popup/popup.js'
                  ? 'Promise.all(siteRegistry.optional().map(async site => {\n    granted[site.id] = await chrome.permissions.contains({ origins: site.matches });\n}));\n'
                  : rel === 'src/popup/state.js'
                    ? [
                        "return Boolean(site) && (site.access === 'required' || granted[id] === true);",
                        "const permitted = record.access === 'required' ? Promise.resolve(true) : chrome.permissions.contains({ origins: record.matches });",
                        'await Promise.all(siteRegistry.optional().map(async site => {',
                        '    granted[site.id] = await chrome.permissions.contains({ origins: site.matches });',
                        '}));',
                        "if (!record || record.access !== 'optional') return;"
                      ].join('\n')
                    : `// ${rel}\n`;
      writeFileSync(target, content, 'utf8');
    }

    writeFileSync(
      path.join(upstreamDir, 'src/background.js'),
      "importScripts('shared/sites.js');\nasync function onPermissionsChanged() {\n    await Promise.all([updateOptionalPermissions(), refreshIntro()]);\n}\n",
      'utf8'
    );
    writeFileSync(
      path.join(upstreamDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Roomy',
        version: '3.3.1',
        background: { service_worker: 'src/background.js' }
      }),
      'utf8'
    );

    const summary = buildFirefox({ upstreamDir, outDir, config: TEST_CONFIG });

    assert.equal(summary.version, '3.3.1');
    assert.equal(existsSync(path.join(outDir, 'manifest.json')), true);
    assert.equal(existsSync(path.join(outDir, 'src/background.js')), true);
    assert.equal(existsSync(path.join(outDir, 'tests/ignored.test.js')), false);
    assert.equal(existsSync(path.join(outDir, 'README.md')), false);

    const builtManifest = JSON.parse(readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(builtManifest.background.scripts, ['src/shared/sites.js', 'src/background.js']);
    assert.equal(builtManifest.browser_specific_settings.gecko.id, TEST_CONFIG.gecko.id);
    assert.match(readFileSync(path.join(outDir, 'src/shared/sites.js'), 'utf8'), /window\.widerRoomySites = globalThis\.widerRoomySites;/);
    assert.match(readFileSync(path.join(outDir, 'src/shared/settings-utils.js'), 'utf8'), /window\.widerGeminiSettings = globalThis\.widerGeminiSettings;/);
    assert.match(readFileSync(path.join(outDir, 'src/content/gemini-content.js'), 'utf8'), /capabilities: \{ width: status, reading: siteActive \? 'active' : 'idle' \}/);
    assert.match(readFileSync(path.join(outDir, 'src/background.js'), 'utf8'), /injectIntoOpenTabs\(contentScripts\)/);
    assert.match(readFileSync(path.join(outDir, 'src/popup/popup.js'), 'utf8'), /siteRegistry\.sites\.map/);
    assert.match(readFileSync(path.join(outDir, 'src/popup/state.js'), 'utf8'), /if \(!record\) return;/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('upsertUpdateEntry appends new versions and updates existing versions idempotently', () => {
  const initial = {
    addons: {
      'roomy-firefox@beroberobaa.github.io': { updates: [] }
    }
  };

  const added = upsertUpdateEntry(initial, {
    id: 'roomy-firefox@beroberobaa.github.io',
    version: '3.3.1',
    updateLink: 'https://example.com/v3.3.1.xpi',
    strictMinVersion: '142.0'
  });

  assert.equal(added.addons['roomy-firefox@beroberobaa.github.io'].updates.length, 1);

  const updated = upsertUpdateEntry(added, {
    id: 'roomy-firefox@beroberobaa.github.io',
    version: '3.3.1',
    updateLink: 'https://example.com/v3.3.1-fixed.xpi',
    strictMinVersion: '142.0'
  });

  const updates = updated.addons['roomy-firefox@beroberobaa.github.io'].updates;
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update_link, 'https://example.com/v3.3.1-fixed.xpi');
});
