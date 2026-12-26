const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildDashboardView,
  buildMetadataUrl,
  buildWizardView,
  getPlatformDefinition,
  getPlatformDefinitions
} = require('../src/services/platform-service');

test('dashboard view exposes Microsoft, YubiKey, Keycloak, Okta, and generic federation platforms', () => {
  const subscription = { id: 'sub-1', email: 'identity@vanguardcs.ca' };
  const workspace = { id: 'org-1', subscriptionId: 'sub-1', organization: 'Vanguard Cloud Services', platforms: {} };
  const view = buildDashboardView(subscription, workspace);

  assert.deepEqual(
    view.platforms.map((platform) => platform.id),
    ['microsoft-verified-id', 'yubikey-fido2', 'keycloak', 'okta', 'generic-oidc-saml']
  );
  assert.equal(view.connectedCount, 0);
});

test('wizard view does not prefill one-time Microsoft client secret', () => {
  const subscription = { id: 'sub-1', email: 'identity@vanguardcs.ca' };
  const workspace = {
    subscriptionId: 'sub-1',
    id: 'org-1',
    organization: 'Vanguard Cloud Services',
    platforms: {
      'microsoft-verified-id': {
        status: 'configured',
        completedSteps: ['tenant', 'did-org', 'app-registration', 'claims'],
        data: {
          oneTimeClientSecret: 'should-not-render',
          testMode: 'live'
        }
      }
    }
  };
  const platform = getPlatformDefinition('microsoft-verified-id');
  const testStepIndex = platform.steps.findIndex((step) => step.testStep);
  const view = buildWizardView(subscription, workspace, 'microsoft-verified-id', testStepIndex);
  const secretField = view.currentStep.fields.find((field) => field.name === 'oneTimeClientSecret');

  assert.equal(secretField.value, '');
  assert.equal(secretField.persist, false);
});

test('Keycloak OIDC metadata URL can be derived from base URL and realm', () => {
  const url = buildMetadataUrl(
    'keycloak',
    {
      baseUrl: 'https://idp.vanguardcs.ca/',
      realm: 'vanguard'
    },
    'oidc'
  );

  assert.equal(url, 'https://idp.vanguardcs.ca/realms/vanguard/.well-known/openid-configuration');
});

test('Microsoft platform has a live test step', () => {
  const platform = getPlatformDefinition('microsoft-verified-id');
  const testStep = platform.steps.find((step) => step.testStep);

  assert.equal(testStep.id, 'test');
  assert.equal(testStep.fields.some((field) => field.name === 'oneTimeClientSecret'), true);
});

test('YubiKey platform has a readiness review step', () => {
  const platform = getPlatformDefinition('yubikey-fido2');
  const testStep = platform.steps.find((step) => step.testStep);

  assert.equal(testStep.id, 'test');
  assert.equal(platform.summary.includes('YubiKey 5C NFC'), true);
});

test('all setup wizard fields include tooltip help text', () => {
  for (const platformId of ['microsoft-verified-id', 'yubikey-fido2', 'keycloak', 'okta', 'generic-oidc-saml']) {
    const platform = getPlatformDefinition(platformId);
    for (const step of platform.steps) {
      for (const field of step.fields) {
        assert.equal(typeof field.helpText, 'string', `${platformId}.${step.id}.${field.name}`);
        assert.ok(field.helpText.length > 20, `${platformId}.${step.id}.${field.name}`);
      }
    }
  }
});

// The adapter configuration form used to offer "Allowed AAGUID values", which
// nothing read back: every Aegis registration path asks for attestationType
// 'none', so no AAGUID is returned to check a list against. An operator could
// type approved AAGUIDs, save, and reasonably conclude registration was
// restricted to approved hardware. These two cases keep the form from making
// that promise again while nothing applies it.
test('no adapter field offers an AAGUID allow-list, which nothing enforces at registration', () => {
  const fields = getPlatformDefinitions().flatMap((platform) =>
    platform.steps.flatMap((step) => step.fields.map((field) => ({ platform: platform.id, field })))
  );

  const aaguidFields = fields.filter(
    ({ field }) =>
      /aaguid/i.test(field.name) ||
      /aaguid/i.test(field.label) ||
      /aaguid/i.test(field.helpText || '') ||
      /aaguid/i.test(field.defaultValue || '')
  );

  assert.deepEqual(
    aaguidFields.map(({ platform, field }) => `${platform}.${field.name}`),
    [],
    'An AAGUID field is a registration restriction. Add it back only with the enforcement that applies it.'
  );
});

test('the YubiKey attestation step still records inventory and recovery policy', () => {
  const platform = getPlatformDefinition('yubikey-fido2');
  const step = platform.steps.find((candidate) => candidate.id === 'attestation');

  // Removing the allow-list must not take the documented policy with it: these
  // three are read back into the readiness checklist and the assurance policy.
  assert.deepEqual(
    step.fields.map((field) => field.name),
    ['attestationPolicy', 'keyInventoryOwner', 'recoveryPolicy']
  );
});
