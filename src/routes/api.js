const crypto = require('node:crypto');
const express = require('express');

const config = require('../config');
const { createMicrosoftVerifiedIdAdapter } = require('../adapters/microsoft/verified-id-adapter');
const {
  acceptInvitationWithHolder,
  createOutOfBandInvitation,
  describeInvitationError,
  getAriesStatus,
  issueMockCredential,
  sendHolderMessage,
  sendIssuerWalletChallenge
} = require('../adapters/aries/aries-lab-adapter');
const {
  buildDemoEmployeeClaims,
  evaluatePresentation,
  getPresentationPolicy
} = require('../services/credential-policy-service');
const {
  acceptCredentialInvitation,
  getCredentialInvitationStatus,
  getOrganizationProfile
} = require('../services/org-admin-service');
const {
  acceptOrganizationInvitation,
  listIssuerOrganizations
} = require('../services/issuer-organization-service');
const { resolveContactChange, startContactChange } = require('../services/wallet-contact-service');
const {
  cancelRecovery,
  completeRecovery,
  generateRecoveryCodes,
  getRecoveryOptions,
  getRecoveryRequest,
  redeemCodeForRequest,
  requestOrgAttestation,
  startRecovery,
  verifyOtp
} = require('../services/wallet-recovery-service');
const { getWalletByWalletId, registerWallet } = require('../services/wallet-registry-service');
const {
  getTransaction,
  saveTransaction,
  listTransactions,
  updateTransactionByState
} = require('../services/transaction-store');
const { writeAuditEvent, verifyAuditChain } = require('../services/audit-service');
const { getActiveProfile, isWriteReady } = require('../adapters/ledger/ledger-profiles');
const {
  acceptExternalWalletChallenge,
  createExternalWalletChallenge,
  declineExternalWalletChallenge,
  getWalletChallenge,
  listWalletChallengeLedger
} = require('../services/wallet-challenge-service');
const {
  finishWalletPasskeyAuthentication,
  finishWalletPasskeyRegistration,
  getWalletPasskeyStatus,
  startWalletPasskeyAuthentication,
  startWalletPasskeyRegistration
} = require('../services/wallet-passkey-service');
const { authorize } = require('../middleware/authorization');

const router = express.Router();
const verifiedId = createMicrosoftVerifiedIdAdapter();

router.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: config.app.name,
    verifiedIdMode: config.verifiedId.mode,
    timestamp: new Date().toISOString()
  });
});

router.post('/issuer/create-offer', authorize('api.verifiedId.issue'), async (req, res, next) => {
  try {
    const claims = buildDemoEmployeeClaims(req.body);
    const result = await verifiedId.createCredentialOffer({
      credentialType: config.verifiedId.credentialType,
      claims
    });
    const iosWalletInvitation = await tryCreateIosWalletInvitation();

    await saveTransaction({
      id: result.id,
      kind: 'issuance',
      state: result.state,
      status: 'created',
      mode: result.mode,
      requestUrl: result.requestUrl,
      expiresAt: result.expiresAt
    });
    await writeAuditEvent('verified-id.issuance.created', {
      transactionId: result.id,
      state: result.state,
      credentialType: config.verifiedId.credentialType
    });

    res.status(201).json({
      ...result,
      iosWalletInvitation
    });
  } catch (error) {
    next(error);
  }
});

router.post('/issuer/callback', authorize('api.verifiedId.callback'), async (req, res, next) => {
  try {
    validateCallbackApiKey(req);
    await updateTransactionByState(req.body?.state, {
      status: req.body?.requestStatus || 'callback',
      callbackStatus: req.body?.requestStatus || null,
      callbackPayload: req.body
    });
    await writeAuditEvent('verified-id.issuance.callback', {
      state: req.body?.state,
      status: req.body?.requestStatus,
      payload: req.body
    });

    res.sendStatus(202);
  } catch (error) {
    next(error);
  }
});

