const crypto = require('node:crypto');
const QRCode = require('qrcode');

const config = require('../config');
const { baseUrlForWorkspace } = require('./site-context-service');
const FileJsonStore = require('./file-json-store');
const { createIosWalletDeepLink, createOutOfBandInvitation } = require('../adapters/aries/aries-lab-adapter');

const { writeAuditEvent } = require('./audit-service');

const store = new FileJsonStore(config.paths.issuerOrganizations, []);

// Product path (default): a self-contained `aegisid://org-invite` deep link that
// needs no ACA-Py. The lab path (DIDComm out-of-band) is opt-in and only used for
// Aries interoperability testing, because ACA-Py is not deployed outside the lab.
async function createIssuerOrganizationInvitation(subscription, workspace, options = {}) {
  if (!useAriesLabInvitations(options)) {
    return createProductOrganizationInvitation(subscription, workspace);
  }

  return createLabOrganizationInvitation(subscription, workspace);
}

function useAriesLabInvitations(options = {}) {
  if (typeof options.useAriesLab === 'boolean') {
    return options.useAriesLab;
  }
  return config.aries.orgInvitationMode === 'aries-lab';
}

async function createProductOrganizationInvitation(subscription, workspace) {
  const organizationId = workspace.id;
  const organizationName = workspace.organization || subscription.organization || 'Vanguard subscriber';
  const publicBaseUrl = await baseUrlForWorkspace(organizationId);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const params = new URLSearchParams({
    invitation_id: id,
    organization_id: organizationId,
    organization_name: organizationName,
    subscription_id: subscription.id,
    vanguard_web_app_url: publicBaseUrl
  });
  // This environment's scheme, not the bare `aegisid`: a dev build registers
  // `aegisid-dev`, and on iOS a scheme is claimed exclusively, so a bare link
  // opened the production build or nothing.
  const inviteUrl = `${config.app.walletUrlScheme}://org-invite?${params.toString()}`;
  const webInviteUrl = `${publicBaseUrl}/wallet/organization-invitations/${encodeURIComponent(id)}`;
  const record = {
    id,
    subscriptionId: subscription.id,
    organizationId,
    organizationName,
    label: `${organizationName} Issuer`,
    mode: 'product',
    invitationId: id,
    invitationUrl: inviteUrl,
    requestUrl: inviteUrl,
    webInviteUrl,
    iosDeepLinkUrl: inviteUrl,
    qrCodeDataUrl: await QRCode.toDataURL(inviteUrl, { margin: 1, width: 420 }),
    iosQrCodeDataUrl: await QRCode.toDataURL(inviteUrl, { margin: 1, width: 420 }),
    walletId: null,
    issuerConnectionId: null,
    holderConnectionId: null,
    status: 'invitation-created',
    createdAt: now,
    updatedAt: now
  };

  const records = await store.read();
  records.unshift(record);
  await store.write(records);
  return record;
}

async function createLabOrganizationInvitation(subscription, workspace) {
  const organizationId = workspace.id;
  const organizationName = workspace.organization || subscription.organization || 'Vanguard subscriber';
  const label = `${organizationName} Issuer`;
  const invitation = await createOutOfBandInvitation('issuer', {
    label,
    metadata: {
      vanguard: {
        type: 'issuer-organization',
        subscriptionId: subscription.id,
        organizationId,
        organizationName
      }
    }
  });
  const invitationId = invitation.payload?.invitation?.['@id'] || invitation.payload?.['@id'] || null;
  const decoratedInvitationUrl = decorateInvitationUrl(invitation.invitationUrl, {
    vanguard_org_id: organizationId,
    vanguard_subscription_id: subscription.id,
    vanguard_org_name: organizationName,
    vanguard_web_app_url: await baseUrlForWorkspace(organizationId)
  });
  const iosDeepLinkUrl = createIosWalletDeepLink(decoratedInvitationUrl);
  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    subscriptionId: subscription.id,
    organizationId,
    organizationName,
    label,
    mode: 'aries-lab',
    invitationId,
    invitationUrl: decoratedInvitationUrl,
    requestUrl: decoratedInvitationUrl,
    iosDeepLinkUrl,
    qrCodeDataUrl: await QRCode.toDataURL(decoratedInvitationUrl, { margin: 1, width: 420 }),
    iosQrCodeDataUrl: iosDeepLinkUrl ? await QRCode.toDataURL(iosDeepLinkUrl, { margin: 1, width: 420 }) : null,
    issuerConnectionId: null,
    holderConnectionId: null,
    status: 'invitation-created',
    createdAt: now,
    updatedAt: now
  };

  const records = await store.read();
  records.unshift(record);
  await store.write(records);
  return record;
}

