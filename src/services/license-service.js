const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const LICENSE_HASH_PATTERN = /^[a-f0-9]{64}$/;

class LicenseService {
  constructor({ authorizeUrl, sessionTtlMs, appId, storageFile, httpClient }) {
    this.authorizeUrl = authorizeUrl;
    this.sessionTtlMs = sessionTtlMs || 60 * 60 * 1000;
    this.appId = appId;
    this.storageFile = storageFile;
    this.httpClient = httpClient;
    this.state = null;
  }

  async initialize() {
    if (this.state) return;
    try {
      const stored = JSON.parse(await fs.readFile(this.storageFile, 'utf8'));
      this.state = {
        deviceId: stored.deviceId || crypto.randomUUID(),
        licenseKeyHash: stored.licenseKeyHash || null,
        session: stored.session || null,
      };
    } catch {
      this.state = { deviceId: crypto.randomUUID(), licenseKeyHash: null, session: null };
    }
    await this.persist();
  }

  async getPublicState() {
    await this.initialize();
    if (this.state.session?.authorized && this.state.session.expiresAt > Date.now()) {
      return publicSession(this.state.session);
    }
    if (!this.state.licenseKeyHash) return { authorized: false, label: '', error: '' };

    try {
      const session = await this.verify(this.state.licenseKeyHash);
      return publicSession(session);
    } catch (error) {
      return { authorized: false, label: '', error: error.message };
    }
  }

  async activate(licenseKeyHash) {
    const normalizedKey = String(licenseKeyHash || '').trim().toLowerCase();
    if (!LICENSE_HASH_PATTERN.test(normalizedKey)) {
      throw new Error('Enter a valid 64-character hashed license key.');
    }
    const session = await this.verify(normalizedKey);
    return publicSession(session);
  }

  async requireAuthorization() {
    await this.initialize();
    if (!this.state.licenseKeyHash) throw new Error('Please activate your license first.');
    return this.verify(this.state.licenseKeyHash);
  }

  async deactivate() {
    await this.initialize();
    this.state.licenseKeyHash = null;
    this.state.session = null;
    await this.persist();
    return { authorized: false, label: '', error: '' };
  }

  async verify(licenseKeyHash) {
    await this.initialize();
    if (!this.authorizeUrl || this.authorizeUrl.includes('YOUR_PROJECT_REF')) {
      throw new Error('License verification is not configured.');
    }

    let response;
    try {
      response = await this.httpClient.post(this.authorizeUrl, {
        licenseKeyHash,
        deviceId: this.state.deviceId,
        extensionId: this.appId,
      }, {
        timeout: 20_000,
        validateStatus: () => true,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      throw new Error(error.code === 'ECONNABORTED'
        ? 'License verification timed out. Check your connection and try again.'
        : 'Could not reach the license server. Check your connection and try again.');
    }

    const payload = response.data && typeof response.data === 'object' ? response.data : {};
    if (response.status < 200 || response.status >= 300 || !payload.authorized) {
      this.state.licenseKeyHash = null;
      this.state.session = null;
      await this.persist();
      throw new Error(payload.error || 'This license key is not authorized.');
    }

    const session = {
      authorized: true,
      licenseId: payload.licenseId,
      label: payload.label || 'License active',
      expiresAt: Date.now() + this.sessionTtlMs,
      verifiedAt: Date.now(),
    };
    this.state.licenseKeyHash = licenseKeyHash;
    this.state.session = session;
    await this.persist();
    return session;
  }

  async persist() {
    await fs.mkdir(path.dirname(this.storageFile), { recursive: true });
    const temporaryFile = `${this.storageFile}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporaryFile, this.storageFile);
  }
}

function publicSession(session) {
  return {
    authorized: Boolean(session?.authorized),
    label: session?.label || '',
    expiresAt: session?.expiresAt || null,
    error: '',
  };
}

module.exports = { LICENSE_HASH_PATTERN, LicenseService };