router.post('/verifier/create-request', authorize('api.verifiedId.present'), async (req, res, next) => {
  try {
    const policy = {
      ...getPresentationPolicy(),
      purpose: req.body?.purpose,
      clientName: req.body?.appName
    };
    const result = await verifiedId.createPresentationRequest(policy);

    await saveTransaction({
      id: result.id,
      kind: 'presentation',
      state: result.state,
      status: 'created',
      mode: result.mode,
      requestUrl: result.requestUrl,
      expiresAt: result.expiresAt,
      appName: req.body?.appName || null,
      subject: req.body?.subject || null,
      purpose: req.body?.purpose || null
    });
    await writeAuditEvent('verified-id.presentation.created', {
      transactionId: result.id,
      state: result.state,
      policy
    });

    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/verifier/callback', authorize('api.verifiedId.callback'), async (req, res, next) => {
  try {
    validateCallbackApiKey(req);
    const state = req.body?.state || req.body?.requestId || crypto.randomUUID();
    const claims = req.body?.verifiedCredentialsData?.[0]?.claims || req.body?.claims || {};
    const decision = evaluatePresentation(claims);
    const callbackStatus = req.body?.requestStatus || null;
    const status = callbackStatus === 'presentation_verified' ? 'verified' : callbackStatus || 'callback';

    let transaction = await updateTransactionByState(state, {
      status,
      callbackStatus,
      subject: req.body?.subject || null,
      claims,
      decision,
      callbackPayload: req.body
    });
    const external = !transaction;

    if (external) {
      transaction = await saveTransaction({
        id: req.body?.requestId || crypto.randomUUID(),
        kind: 'presentation',
        source: 'external-verified-id-callback',
        state,
        status,
        mode: config.verifiedId.mode,
        requestUrl: null,
        appName:
          req.body?.registration?.clientName ||
          req.body?.clientName ||
          req.body?.requester ||
          'External Verified ID request',
        subject: req.body?.subject || null,
        purpose: req.body?.purpose || null,
        callbackStatus,
        claims,
        decision,
        callbackPayload: req.body
      });
    }

    await writeAuditEvent('verified-id.presentation.callback', {
      transactionId: transaction.id,
      state,
      external,
      decision,
      payload: req.body
    });

    res.status(202).json({
      accepted: true,
      decision,
      transactionId: transaction.id,
      external
    });
  } catch (error) {
    next(error);
  }
});

router.get('/aries/status', async (req, res, next) => {
  try {
    res.json(await getAriesStatus());
  } catch (error) {
    next(error);
  }
});

// Non-secret view of the selected Indy ledger profile (Features B/C/D).
router.get('/ledger/profile', (req, res, next) => {
  try {
    const profile = getActiveProfile();
    res.json({ profile, writeReady: isWriteReady(profile) });
  } catch (error) {
    next(error);
  }
});

// Verify integrity of the tamper-evident evidence ledger (Feature A). Admin-only.
router.get('/audit/verify', authorize('admin.audit.verify'), async (req, res, next) => {
  try {
    res.json(await verifyAuditChain());
  } catch (error) {
    next(error);
  }
});

router.post('/aries/:agent/invitation', authorize('api.aries.lab'), async (req, res, next) => {
  try {
    const invitation = await createOutOfBandInvitation(req.params.agent);
    res.status(201).json(invitation);
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-lab/accept-invitation', authorize('api.aries.lab'), async (req, res, next) => {
  try {
    if (!req.body?.rawInvitationUrl) {
      const error = new Error('rawInvitationUrl is required.');
      error.status = 400;
      throw error;
    }

    res.status(202).json(await acceptInvitationWithHolder(req.body.rawInvitationUrl));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-lab/issuer-mock-credential', authorize('api.aries.lab'), async (req, res, next) => {
  try {
    if (!req.body?.issuerConnectionId) {
      const error = new Error('issuerConnectionId is required.');
      error.status = 400;
      throw error;
    }

    res.status(202).json(
      await issueMockCredential(req.body.issuerConnectionId, {
        subjectEmail: req.body.subjectEmail
      })
    );
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-lab/issuer-challenge', authorize('api.aries.lab'), async (req, res, next) => {
  try {
    if (!req.body?.issuerConnectionId) {
      const error = new Error('issuerConnectionId is required.');
      error.status = 400;
      throw error;
    }

    res.status(202).json(await sendIssuerWalletChallenge(req.body.issuerConnectionId));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-lab/holder-message', authorize('api.aries.lab'), async (req, res, next) => {
  try {
    if (!req.body?.holderConnectionId || !req.body?.content) {
      const error = new Error('holderConnectionId and content are required.');
      error.status = 400;
      throw error;
    }

    res.status(202).json(await sendHolderMessage(req.body.holderConnectionId, req.body.content));
  } catch (error) {
    next(error);
  }
});

router.get('/transactions', async (req, res, next) => {
  try {
    res.json(await listTransactions());
  } catch (error) {
    next(error);
  }
});

router.get('/transactions/:transactionId', async (req, res, next) => {
  try {
    const transaction = await getTransaction(req.params.transactionId);
    if (!transaction) {
      const error = new Error('Transaction not found.');
      error.status = 404;
      throw error;
    }

    res.json(transaction);
  } catch (error) {
    next(error);
  }
});

router.get('/organizations/:organizationId/profile', async (req, res, next) => {
  try {
    res.json(await getOrganizationProfile(req.params.organizationId));
  } catch (error) {
    next(error);
  }
});

// Wallet registration — mints the holder's Wallet ID on first app setup.
router.post('/wallet/register', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const wallet = await registerWallet({
      email: req.body.email,
      phone: req.body.phone,
      displayName: req.body.displayName,
      devicePublicKey: req.body.devicePublicKey,
      deviceKeyAlg: req.body.deviceKeyAlg
    });
    await writeAuditEvent('wallet.registered', {
      walletId: wallet.walletId,
      email: wallet.email,
      hasPhone: Boolean(wallet.phone)
    });
    res.status(201).json({
      ok: true,
      walletId: wallet.walletId,
      email: wallet.email,
      phone: wallet.phone,
      createdAt: wallet.createdAt
    });
  } catch (error) {
    next(error);
  }
});

router.get('/wallet/:walletId/profile', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const wallet = await getWalletByWalletId(req.params.walletId);
    if (!wallet) {
      const error = new Error('Wallet not found.');
      error.status = 404;
      throw error;
    }
    res.json({
      walletId: wallet.walletId,
      email: wallet.email,
      phone: wallet.phone,
      displayName: wallet.displayName,
      status: wallet.status,
      contactFrozenUntil: wallet.contactFrozenUntil,
      createdAt: wallet.createdAt
    });
  } catch (error) {
    next(error);
  }
});

// --- Contact changes (challenge-gated, plan Issue G) -----------------------

router.post('/wallet/:walletId/contact/challenge', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.status(201).json(await startContactChange(req.params.walletId, req.body));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/contact/challenges/:challengeId/resolve', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(await resolveContactChange(req.params.challengeId, { decision: req.body.decision }));
  } catch (error) {
    next(error);
  }
});

