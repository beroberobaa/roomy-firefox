import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyAmoVersion, createAmoJwt, signOrFetchAmo } from '../scripts/sign-amo.mjs';

test('createAmoJwt creates a verifiable HS256 JWT with iss, iat, and exp', () => {
  const token = createAmoJwt('user:123:456', 'super-secret', { nowSeconds: 1700000000, expiresInSeconds: 120 });
  const parts = token.split('.');
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  const expectedSig = createHmac('sha256', 'super-secret')
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64url');

  assert.deepEqual(header, { alg: 'HS256', typ: 'JWT' });
  assert.equal(payload.iss, 'user:123:456');
  assert.equal(payload.iat, 1700000000);
  assert.equal(payload.exp, 1700000120);
  assert.ok(payload.jti);
  assert.equal(parts[2], expectedSig);
});

test('classifyAmoVersion classifies missing, approved, pending, and rejected records', () => {
  assert.deepEqual(classifyAmoVersion(null), { state: 'missing' });
  assert.deepEqual(
    classifyAmoVersion({
      edit_url: 'https://addons.mozilla.org/edit/1',
      file: { status: 'public', url: 'https://addons.mozilla.org/files/1.xpi' }
    }),
    {
      state: 'approved',
      fileUrl: 'https://addons.mozilla.org/files/1.xpi',
      editUrl: 'https://addons.mozilla.org/edit/1'
    }
  );
  assert.deepEqual(
    classifyAmoVersion({
      edit_url: 'https://addons.mozilla.org/edit/2',
      file: { status: 'unreviewed' }
    }),
    {
      state: 'pending',
      fileStatus: 'unreviewed',
      editUrl: 'https://addons.mozilla.org/edit/2'
    }
  );
  assert.deepEqual(
    classifyAmoVersion({
      edit_url: 'https://addons.mozilla.org/edit/3',
      file: { status: 'disabled' }
    }),
    {
      state: 'rejected',
      fileStatus: 'disabled',
      editUrl: 'https://addons.mozilla.org/edit/3'
    }
  );
});

function mockFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const handler = responses.shift();
    if (!handler) throw new Error(`Unexpected fetch call to ${url}`);
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

test('signOrFetchAmo downloads directly when AMO already approved the version', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'roomy-amo-test-'));
  try {
    const outFile = path.join(tempRoot, 'roomy-firefox-4.0.0.xpi');
    let webExtCalled = false;
    const fetchImpl = mockFetch([
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                version: '4.0.0',
                channel: 'unlisted',
                edit_url: 'https://addons.mozilla.org/edit',
                file: { status: 'public', url: 'https://addons.mozilla.org/download/4.0.0.xpi' }
              }
            ]
          }),
          { status: 200 }
        ),
      async () => new Response(Buffer.from('signed-xpi-bytes'), { status: 200 })
    ]);

    const result = await signOrFetchAmo({
      sourceDir: tempRoot,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      outFile,
      addonId: 'roomy-firefox@beroberobaa.github.io',
      version: '4.0.0',
      apiKey: 'issuer',
      apiSecret: 'secret',
      fetchImpl,
      runWebExtSign: async () => {
        webExtCalled = true;
      }
    });

    assert.equal(webExtCalled, false);
    assert.deepEqual(result, {
      status: 'signed',
      version: '4.0.0',
      asset: outFile,
      source: 'amo-download'
    });
    assert.equal(readFileSync(outFile, 'utf8'), 'signed-xpi-bytes');
    assert.equal(fetchImpl.calls.length, 2);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('signOrFetchAmo returns pending when AMO version is still unreviewed', async () => {
  let webExtCalled = false;
  const fetchImpl = mockFetch([
    async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              version: '4.0.0',
              channel: 'unlisted',
              edit_url: 'https://addons.mozilla.org/edit',
              file: { status: 'unreviewed' }
            }
          ]
        }),
        { status: 200 }
      )
  ]);

  const result = await signOrFetchAmo({
    sourceDir: '.',
    artifactsDir: '.',
    outFile: 'out.xpi',
    addonId: 'roomy-firefox@beroberobaa.github.io',
    version: '4.0.0',
    apiKey: 'issuer',
    apiSecret: 'secret',
    fetchImpl,
    runWebExtSign: async () => {
      webExtCalled = true;
    }
  });

  assert.equal(webExtCalled, false);
  assert.deepEqual(result, {
    status: 'pending',
    version: '4.0.0',
    fileStatus: 'unreviewed',
    editUrl: 'https://addons.mozilla.org/edit'
  });
});

