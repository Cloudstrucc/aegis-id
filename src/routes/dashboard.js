const express = require('express');

const config = require('../config');
const { requireAuthenticated } = require('../middleware/auth');
const { authorize } = require('../middleware/authorization');
const { getSubscriptionForUser } = require('../services/subscription-service');
const {
  buildDashboardView,
  buildWizardView,
  getWorkspaceForSubscription,
  getOrCreateWorkspace,
  getPlatformDefinition,
  listWorkspacesForSubscription,
  runPlatformTest,
  savePlatformStep
} = require('../services/platform-service');
const {
  createIssuerOrganizationInvitation,
  listIssuerOrganizations
} = require('../services/issuer-organization-service');
const { getConnectedAppsView } = require('../services/connected-app-service');
const { getWorkspaceWalletOnboardingState } = require('../services/workspace-onboarding-service');
const { summarizeUsage } = require('../services/subscription-usage-service');
const { flashFor } = require('../services/flash-service');
const {
  getOrgAdminView,
  listCredentialMembershipsForEmail
} = require('../services/org-admin-service');
const { listWalletChallengeLedger } = require('../services/wallet-challenge-service');
const { writeAuditEvent } = require('../services/audit-service');

const router = express.Router();
router.use('/dashboard', requireAuthenticated);

router.get('/dashboard/:subscriptionId', authorize('workspace.view'), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const membershipWorkspaceIds = await getCredentialMembershipWorkspaceIds(req);
    const workspaces = await listWorkspacesForSubscription(subscription, { membershipWorkspaceIds });
    if (workspaces.length === 0) {
      return res.redirect(303, `/organizations/${subscription.id}`);
    }
    if (workspaces.length > 1) {
      return res.redirect(303, `/organizations/${subscription.id}`);
    }
    const onboarding = await getWorkspaceWalletOnboardingState(subscription, workspaces[0]);
    const destination = onboarding.requiresWalletSetup ? onboarding.onboardingPath : workspaces[0].dashboardPath;
    return res.redirect(303, `${destination}${req.query.welcome === '1' ? '?welcome=1' : ''}`);
  } catch (error) {
    next(error);
  }
});

router.get('/dashboard/:subscriptionId/orgs/:workspaceId/onboarding', authorize('workspace.view'), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const workspace = await loadWorkspace(req, subscription, req.params.workspaceId);
    let onboarding = await getWorkspaceWalletOnboardingState(subscription, workspace);

    if (!onboarding.requiresWalletSetup) {
      return res.redirect(303, workspace.dashboardPath);
    }

    if (onboarding.walletSetupComplete) {
      return res.redirect(303, workspace.dashboardPath);
    }

    if (!onboarding.latestInvitation) {
      await createIssuerOrganizationInvitation(subscription, workspace);
      onboarding = await getWorkspaceWalletOnboardingState(subscription, workspace);
    }

    // Connecting a wallet here also issues this administrator their own
    // credential, which spends one of the plan's. Said before they connect
    // rather than discovered afterwards from a count that moved on its own.
    const usage = await summarizeUsage(subscription);
    const workspaceUsage = usage.workspaces.find((entry) => entry.id === workspace.id) || null;

    return res.render('pages/workspace-onboarding', {
      title: 'Wallet setup',
      description: 'Complete organization setup by connecting the first wallet.',
      bodyClass: 'workspace-page',
      subscription,
      workspace,
      workspaceRole: workspace.roleLabel,
      dashboardBasePath: workspace.dashboardPath,
      organizationsPath: `/organizations/${subscription.id}`,
      onboardingPath: onboarding.onboardingPath,
      latestInvitation: onboarding.latestInvitation,
      hasInvitation: Boolean(onboarding.latestInvitation),
      iosDownloadUrl: config.app.iosTestFlightUrl,
      hasIosDownloadUrl: Boolean(config.app.iosTestFlightUrl),
      // Production carries a public App Store listing (blanked on dev/qa by the
      // deploy script), so the badge points there instead of TestFlight.
      iosAppStoreUrl: config.app.appStoreUrl,
      hasIosAppStore: Boolean(config.app.appStoreUrl),
      androidDownloadUrl: config.app.androidTestingUrl,
      hasAndroidDownloadUrl: Boolean(config.app.androidTestingUrl),
      welcome: req.query.welcome === '1',
      onboardingSteps: buildOnboardingSteps(onboarding.latestInvitation),
      walletSetupComplete: onboarding.walletSetupComplete,
      ownerCredential: {
        planLabel: usage.plan.label,
        credentialsUsed: workspaceUsage?.credentialsUsed ?? 0,
        credentialLimit: workspaceUsage?.credentialLimit ?? null,
        credentialsRemaining: workspaceUsage?.credentialsRemaining ?? null,
        // A metered plan has no ceiling to reach, so there is nothing to warn
        // about — it is billed, not blocked.
        hasLimit: (workspaceUsage?.credentialLimit ?? null) !== null,
        atCapacity: Boolean(workspaceUsage?.atCapacity),
        // Already issued, from an earlier wallet on this organization.
        outcome: onboarding.latestInvitation?.ownerCredential?.outcome || null
      },
      // Asks this route again on a timer. It redirects to the dashboard as
      // soon as a wallet has accepted, so the check is the request itself.
      pageScripts: [{ src: '/scripts/workspace-onboarding.js' }]
    });
  } catch (error) {
    next(error);
  }
});

