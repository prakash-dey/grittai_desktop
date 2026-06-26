const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { LicenseService } = require('../src/services/license-service');

async function withService(httpClient, callback) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clinic-license-'));
  const service = new LicenseService({
    authorizeUrl: 'https://licenses.example.test/verify',
    sessionTtlMs: 60_000,
    appId: 'desktop-test',
    storageFile: path.join(directory, 'license-state.json'),
    httpClient,
  });
  try {
    await callback(service, directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('license activation verifies and persists a device-bound hashed key', async () => {
  const key = 'a'.repeat(64);
  let requestBody;
  await withService({
    post: async (_url, body) => {
      requestBody = body;
      return { status: 200, data: { authorized: true, licenseId: 'license-1', label: 'Clinic License' } };
    },
  }, async (service, directory) => {
    const state = await service.activate(key);
    assert.equal(state.authorized, true);
    assert.equal(state.label, 'Clinic License');
    assert.equal(requestBody.licenseKeyHash, key);
    assert.equal(requestBody.extensionId, 'desktop-test');
    assert.ok(requestBody.deviceId);
    const stored = JSON.parse(await fs.readFile(path.join(directory, 'license-state.json'), 'utf8'));
    assert.equal(stored.licenseKeyHash, key);
    assert.equal(stored.deviceId, requestBody.deviceId);
  });
});

test('license activation rejects malformed keys without contacting the server', async () => {
  let calls = 0;
  await withService({ post: async () => { calls += 1; } }, async (service) => {
    await assert.rejects(() => service.activate('not-a-hash'), /64-character hashed license key/);
    assert.equal(calls, 0);
  });
});

test('rejected licenses are cleared from local storage', async () => {
  const key = 'b'.repeat(64);
  await withService({
    post: async () => ({ status: 403, data: { authorized: false, error: 'This license key has already been used.' } }),
  }, async (service, directory) => {
    await assert.rejects(() => service.activate(key), /already been used/);
    const stored = JSON.parse(await fs.readFile(path.join(directory, 'license-state.json'), 'utf8'));
    assert.equal(stored.licenseKeyHash, null);
    assert.equal(stored.session, null);
  });
});

test('protected actions require an activated license', async () => {
  await withService({ post: async () => ({ status: 500, data: {} }) }, async (service) => {
    await assert.rejects(() => service.requireAuthorization(), /activate your license/);
  });
});
