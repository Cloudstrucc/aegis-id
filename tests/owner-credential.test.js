const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// The founding administrator's own credential.
//
// Until this existed, the person who created an organization held no credential
// in it at all: their row in People was a synthetic profile assembled from the
// subscription, so an organization whose owner had finished setup still reported
// nothing issued. Four properties carry the feature, and each of them is a
// decision that could be made the other way:
//
//   * it is issued when the owner's WALLET CONNECTS, not at registration — at
//     registration there is no wallet to bind to, and an email-bound invitation
//     with no device to accept it on is worse than none
//   * it carries HOLDER roles and never an admin role — a credential can be
//     revoked and `syncAdminMembership` withdraws the administration a role
//     conferred, so an auto-issued admin credential would make "revoke" a way to
//     demote the owner of their own organization
//   * it is subject to the PLAN LIMIT like any other credential, and a limit is
//     reported rather than thrown at a wallet that has already connected
//   * the owner stays ONE PERSON in People — the profile row carries the
//     credential rather than a second row appearing under the same address

const MODULES = [
  '../src/config',
  '../src/services/platform-service',
  '../src/services/org-admin-service',
  '../src/services/issuer-organization-service',
  '../src/services/subscription-service',
  '../src/services/subscription-usage-service',
  '../src/services/plan-service',
  '../src/services/root-wallet-service',
  '../src/services/wallet-registry-service',
  '../src/services/audit-service'
];

function resetModules() {
  for (const modulePath of MODULES) {
    delete require.cache[require.resolve(modulePath)];
  }
}

async function withEnv(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-owner-credential-'));
  const previous = { ...process.env };
  process.env.SUBSCRIPTION_STORE_PATH = path.join(dir, 'subs.json');
  process.env.SUBSCRIBER_WORKSPACE_STORE_PATH = path.join(dir, 'ws.json');
  process.env.ORG_ADMIN_STORE_PATH = path.join(dir, 'oa.json');
  process.env.ORG_ADMIN_EVENT_STORE_PATH = path.join(dir, 'oae.json');
  process.env.ISSUER_ORG_STORE_PATH = path.join(dir, 'issuer-orgs.json');
  process.env.ROOT_WALLET_STORE_PATH = path.join(dir, 'root-wallets.json');
  process.env.WALLET_STORE_PATH = path.join(dir, 'wallets.json');
  process.env.AUDIT_STORE_PATH = path.join(dir, 'audit.json');
  process.env.PUBLIC_BASE_URL = 'https://aegis.test';
  // The default, and the one the product ships: enforcement off, so these tests
  // are about the credential rather than about the root-wallet gate.
  process.env.ROOT_WALLET_POLICY_ENFORCED = 'false';
  delete process.env.ARIES_ORG_INVITATION_MODE; // product path
  resetModules();
  try {
    await run({
      platform: require('../src/services/platform-service'),
      orgAdmin: require('../src/services/org-admin-service'),
      issuers: require('../src/services/issuer-organization-service'),
      subscriptions: require('../src/services/subscription-service'),
      usage: require('../src/services/subscription-usage-service'),
      registry: require('../src/services/wallet-registry-service'),
      audit: require('../src/services/audit-service')
    });
  } finally {
    process.env = previous;
    resetModules();
  }
}

const OWNER_EMAIL = 'dana.owner@example.com';

/**
 * A real Wallet ID, minted by the registry.
 *
 * Not a hand-written one: the last character is a mod-37 check symbol, so an
 * invented identifier is rejected by `parseWalletId` and the test would be
 * exercising the typo path rather than the feature. Registering also gives the
 * root-wallet adoption on the same code path something real to adopt.
 */
async function seedWallet(registry, email) {
  const record = await registry.registerWallet({
    email,
    phone: '',
    devicePublicKey: `device-${email}`
  });
  return record.walletId;
}

/**
 * A subscription that is actually in the store, because the wallet-connect path
 * resolves one by id — an in-memory object would make this test pass against a
 * code path that never ran.
 */
async function seedSubscription(subscriptions, { plan = 'trial', email = OWNER_EMAIL } = {}) {
  return subscriptions.createSubscription({
    email,
    plan,
    organization: 'Cloudstrucc',
    role: 'Director',
    consent: 'yes'
  });
}

/** Register the organization, the owner's wallet, and the invitation to scan. */
async function seedOrganization({ platform, issuers, subscriptions, registry }, options = {}) {
  const subscription = await seedSubscription(subscriptions, options);
  const workspace = await platform.registerWorkspaceForSubscription(subscription, {
    organization: 'Cloudstrucc',
    role: 'administrator'
  });
  const invitation = await issuers.createIssuerOrganizationInvitation(subscription, workspace);
  const walletId = await seedWallet(registry, OWNER_EMAIL);
  return { subscription, workspace, invitation, walletId };
}