async function registerIssuerOrganizationConnection(organizationId, input = {}) {
  const records = await store.read();
  const index = findRegistrationIndex(records, organizationId, input);

  if (index === -1) {
    const error = new Error('Issuer organization invitation was not found.');
    error.status = 404;
    throw error;
  }

  records[index] = {
    ...records[index],
    issuerConnectionId: input.issuerConnectionId || records[index].issuerConnectionId,
    holderConnectionId: input.holderConnectionId || records[index].holderConnectionId,
    invitationId: input.invitationId || records[index].invitationId,
    status: 'connected',
    updatedAt: new Date().toISOString()
  };
  await store.write(records);
  return records[index];
}

// Product-path accept: binds a wallet to an organization invitation directly,
// with no DIDComm/ACA-Py round-trip. Idempotent so a rescan cannot duplicate.
async function acceptOrganizationInvitation(invitationId, input = {}) {
  const records = await store.read();
  const index = records.findIndex(
    (record) => record.id === invitationId || record.invitationId === invitationId
  );

  if (index === -1) {
    const error = new Error('Organization invitation was not found.');
    error.status = 404;
    throw error;
  }

  const record = records[index];
  const walletId = normalizeWalletId(input.walletId);
  if (record.walletId && walletId && record.walletId !== walletId) {
    const error = new Error('This invitation is bound to a different wallet.');
    error.status = 409;
    throw error;
  }

  const now = new Date().toISOString();
  records[index] = {
    ...record,
    walletId: walletId || record.walletId || null,
    status: 'connected',
    acceptedAt: record.acceptedAt || now,
    updatedAt: now
  };
  await store.write(records);

  // The wallet that accepted this invitation becomes the organization's first
  // root wallet, if it has none yet.
  //
  // This *is* a confirmation in the sense root-wallet-service means: the wallet
  // scanned the QR and accepted on the device, which is the possession proof
  // the nominate/confirm dance exists to obtain. Doing it here closes a gap
  // that would otherwise be invisible — an administrator finishing onboarding
  // would reasonably believe the wallet they just connected was the root of the
  // organization, and until now it was not.
  //
  // Never fatal: a failure must not undo an accepted invitation, and the
  // administrator can always nominate manually.
  if (records[index].walletId && records[index].organizationId) {
    try {
      await adoptFirstRootWallet(records[index].organizationId, records[index].walletId);
    } catch (error) {
      // The invitation is already accepted and written at this point, so
      // nothing here may surface as a failure to the wallet — it would report
      // an error for something that actually succeeded. Even the audit write is
      // guarded, because it can throw too.
      try {
        await writeAuditEvent('organization.rootWallet.adoptFailed', {
          workspaceId: records[index].organizationId,
          walletId: records[index].walletId,
          reason: error.message
        });
      } catch (auditError) {
        console.error('Root wallet adoption audit failed:', auditError.message);
      }
    }
  }

  // And the owner gets their own credential, bound to the wallet that just
  // connected — the first moment a wallet binding is possible at all. Recorded
  // on the invitation rather than in a new store, so there is no new
  // *_STORE_PATH to forward and nothing for a deployment to wipe.
  const ownerCredential = await issueOwnerCredentialForInvitation(records[index]);
  if (ownerCredential) {
    const current = await store.read();
    const position = current.findIndex((record) => record.id === records[index].id);
    if (position !== -1) {
      current[position] = { ...current[position], ownerCredential };
      await store.write(current);
      return current[position];
    }
  }

  return records[index];
}

/**
 * Issue the founding administrator their own credential on wallet connect.
 *
 * Returns a small record of what happened, for the invitation to carry, so the
 * onboarding and dashboard pages can state the outcome. A plan limit is a
 * legitimate answer and is reported as one; nothing here is ever fatal, because
 * the wallet has already connected and written by the time this runs — failing
 * the request would report an error for something that succeeded.
 *
 * Required lazily: org-admin-service reaches back into this module's
 * neighbours, and the top-level require would close the cycle.
 */