// --- Wallet recovery (plan §7) ---------------------------------------------

router.post('/wallet/:walletId/recovery-codes/regenerate', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.status(201).json(await generateRecoveryCodes(req.params.walletId));
  } catch (error) {
    next(error);
  }
});

router.get('/wallet/:walletId/recovery-options', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const connectedOrgIds = (await listIssuerOrganizations(null, null))
      .filter((record) => record.walletId === req.params.walletId.toUpperCase() && record.status === 'connected')
      .map((record) => record.organizationId);
    res.json(await getRecoveryOptions(req.params.walletId, { connectedOrgIds }));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/recovery/start', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const result = await startRecovery({ walletId: req.body.walletId, email: req.body.email });
    // The OTP is echoed only outside production, where there is no SMS/email sender.
    res.status(201).json(
      config.app.env === 'production' ? { request: result.request } : result
    );
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/recovery/:requestId/verify-otp', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(await verifyOtp(req.params.requestId, req.body.otp));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/recovery/:requestId/redeem-code', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(await redeemCodeForRequest(req.params.requestId, req.body.code));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/recovery/:requestId/request-attestation', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(await requestOrgAttestation(req.params.requestId, req.body.organizationId));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/recovery/:requestId/complete', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(
      await completeRecovery(req.params.requestId, {
        devicePublicKey: req.body.devicePublicKey,
        deviceKeyAlg: req.body.deviceKeyAlg
      })
    );
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/recovery/:requestId/cancel', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(await cancelRecovery(req.params.requestId));
  } catch (error) {
    next(error);
  }
});

router.get('/wallet/recovery/:requestId/status', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const request = await getRecoveryRequest(req.params.requestId);
    if (!request) {
      const error = new Error('Recovery request not found.');
      error.status = 404;
      throw error;
    }
    res.json(request);
  } catch (error) {
    next(error);
  }
});