router.get('/dashboard/:subscriptionId/orgs/:workspaceId', authorize('workspace.view'), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const workspace = await loadWorkspace(req, subscription, req.params.workspaceId);
    const onboarding = await getWorkspaceWalletOnboardingState(subscription, workspace);
    if (onboarding.requiresWalletSetup) {
      return res.redirect(303, `${onboarding.onboardingPath}${req.query.welcome === '1' ? '?welcome=1' : ''}`);
    }
    const credentialMemberships = await listCredentialMembershipsForEmail(req.user.email);
    const issuerOrganizations = await listIssuerOrganizations(subscription.id, workspace.id);
    const orgAdmin = await getOrgAdminView(workspace, subscription, req.query, {
      publicBaseUrl: getRequestBaseUrl(req)
    });
    const connectedAppSecret = req.session.connectedAppSecret || null;
    delete req.session.connectedAppSecret;
    const connectedAppSecretReveal = req.session.connectedAppSecretReveal || null;
    if (connectedAppSecretReveal && Date.parse(connectedAppSecretReveal.expiresAt || '') <= Date.now()) {
      delete req.session.connectedAppSecretReveal;
    }
    const connectedAppSecretRevealPending = req.session.connectedAppSecretRevealRequest || null;
    if (connectedAppSecretRevealPending && Date.parse(connectedAppSecretRevealPending.expiresAt || '') <= Date.now()) {
      delete req.session.connectedAppSecretRevealRequest;
    }
    const connectedApps = orgAdmin.canViewConnectedApps
      ? await getConnectedAppsView(workspace, subscription, req.query, {
          publicBaseUrl: getRequestBaseUrl(req),
          secretCreated: connectedAppSecret,
          revealedSecret: req.session.connectedAppSecretReveal || null,
          secretRevealPending: req.session.connectedAppSecretRevealRequest || null
        })
      : null;
    const walletChallengeLedger = await listWalletChallengeLedger({ organizationId: workspace.id, limit: 25 });
    res.render('pages/dashboard', {
      ...buildDashboardView(subscription, workspace),
      issuerOrganizations,
      hasIssuerOrganizations: issuerOrganizations.length > 0,
      walletChallengeLedger,
      hasWalletChallengeLedger: walletChallengeLedger.length > 0,
      connectedApps,
      orgAdmin,
      userProfile: buildUserProfileView(req.user, subscription, workspace, orgAdmin, credentialMemberships),
      welcome: req.query.welcome === '1',
      flash: flashFor(req.query),
      // The branding palette editor. Its own file rather than main.js: it is
      // one blade on one page, and the colour maths is long enough to be worth
      // reading on its own.
      pageScripts: [{ src: '/scripts/brand-palette.js' }]
    });
  } catch (error) {
    next(error);
  }
});

router.get('/dashboard/:subscriptionId/platforms/:platformId/setup', authorize('platform.view', { createDefaultWorkspace: true }), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const workspace = await getOrCreateWorkspace(subscription);
    res.redirect(303, `/dashboard/${subscription.id}/orgs/${workspace.id}/platforms/${req.params.platformId}/setup?step=${req.query.step || '0'}`);
  } catch (error) {
    next(error);
  }
});

