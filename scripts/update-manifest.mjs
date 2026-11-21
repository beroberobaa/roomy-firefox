import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/**
 * Idempotently insert or update a version entry in a Mozilla updates.json document.
 * @param {Record<string, any>} updatesDoc
 * @param {{ id: string, version: string, updateLink: string, strictMinVersion: string }} entry
 * @returns {Record<string, any>}
 */
export function upsertUpdateEntry(updatesDoc, { id, version, updateLink, strictMinVersion }) {
  if (!id || !version || !updateLink || !strictMinVersion) {
    throw new Error('id, version, updateLink, and strictMinVersion are required.');
  }

  const next = updatesDoc && typeof updatesDoc === 'object' ? structuredClone(updatesDoc) : {};
  if (!next.addons || typeof next.addons !== 'object') {
    next.addons = {};
  }
  if (!next.addons[id] || typeof next.addons[id] !== 'object') {
    next.addons[id] = { updates: [] };
  }
  if (!Array.isArray(next.addons[id].updates)) {
    next.addons[id].updates = [];
  }

  const record = {
    version,
    update_link: updateLink,
    applications: {
      gecko: {
        strict_min_version: strictMinVersion
      }
    }
  };

  const updates = next.addons[id].updates;
  const existingIndex = updates.findIndex(item => item && item.version === version);
  if (existingIndex >= 0) {
    updates[existingIndex] = record;
  } else {
    updates.push(record);
  }

  return next;
}

function runCli() {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      url: { type: 'string' },
      file: { type: 'string', default: 'updates.json' },
      config: { type: 'string', default: 'firefox.config.json' }
    }
  });

  if (!values.version || !values.url) {
    throw new Error('Usage: node scripts/update-manifest.mjs --version <ver> --url <xpi-url> [--file updates.json]');
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const configPath = path.resolve(repoRoot, values.config);
  const updatesPath = path.resolve(repoRoot, values.file);

  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const current = existsSync(updatesPath)
    ? JSON.parse(readFileSync(updatesPath, 'utf8'))
    : { addons: {} };

  const updated = upsertUpdateEntry(current, {
    id: config.gecko.id,
    version: values.version,
    updateLink: values.url,
    strictMinVersion: config.gecko.strict_min_version
  });

  writeFileSync(updatesPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  console.log(`Updated ${updatesPath} for ${config.gecko.id} v${values.version}`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