async function credentialsFor(orgAdmin, workspace) {
  const view = await orgAdmin.getOrgAdminView(workspace, { email: OWNER_EMAIL }, {});
  return view.credentials;
}

test('registering an organization issues the owner nothing on its own', async () => {
  await withEnv(async (ctx) => {
    const { workspace } = await seedOrganization(ctx);

    // The point of the whole change. There is no wallet at this moment, so
    // anything issued here could only be email-bound, and the owner would be
    // holding an invitation with no device to accept it on.
    assert.deepEqual(await credentialsFor(ctx.orgAdmin, workspace), []);
  });
});

test('connecting the owner wallet issues their own credential, bound to that wallet', async () => {
  await withEnv(async (ctx) => {
    const { workspace, invitation, walletId } = await seedOrganization(ctx);

    const accepted = await ctx.issuers.acceptOrganizationInvitation(invitation.id, {
      walletId: walletId
    });

    assert.equal(accepted.ownerCredential.outcome, 'issued');
    assert.ok(accepted.ownerCredential.credentialId);

    const credentials = await credentialsFor(ctx.orgAdmin, workspace);
    assert.equal(credentials.length, 1);
    const [credential] = credentials;
    assert.equal(credential.id, accepted.ownerCredential.credentialId);
    assert.equal(credential.holderEmail, OWNER_EMAIL);
    assert.equal(credential.walletId, walletId);
    // Mode 1 of the three binding modes: the strongest, and the only one
    // available at all before a wallet exists.
    assert.equal(credential.bindingMode, 'wallet-id');
  });
});

test('the owner credential carries holder roles and never an admin role', async () => {
  await withEnv(async (ctx) => {
    const { workspace, invitation, walletId } = await seedOrganization(ctx);
    await ctx.issuers.acceptOrganizationInvitation(invitation.id, { walletId: walletId });

    const view = await ctx.orgAdmin.getOrgAdminView(workspace, { email: OWNER_EMAIL }, {});
    const [credential] = view.credentials;

    assert.ok(credential.roleIds.length > 0, 'it carries at least one role');

    // The property, not the current role list: whatever an operator has renamed
    // or added, nothing carrying adminRole may reach this credential. Revoking
    // it must never be a way to demote the owner of the organization.
    for (const roleId of credential.roleIds) {
      const role = view.roles.find((candidate) => candidate.id === roleId);
      assert.ok(role, `role ${roleId} exists`);
      assert.equal(role.adminRole, false, `role ${role.name} is not an admin role`);
    }

    // And the role name itself: "Co-admin nominee" contains "admin" and the
    // previous implementation matched names against /admin/i, so it assigned
    // both that and "Organization admin".
    const names = credential.roleIds.map(
      (roleId) => view.roles.find((candidate) => candidate.id === roleId)?.name
    );
    assert.deepEqual(names, ['Employee']);
  });
});

test('the owner credential counts against the plan, and a full plan is reported not thrown', async () => {
  await withEnv(async (ctx) => {
    const { subscription, workspace, invitation, walletId } = await seedOrganization(ctx);

    // Trial includes five credentials per organization. Fill it.
    for (let index = 0; index < 5; index += 1) {
      await ctx.orgAdmin.issueCredential(workspace, subscription, {
        holderEmail: `holder${index}@example.com`
      });
    }

    const summary = await ctx.usage.summarizeUsage(subscription);
    assert.equal(summary.workspaces[0].credentialsUsed, 5);
    assert.equal(summary.workspaces[0].atCapacity, true);

    // The wallet has already connected and been written by the time the
    // credential is attempted, so a limit must not surface as a failed
    // connection — it is the customer's own billing state, reported.
    const accepted = await ctx.issuers.acceptOrganizationInvitation(invitation.id, {
      walletId: walletId
    });

    assert.equal(accepted.status, 'connected');
    assert.equal(accepted.walletId, walletId);
    assert.equal(accepted.ownerCredential.outcome, 'limit');
    assert.equal(accepted.ownerCredential.credentialId, null);
    assert.match(accepted.ownerCredential.reason, /credential limit/i);

    // Nothing was minted past the ceiling.
    assert.equal((await credentialsFor(ctx.orgAdmin, workspace)).length, 5);
  });
});

