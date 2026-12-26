const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// recordAuthenticatorBound was written for the onboarding ledger and then went
// uncalled, so nothing recorded which credential had been bound to whom. These
// cover the three paths that bind one — the account second factor, passwordless
// enrolment, and the wallet's own passkey — and the properties that make the
// entry evidence rather than decoration: it names the credential, it carries
// the AAGUID as reported rather than as checked, it names the authority for the
// ceremony, and it is written only after the credential is actually stored.
//
// The WebAuthn ceremony needs a real authenticator, so verifyRegistrationResponse
// stands in for one. Everything on our side of it is the real code path.

const WEBAUTHN = '@simplewebauthn/server';

const MODULES = [
  '../src/config',
  '../src/services/audit-service',
  '../src/services/identity-evidence',
  '../src/services/auth-service',
  '../src/services/wallet-passkey-service'
];

function resetModules() {
  for (const modulePath of MODULES) {
    delete require.cache[require.resolve(modulePath)];
  }
  delete require.cache[require.resolve(WEBAUTHN)];
}

/**
 * A verified ceremony, with the AAGUID the authenticator claims. Sixteen zero
 * bytes is the honest default: registration asks for attestationType 'none',
 * and both Aegis wallets report exactly that as FIDO2 credential providers.
 */
function stubVerification({ credentialId, aaguid = '00000000-0000-0000-0000-000000000000' }) {
  const real = require(WEBAUTHN);
  require.cache[require.resolve(WEBAUTHN)].exports = {
    ...real,
    verifyRegistrationResponse: async () => ({
      verified: true,
      registrationInfo: {
        aaguid,
        credential: {
          id: credentialId,
          publicKey: new Uint8Array([1, 2, 3, 4]),
          counter: 0,
          transports: ['internal']
        },
        credentialType: 'public-key',
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
        userVerified: true
      }
    })
  };
}

async function withEnv(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-authn-bound-'));
  const previous = { ...process.env };
  process.env.NODE_ENV = 'development';
  process.env.USER_STORE_PATH = path.join(dir, 'users.json');
  process.env.WALLET_PASSKEY_STORE_PATH = path.join(dir, 'wallet-passkeys.json');
  process.env.AUDIT_STORE_PATH = path.join(dir, 'audit.json');
  process.env.AUDIT_SIGNING_ENABLED = 'false';
  process.env.AUDIT_ANCHOR_MODE = 'none';
  process.env.AUDIT_CHAIN_ENABLED = 'true';
  process.env.PASSKEY_RP_ID = 'localhost';
  process.env.PASSKEY_ORIGIN = 'http://localhost:3000';
  resetModules();
  try {
    await run({ dir });
  } finally {
    process.env = previous;
    resetModules();
  }
}

const requestInfo = { rpId: 'localhost', origin: 'http://localhost:3000' };

function boundEvents(events) {
  return events.filter((event) => event.type === 'authenticator.bound');
}

test('passwordless enrolment records the credential it bound', async () => {
  await withEnv(async () => {
    stubVerification({ credentialId: 'enrolment-credential' });
    const auth = require('../src/services/auth-service');
    const { listAuditEvents, verifyAuditChain } = require('../src/services/audit-service');

    const { pending } = await auth.startPasswordlessRegistration(
      { displayName: 'Keyed Tester', email: 'enrol@example.com' },
      requestInfo
    );
    await auth.finishPasswordlessRegistration(
      { authenticatorAttachment: 'cross-platform' },
      requestInfo,
      pending
    );

    const [event] = boundEvents(await listAuditEvents());
    assert.equal(event.data.subject, 'enrol@example.com');
    assert.equal(event.data.credentialId, 'enrolment-credential');
    assert.equal(event.data.aaguid, '00000000-0000-0000-0000-000000000000');
    assert.equal(event.data.type, 'cross-platform');
    // Enrolment mints the account, so no one else can have authorised it.
    assert.equal(event.data.boundBy, 'self-service-enrolment');

    const chain = await verifyAuditChain();
    assert.equal(chain.ok, true);
  });
});