router.get('/dashboard/:subscriptionId/orgs/:workspaceId/platforms/:platformId/setup', authorize('platform.view'), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const workspace = await loadWorkspace(req, subscription, req.params.workspaceId);
    getPlatformDefinition(req.params.platformId);

    res.render(
      'pages/platform-wizard',
      buildWizardView(subscription, workspace, req.params.platformId, Number.parseInt(req.query.step || '0', 10))
    );
  } catch (error) {
    next(error);
  }
});

router.post('/dashboard/:subscriptionId/platforms/:platformId/setup', authorize('platform.configure', { createDefaultWorkspace: true }), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const workspace = await getOrCreateWorkspace(subscription);
    const platform = getPlatformDefinition(req.params.platformId);
    const stepIndex = Number.parseInt(req.body.stepIndex || '0', 10);
    const step = platform.steps[stepIndex];
    if (step) {
      await savePlatformStep(subscription, platform.id, step.id, req.body, workspace.id);
    }
    const nextStep = stepIndex < platform.steps.length - 1 ? stepIndex + 1 : stepIndex;
    res.redirect(303, `/dashboard/${subscription.id}/orgs/${workspace.id}/platforms/${req.params.platformId}/setup?step=${nextStep}`);
  } catch (error) {
    next(error);
  }
});

router.post('/dashboard/:subscriptionId/orgs/:workspaceId/platforms/:platformId/setup', authorize('platform.configure'), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const platform = getPlatformDefinition(req.params.platformId);
    const stepIndex = Number.parseInt(req.body.stepIndex || '0', 10);
    const step = platform.steps[stepIndex];
    if (!step) {
      const error = new Error('Unknown setup step.');
      error.status = 404;
      throw error;
    }

    await savePlatformStep(subscription, platform.id, step.id, req.body, req.params.workspaceId);
    await writeAuditEvent('platform.setup.saved', {
      subscriptionId: subscription.id,
      workspaceId: req.params.workspaceId,
      platformId: platform.id,
      stepId: step.id
    });

    const nextStep = stepIndex < platform.steps.length - 1 ? stepIndex + 1 : stepIndex;
    res.redirect(303, `/dashboard/${subscription.id}/orgs/${req.params.workspaceId}/platforms/${platform.id}/setup?step=${nextStep}`);
  } catch (error) {
    next(error);
  }
});

router.post('/dashboard/:subscriptionId/platforms/:platformId/test', authorize('platform.test', { createDefaultWorkspace: true }), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const workspace = await getOrCreateWorkspace(subscription);
    const platform = getPlatformDefinition(req.params.platformId);
    const testStep = platform.steps.find((step) => step.testStep);
    if (testStep) {
      await savePlatformStep(subscription, platform.id, testStep.id, req.body, workspace.id);
    }
    await runPlatformTest(subscription, platform.id, req.body, workspace.id);
    const testStepIndex = Math.max(0, platform.steps.findIndex((step) => step.testStep));
    res.redirect(303, `/dashboard/${subscription.id}/orgs/${workspace.id}/platforms/${req.params.platformId}/setup?step=${testStepIndex}`);
  } catch (error) {
    try {
      const subscription = await getSubscriptionForUser(req.params.subscriptionId, req.user);
      if (!subscription) {
        return next(error);
      }
      const workspace = await getOrCreateWorkspace(subscription);
      const platform = getPlatformDefinition(req.params.platformId);
      return renderPlatformTestError(res, subscription, workspace, platform, error);
    } catch (renderError) {
      return next(error);
    }
  }
});

router.post('/dashboard/:subscriptionId/orgs/:workspaceId/platforms/:platformId/test', authorize('platform.test'), async (req, res, next) => {
  try {
    const subscription = await loadSubscription(req);
    const platform = getPlatformDefinition(req.params.platformId);
    const testStep = platform.steps.find((step) => step.testStep);

    if (testStep) {
      await savePlatformStep(subscription, platform.id, testStep.id, req.body, req.params.workspaceId);
    }

    const result = await runPlatformTest(subscription, platform.id, req.body, req.params.workspaceId);
    await writeAuditEvent('platform.test.completed', {
      subscriptionId: subscription.id,
      workspaceId: req.params.workspaceId,
      platformId: platform.id,
      ok: result.ok,
      mode: result.mode || req.body.testMode || 'metadata'
    });

    const testStepIndex = Math.max(0, platform.steps.findIndex((step) => step.testStep));
    res.redirect(303, `/dashboard/${subscription.id}/orgs/${req.params.workspaceId}/platforms/${platform.id}/setup?step=${testStepIndex}`);
  } catch (error) {
    const subscription = await getSubscriptionForUser(req.params.subscriptionId, req.user);
    if (!subscription) {
      return next(error);
    }

    const platform = getPlatformDefinition(req.params.platformId);
    const workspace = await getOrCreateWorkspace(subscription, req.params.workspaceId);
    return renderPlatformTestError(res, subscription, workspace, platform, error);
  }
});