// Product-path organization connect. Requires no ACA-Py, so it works on any
// deployment (Azure included) where the Aries lab is not running.
router.post(
  '/wallet/organization-invitations/:invitationId/accept',
  authorize('api.wallet.mobile'),
  async (req, res, next) => {
    try {
      const record = await acceptOrganizationInvitation(req.params.invitationId, {
        walletId: req.body.walletId
      });
      await writeAuditEvent('wallet.organization.accepted', {
        invitationId: record.id,
        organizationId: record.organizationId,
        organizationName: record.organizationName,
        walletId: record.walletId,
        source: req.body.source || 'wallet-api'
      });
      res.json({
        ok: true,
        status: record.status,
        organizationId: record.organizationId,
        organizationName: record.organizationName,
        acceptedAt: record.acceptedAt,
        // The owner's own credential, issued by the accept above. The wallet is
        // in the holder's hand at this moment, so it can finish accepting it in
        // the same flow rather than waiting for a second QR that nothing would
        // ever send. `credential` is null whenever none was issued — this
        // wallet is not the owner's, one already exists, or the plan is full —
        // and `credentialReason` says which, so the device can say so too.
        credential:
          record.ownerCredential?.outcome === 'issued' && record.ownerCredential.credentialId
            ? {
                id: record.ownerCredential.credentialId,
                organizationId: record.organizationId
              }
            : null,
        credentialOutcome: record.ownerCredential?.outcome || null,
        credentialReason: record.ownerCredential?.reason || null
      });
    } catch (error) {
      next(error);
    }
  }
);

// Poll target for the admin invite modal so it can auto-close when the holder
// accepts on their phone.
router.get(
  '/wallet/credential-invitations/:credentialId/status',
  authorize('api.wallet.mobile'),
  async (req, res, next) => {
    try {
      const organizationId = req.query.organizationId;
      if (!organizationId) {
        const error = new Error('organizationId is required.');
        error.status = 400;
        throw error;
      }
      res.json(await getCredentialInvitationStatus(organizationId, req.params.credentialId));
    } catch (error) {
      next(error);
    }
  }
);

router.post('/wallet/credential-invitations/:credentialId/accept', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const organizationId = req.body.organizationId || req.query.organizationId;
    if (!organizationId) {
      const error = new Error('organizationId is required.');
      error.status = 400;
      throw error;
    }

    const credential = await acceptCredentialInvitation(organizationId, req.params.credentialId, {
      holderEmail: req.body.holderEmail,
      walletId: req.body.walletId,
      source: req.body.source || 'wallet-api'
    });
    await writeAuditEvent('wallet.credential.accepted', {
      organizationId,
      credentialId: credential.id,
      holderEmail: credential.holderEmail,
      walletId: credential.walletId,
      bindingMode: credential.bindingMode,
      source: req.body.source || 'wallet-api'
    });
    res.json({
      ok: true,
      status: credential.status,
      credential
    });
  } catch (error) {
    next(error);
  }
});