async function issueOwnerCredentialForInvitation(record) {
  if (!record?.walletId || !record.organizationId || !record.subscriptionId) {
    return null;
  }

  try {
    const { getWorkspaceForSubscription } = require('./platform-service');
    const { getSubscription } = require('./subscription-service');
    const { ensureOwnerCredential } = require('./org-admin-service');

    const subscription = await getSubscription(record.subscriptionId);
    if (!subscription) {
      return null;
    }
    // Resolved through the subscription, so an invitation naming a workspace
    // that is not this subscription's gets nothing rather than somebody else's
    // organization. This is also the only call that returns `role` — it is
    // derived from the membership at read time, not stored, so the raw record
    // has no role to check.
    const workspace = await getWorkspaceForSubscription(subscription, record.organizationId);
    if (!workspace) {
      return null;
    }
    // Only an organization this subscriber administers. A wallet connecting to
    // one they merely hold a credential in must not mint anything.
    if ((workspace.role || '') !== 'administrator') {
      return null;
    }

    const result = await ensureOwnerCredential(workspace, subscription, {
      walletId: record.walletId
    });

    await writeAuditEvent('organization.ownerCredential.' + result.outcome, {
      workspaceId: record.organizationId,
      subscriptionId: record.subscriptionId,
      walletId: record.walletId,
      credentialId: result.credential?.id || null,
      reason: result.reason || null
    });

    return {
      outcome: result.outcome,
      credentialId: result.credential?.id || null,
      reason: result.reason || null,
      at: new Date().toISOString()
    };
  } catch (error) {
    try {
      await writeAuditEvent('organization.ownerCredential.error', {
        workspaceId: record.organizationId,
        walletId: record.walletId,
        reason: error.message
      });
    } catch (auditError) {
      console.error('Owner credential audit failed:', auditError.message);
    }
    return { outcome: 'error', credentialId: null, reason: error.message, at: new Date().toISOString() };
  }
}

/**
 * Make the onboarding wallet the organization's first root wallet.
 *
 * Only the first: once an organization has root wallets, adding more is a
 * deliberate act by an administrator, not a side effect of somebody connecting
 * a wallet.
 */
async function adoptFirstRootWallet(workspaceId, walletId) {
  const roots = require('./root-wallet-service');
  const summary = await roots.summarizeRootWallets(workspaceId);
  if (summary.wallets.length > 0) {
    return null;
  }

  const { confirmationToken } = await roots.nominateRootWallet(workspaceId, walletId, {
    actorEmail: null,
    label: 'Connected during organization setup'
  });
  return roots.confirmRootWallet(walletId, confirmationToken);
}

function normalizeWalletId(value) {
  const normalized = String(value || '').trim().toUpperCase();
  return normalized || null;
}

async function listIssuerOrganizations(subscriptionId, organizationId) {
  const records = await store.read();
  return records.filter(
    (record) =>
      (!subscriptionId || record.subscriptionId === subscriptionId) &&
      (!organizationId || record.organizationId === organizationId)
  );
}

// Connected organizations, whichever path connected them. Product-path
// connections have no issuerConnectionId because there is no DIDComm channel —
// requiring one here hid them from every wallet-challenge surface.
async function listConnectedIssuerOrganizations() {
  const records = await store.read();
  return records.filter((record) => record.status === 'connected');
}

async function getIssuerOrganization(organizationId) {
  const records = await store.read();
  return records.find((record) => record.organizationId === organizationId && record.status === 'connected') || null;
}

function findRegistrationIndex(records, organizationId, input) {
  const invitationId = input.invitationId || null;
  if (invitationId) {
    const exact = records.findIndex(
      (record) => record.organizationId === organizationId && record.invitationId === invitationId
    );
    if (exact !== -1) {
      return exact;
    }
  }

  return records.findIndex((record) => record.organizationId === organizationId);
}

function decorateInvitationUrl(invitationUrl, params) {
  const url = new URL(invitationUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

module.exports = {
  acceptOrganizationInvitation,
  createIssuerOrganizationInvitation,
  getIssuerOrganization,
  listConnectedIssuerOrganizations,
  listIssuerOrganizations,
  registerIssuerOrganizationConnection
};