test('signOrFetchAmo throws when AMO version is disabled', async () => {
  const fetchImpl = mockFetch([
    async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              version: '4.0.0',
              channel: 'unlisted',
              edit_url: 'https://addons.mozilla.org/edit/disabled',
              file: { status: 'disabled' }
            }
          ]
        }),
        { status: 200 }
      )
  ]);

  await assert.rejects(
    () =>
      signOrFetchAmo({
        sourceDir: '.',
        artifactsDir: '.',
        outFile: 'out.xpi',
        addonId: 'roomy-firefox@beroberobaa.github.io',
        version: '4.0.0',
        apiKey: 'issuer',
        apiSecret: 'secret',
        fetchImpl
      }),
    /rejected\/disabled/
  );
});

test('signOrFetchAmo submits via web-ext sign when version is missing and copies signed XPI', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'roomy-amo-sign-'));
  try {
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const outFile = path.join(tempRoot, 'roomy-firefox-4.0.1.xpi');
    const fetchImpl = mockFetch([async () => new Response(JSON.stringify({ results: [] }), { status: 200 })]);

    const result = await signOrFetchAmo({
      sourceDir: tempRoot,
      artifactsDir,
      outFile,
      addonId: 'roomy-firefox@beroberobaa.github.io',
      version: '4.0.1',
      apiKey: 'issuer',
      apiSecret: 'secret',
      fetchImpl,
      runWebExtSign: async opts => {
        writeFileSync(path.join(opts.artifactsDir, 'generated.xpi'), 'new-xpi-bytes', 'utf8');
      }
    });

    assert.deepEqual(result, {
      status: 'signed',
      version: '4.0.1',
      asset: outFile,
      source: 'web-ext-sign'
    });
    assert.equal(existsSync(outFile), true);
    assert.equal(readFileSync(outFile, 'utf8'), 'new-xpi-bytes');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('signOrFetchAmo returns pending on Approval timeout exceeded and rethrows other errors', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'roomy-amo-err-'));
  try {
    const timeoutResult = await signOrFetchAmo({
      sourceDir: tempRoot,
      artifactsDir: path.join(tempRoot, 'a1'),
      outFile: path.join(tempRoot, 'out.xpi'),
      addonId: 'roomy-firefox@beroberobaa.github.io',
      version: '4.0.0',
      apiKey: 'issuer',
      apiSecret: 'secret',
      fetchImpl: mockFetch([async () => new Response('Not Found', { status: 404 })]),
      runWebExtSign: async () => {
        throw new Error('WebExtError: Approval: timeout exceeded. When approved...');
      }
    });

    assert.deepEqual(timeoutResult, {
      status: 'pending',
      version: '4.0.0',
      fileStatus: 'approval-timeout',
      editUrl: null
    });

    await assert.rejects(
      () =>
        signOrFetchAmo({
          sourceDir: tempRoot,
          artifactsDir: path.join(tempRoot, 'a2'),
          outFile: path.join(tempRoot, 'out.xpi'),
          addonId: 'roomy-firefox@beroberobaa.github.io',
          version: '4.0.0',
          apiKey: 'issuer',
          apiSecret: 'secret',
          fetchImpl: mockFetch([async () => new Response(JSON.stringify({ results: [] }), { status: 200 })]),
          runWebExtSign: async () => {
            throw new Error('WebExtError: Upload failed: Forbidden');
          }
        }),
      /Upload failed: Forbidden/
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