router.get('/wallet/passkeys/status', async (req, res, next) => {
  try {
    res.json(await getWalletPasskeyStatus(req.query.subject));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/passkeys/register/options', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(await startWalletPasskeyRegistration(req.body, getPasskeyRequestInfo(req)));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/passkeys/register/verify', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const status = await finishWalletPasskeyRegistration(req.body, getPasskeyRequestInfo(req));
    await writeAuditEvent('wallet-passkey.registered', {
      subject: status.subject,
      passkeyCount: status.passkeyCount,
      source: req.body.source || 'wallet-api'
    });
    res.json({ ok: true, status });
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/passkeys/authenticate/options', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    res.json(await startWalletPasskeyAuthentication(req.body, getPasskeyRequestInfo(req)));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet/passkeys/authenticate/verify', authorize('api.wallet.mobile'), async (req, res, next) => {
  try {
    const evidence = await finishWalletPasskeyAuthentication(req.body, getPasskeyRequestInfo(req));
    await writeAuditEvent('wallet-passkey.verified', {
      subject: evidence.subject,
      credentialId: evidence.credentialId,
      challengeId: evidence.challengeId,
      source: req.body.source || 'wallet-api'
    });
    res.json({ ok: true, evidence });
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-challenges', authorize('api.walletChallenge.external'), async (req, res, next) => {
  try {
    const challenge = await createExternalWalletChallenge(req.body);
    await writeAuditEvent('wallet-challenge.created', {
      challengeId: challenge.id,
      appName: challenge.appName,
      appInstanceId: challenge.appInstanceId,
      organizationId: challenge.organizationId,
      action: challenge.action,
      resourceType: challenge.resourceType,
      resourceId: challenge.resourceId,
      subject: challenge.subject,
      delivery: challenge.delivery
    });
    res.status(201).json(challenge);
  } catch (error) {
    next(error);
  }
});

router.get('/wallet-challenges/ledger', async (req, res, next) => {
  try {
    res.json({
      challenges: await listWalletChallengeLedger({
        organizationId: req.query.organizationId,
        appInstanceId: req.query.appInstanceId,
        limit: req.query.limit
      })
    });
  } catch (error) {
    next(error);
  }
});

router.get('/wallet-challenges/:challengeId', async (req, res, next) => {
  try {
    res.json(await getWalletChallenge(req.params.challengeId));
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-challenges/:challengeId/accept', authorize('api.walletChallenge.external'), async (req, res, next) => {
  try {
    const challenge = await acceptExternalWalletChallenge(req.params.challengeId, {
      acceptedBy: req.body.acceptedBy,
      source: req.body.source || 'wallet-api'
    });
    await writeAuditEvent('wallet-challenge.accepted', {
      challengeId: challenge.id,
      appName: challenge.appName,
      appInstanceId: challenge.appInstanceId,
      organizationId: challenge.organizationId,
      action: challenge.action,
      resourceType: challenge.resourceType,
      resourceId: challenge.resourceId,
      subject: challenge.subject,
      source: req.body.source || 'wallet-api'
    });
    res.json({
      ok: true,
      status: challenge.status,
      challenge
    });
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-challenges/:challengeId/decline', authorize('api.walletChallenge.external'), async (req, res, next) => {
  try {
    const challenge = await declineExternalWalletChallenge(req.params.challengeId, {
      declinedBy: req.body.declinedBy,
      reason: req.body.reason,
      source: req.body.source || 'wallet-api'
    });
    await writeAuditEvent('wallet-challenge.declined', {
      challengeId: challenge.id,
      appName: challenge.appName,
      appInstanceId: challenge.appInstanceId,
      organizationId: challenge.organizationId,
      action: challenge.action,
      resourceType: challenge.resourceType,
      resourceId: challenge.resourceId,
      subject: challenge.subject,
      reason: challenge.declineReason,
      source: req.body.source || 'wallet-api'
    });
    res.json({
      ok: true,
      status: challenge.status,
      challenge
    });
  } catch (error) {
    next(error);
  }
});

router.post('/wallet-challenges/:challengeId/accept-with-passkey', authorize('api.walletChallenge.external'), async (req, res, next) => {
  try {
    const current = await getWalletChallenge(req.params.challengeId);
    const evidence = await finishWalletPasskeyAuthentication(
      {
        subject: req.body.subject || current.subject,
        challengeId: req.body.challengeId || req.params.challengeId,
        response: req.body.response || req.body.passkeyResponse
      },
      getPasskeyRequestInfo(req)
    );
    const challenge = await acceptExternalWalletChallenge(req.params.challengeId, {
      acceptedBy: evidence.subject,
      source: req.body.source || 'wallet-passkey',
      passkeyEvidence: evidence
    });
    await writeAuditEvent('wallet-challenge.accepted.passkey', {
      challengeId: challenge.id,
      appName: challenge.appName,
      appInstanceId: challenge.appInstanceId,
      organizationId: challenge.organizationId,
      action: challenge.action,
      resourceType: challenge.resourceType,
      resourceId: challenge.resourceId,
      subject: challenge.subject,
      credentialId: evidence.credentialId,
      assurance: evidence.assurance
    });
    res.json({
      ok: true,
      status: challenge.status,
      evidence,
      challenge
    });
  } catch (error) {
    next(error);
  }
});

function validateCallbackApiKey(req) {
  if (!config.verifiedId.callbackApiKey) {
    return;
  }

  if (req.get('api-key') !== config.verifiedId.callbackApiKey) {
    const error = new Error('Invalid callback API key.');
    error.status = 401;
    throw error;
  }
}

function getPasskeyRequestInfo(req) {
  return {
    origin: `${req.protocol}://${req.get('host')}`,
    rpId: req.hostname
  };
}

async function tryCreateIosWalletInvitation() {
  try {
    return await createOutOfBandInvitation('issuer');
  } catch (error) {
    return {
      agent: 'issuer',
      mode: 'aries-oob',
      label: 'Vanguard Aries Issuer',
      ...describeInvitationError(error)
    };
  }
}

module.exports = router;