async function loadSubscription(req) {
  const subscription = await getSubscriptionForUser(req.params.subscriptionId, req.user);
  if (!subscription) {
    const error = new Error('Subscriber dashboard not found.');
    error.status = 404;
    throw error;
  }
  return subscription;
}

async function loadWorkspace(req, subscription, workspaceId) {
  const membershipWorkspaceIds = await getCredentialMembershipWorkspaceIds(req);
  const workspace = await getWorkspaceForSubscription(subscription, workspaceId, { membershipWorkspaceIds });
  if (!workspace) {
    const error = new Error('Organization workspace not found for this subscriber.');
    error.status = 404;
    throw error;
  }
  return workspace;
}

module.exports = router;

async function getCredentialMembershipWorkspaceIds(req) {
  const memberships = await listCredentialMembershipsForEmail(req.user.email);
  return [...new Set(memberships.map((membership) => membership.workspaceId).filter(Boolean))];
}

function getRequestBaseUrl(req) {
  return req.site.baseUrl;
}

function renderPlatformTestError(res, subscription, workspace, platform, error) {
  const testStepIndex = Math.max(0, platform.steps.findIndex((step) => step.testStep));
  const viewModel = buildWizardView(subscription, workspace, platform.id, testStepIndex);
  return res.status(error.status || 500).render('pages/platform-wizard', {
    ...viewModel,
    testResult: {
      ok: false,
      title: 'Test failed',
      message: error.message,
      checkedAt: new Date().toISOString(),
      details: error.details || {}
    }
  });
}

function buildUserProfileView(user, subscription, workspace, orgAdmin, credentialMemberships = []) {
  const memberships = Array.isArray(credentialMemberships) ? credentialMemberships : [];
  const currentMembership = memberships.find((membership) => membership.workspaceId === workspace.id);
  const organizations = [];

  if (currentMembership) {
    organizations.push(profileOrgFromMembership(currentMembership, true));
  } else {
    organizations.push({
      organizationName: workspace.organization,
      persona: orgAdmin?.viewer?.modeLabel || 'Workspace member',
      status: workspace.disabled ? 'Disabled' : 'Active',
      roleSummary: orgAdmin?.isAdmin ? 'Organization administrator' : 'Contributor',
      source: 'Workspace access',
      isCurrent: true
    });
  }

  for (const membership of memberships) {
    if (membership.workspaceId === workspace.id) {
      continue;
    }
    organizations.push(profileOrgFromMembership(membership, false));
  }

  return {
    displayName: user.displayName || user.email,
    initials: initialsFromName(user.displayName || user.email),
    email: user.email,
    phone: user.phone || 'Not provided',
    preferredMfa: user.preferredMfa || 'Not configured',
    passkeyCount: user.passkeyCount || 0,
    lastSecondFactorAtLabel: formatProfileDate(user.lastSecondFactorAt),
    createdAtLabel: formatProfileDate(user.createdAt),
    organizations,
    hasOrganizations: organizations.length > 0
  };
}

function buildOnboardingSteps(invitation) {
  return [
    {
      label: 'Organization created',
      state: 'complete'
    },
    {
      label: invitation?.status === 'connected' ? 'Wallet connected' : invitation ? 'Scan and accept wallet invite' : 'Create wallet invite',
      state: invitation?.status === 'connected' ? 'complete' : 'active'
    }
  ];
}

function initialsFromName(value = '') {
  const words = String(value || '')
    .trim()
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) {
    return 'ID';
  }
  return words
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase();
}

function profileOrgFromMembership(membership, isCurrent) {
  return {
    organizationName: membership.organizationName,
    persona: membership.personTypeLabel,
    status: membership.statusLabel,
    roleSummary: membership.roleLabels?.length ? membership.roleLabels.join(', ') : 'No roles assigned',
    source: 'Credential membership',
    isCurrent
  };
}

function formatProfileDate(value) {
  if (!value) {
    return 'Not recorded';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return 'Not recorded';
  }
  return date.toISOString().slice(0, 10);
}