test('adding a second-factor passkey records the binding as self-service', async () => {
  await withEnv(async () => {
    stubVerification({ credentialId: 'second-factor-credential' });
    const auth = require('../src/services/auth-service');
    const { listAuditEvents } = require('../src/services/audit-service');

    const user = await auth.registerUser({
      displayName: 'Keyed Tester',
      email: 'second@example.com',
      password: 'Sufficiently-long-passphrase-1',
      confirmPassword: 'Sufficiently-long-passphrase-1',
      // Explicit, so the case does not depend on the deployment's default
      // second factor — 'sms' would make the form demand a phone number.
      preferredMfa: 'email'
    });
    await auth.startPasskeyRegistration(user.id, requestInfo);
    await auth.finishPasskeyRegistration(
      user.id,
      { authenticatorAttachment: 'platform' },
      requestInfo
    );

    const [event] = boundEvents(await listAuditEvents());
    assert.equal(event.data.subject, 'second@example.com');
    assert.equal(event.data.credentialId, 'second-factor-credential');
    assert.equal(event.data.type, 'platform');
    assert.equal(event.data.boundBy, 'self-service');
  });
});

test('an administrator-authorised re-enrolment is not recorded as self-service', async () => {
  await withEnv(async () => {
    stubVerification({ credentialId: 'reenrolled-credential' });
    const auth = require('../src/services/auth-service');
    const { listAuditEvents } = require('../src/services/audit-service');

    const user = await auth.registerUser({
      displayName: 'Keyed Tester',
      email: 'locked@example.com',
      password: 'Sufficiently-long-passphrase-1',
      confirmPassword: 'Sufficiently-long-passphrase-1',
      // Explicit, so the case does not depend on the deployment's default
      // second factor — 'sms' would make the form demand a phone number.
      preferredMfa: 'email'
    });
    await auth.startPasskeyRegistration(user.id, requestInfo);

    // What /auth/reenrol/verify passes once a grant has been resolved. Who
    // authorised the grant is the whole point of the entry: a binding an admin
    // enabled must not read like one the holder did unaided.
    await auth.finishPasskeyRegistration(
      user.id,
      { authenticatorAttachment: 'cross-platform' },
      requestInfo,
      { boundBy: 'reenrolment-grant:admin@vanguardcs.ca' }
    );

    const [event] = boundEvents(await listAuditEvents());
    assert.equal(event.data.boundBy, 'reenrolment-grant:admin@vanguardcs.ca');
  });
});

test('a wallet passkey records its own binding against the wallet subject', async () => {
  await withEnv(async () => {
    stubVerification({ credentialId: 'wallet-credential' });
    const wallet = require('../src/services/wallet-passkey-service');
    const { listAuditEvents } = require('../src/services/audit-service');

    await wallet.startWalletPasskeyRegistration(
      { subject: 'holder@example.com', displayName: 'Keyed Tester' },
      requestInfo
    );
    await wallet.finishWalletPasskeyRegistration(
      { subject: 'holder@example.com', response: { authenticatorAttachment: 'platform' } },
      requestInfo
    );

    const [event] = boundEvents(await listAuditEvents());
    assert.equal(event.data.subject, 'holder@example.com');
    assert.equal(event.data.credentialId, 'wallet-credential');
    assert.equal(event.data.boundBy, 'wallet-self-service');
  });
});

test('a ceremony that does not verify binds nothing and records nothing', async () => {
  await withEnv(async () => {
    const real = require(WEBAUTHN);
    require.cache[require.resolve(WEBAUTHN)].exports = {
      ...real,
      verifyRegistrationResponse: async () => ({ verified: false })
    };
    const wallet = require('../src/services/wallet-passkey-service');
    const { listAuditEvents } = require('../src/services/audit-service');

    await wallet.startWalletPasskeyRegistration({ subject: 'holder@example.com' }, requestInfo);
    await assert.rejects(
      wallet.finishWalletPasskeyRegistration(
        { subject: 'holder@example.com', response: {} },
        requestInfo
      )
    );

    // The ledger must not claim a binding the store does not hold.
    assert.deepEqual(boundEvents(await listAuditEvents()), []);
    const status = await wallet.getWalletPasskeyStatus('holder@example.com');
    assert.equal(status.passkeys?.length || 0, 0);
  });
});