test('a second wallet on the same organization does not issue a second owner credential', async () => {
  await withEnv(async (ctx) => {
    const { subscription, workspace, invitation, walletId } = await seedOrganization(ctx);
    await ctx.issuers.acceptOrganizationInvitation(invitation.id, { walletId: walletId });

    const second = await ctx.issuers.createIssuerOrganizationInvitation(subscription, workspace);
    const secondWalletId = await seedWallet(ctx.registry, 'second.device@example.com');
    const accepted = await ctx.issuers.acceptOrganizationInvitation(second.id, {
      walletId: secondWalletId
    });

    assert.equal(accepted.ownerCredential.outcome, 'existing');
    assert.equal((await credentialsFor(ctx.orgAdmin, workspace)).length, 1);
  });
});

test('rescanning the same invitation is idempotent', async () => {
  await withEnv(async (ctx) => {
    const { workspace, invitation, walletId } = await seedOrganization(ctx);

    const first = await ctx.issuers.acceptOrganizationInvitation(invitation.id, { walletId: walletId });
    const second = await ctx.issuers.acceptOrganizationInvitation(invitation.id, { walletId: walletId });

    assert.equal(first.ownerCredential.outcome, 'issued');
    assert.equal(second.ownerCredential.outcome, 'existing');
    assert.equal((await credentialsFor(ctx.orgAdmin, workspace)).length, 1);
  });
});

test('a wallet connecting to an organization this subscription does not own issues nothing', async () => {
  await withEnv(async (ctx) => {
    const { invitation, walletId } = await seedOrganization(ctx);

    // Point the invitation at somebody else's organization id. `getWorkspace`
    // matches on the subscription as well as the workspace, so this must
    // resolve to nothing rather than to the other organization's owner.
    const store = path.join(path.dirname(process.env.ISSUER_ORG_STORE_PATH), 'issuer-orgs.json');
    const records = JSON.parse(await fs.readFile(store, 'utf8'));
    records[0].organizationId = 'ws-belonging-to-nobody';
    await fs.writeFile(store, JSON.stringify(records, null, 2));

    const accepted = await ctx.issuers.acceptOrganizationInvitation(invitation.id, { walletId: walletId });
    assert.equal(accepted.ownerCredential, undefined);
  });
});

test('the owner is one person in People, with the credential on their own row', async () => {
  await withEnv(async (ctx) => {
    const { subscription, workspace, invitation, walletId } = await seedOrganization(ctx);
    await ctx.issuers.acceptOrganizationInvitation(invitation.id, { walletId: walletId });

    const view = await ctx.orgAdmin.getOrgAdminView(workspace, subscription, {});
    const ownerRows = view.peopleTable.rows.filter(
      (row) => String(row.holderEmail || '').toLowerCase() === OWNER_EMAIL
    );

    // Two rows under one address read as two accounts. People lists people; the
    // credential is a thing one of them holds.
    assert.equal(ownerRows.length, 1);
    assert.equal(ownerRows[0].isAdminProfile, true);
    assert.equal(ownerRows[0].hasOwnCredential, true);
    assert.equal(ownerRows[0].ownCredential.walletId, walletId);
    assert.equal(view.peopleTable.totalCount, 1);
  });
});

test('before any wallet connects, People says the owner holds nothing yet', async () => {
  await withEnv(async (ctx) => {
    const { subscription, workspace } = await seedOrganization(ctx);

    const view = await ctx.orgAdmin.getOrgAdminView(workspace, subscription, {});
    assert.equal(view.adminProfile.hasOwnCredential, false);
    assert.equal(view.adminProfile.ownCredential, null);
    assert.equal(view.adminProfile.ownCredentialLabel, null);
  });
});

test('issuing the owner credential is on the audit trail with its outcome', async () => {
  await withEnv(async (ctx) => {
    const { invitation, walletId } = await seedOrganization(ctx);
    await ctx.issuers.acceptOrganizationInvitation(invitation.id, { walletId: walletId });

    const events = await ctx.audit.listAuditEvents();
    const issued = events.find((event) => event.type === 'organization.ownerCredential.issued');

    assert.ok(issued, 'the issue is recorded');
    assert.equal(issued.data.walletId, walletId);
    assert.ok(issued.data.credentialId);
  });
});

test('the registration route no longer issues the owner a credential', async () => {
  // A guard on the decision rather than on the behaviour: the move is the whole
  // point of this change, and nothing else in the suite would notice it being
  // quietly put back.
  const source = await fs.readFile(path.join(__dirname, '..', 'src', 'routes', 'organizations.js'), 'utf8');
  // A call, not a mention: the route carries a comment saying where issuance
  // moved to, and that comment is the thing a reader needs most.
  assert.doesNotMatch(source, /(ensureOwnerCredential|ensureAdminCredential)\s*\(/);

  const service = await fs.readFile(
    path.join(__dirname, '..', 'src', 'services', 'issuer-organization-service.js'),
    'utf8'
  );
  assert.match(service, /ensureOwnerCredential\s*\(/);
});
