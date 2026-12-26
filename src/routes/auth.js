const express = require('express');
const passport = require('passport');

const config = require('../config');
const {
  createOtpChallenge,
  finishPasskeyAuthentication,
  finishPasskeyRegistration,
  findAccountByEmail,
  getUserById,
  registerUser,
  finishPasskeyLogin,
  finishPasswordlessRegistration,
  startPasswordlessRegistration,
  startPasskeyAuthentication,
  startPasskeyLogin,
  startPasskeyRegistration,
  validateRegistration,
  verifyOtpChallenge
} = require('../services/auth-service');
const { writeAuditEvent } = require('../services/audit-service');
const QRCode = require('qrcode');
const {
  startWalletSignIn,
  walletDeepLink,
  claimWalletSignIn
} = require('../services/oidc-wallet-signin-service');
const {
  TOKEN_TTL_MINUTES,
  completePasswordReset,
  requestPasswordReset,
  resolveResetToken
} = require('../services/password-reset-service');
const rateLimit = require('../services/rate-limit-service');
const { isEnrolmentEnabled, isFirstFactorEnabled } = require('../services/sign-in-methods-service');
const {
  generateAccountRecoveryCodes,
  getRemainingAccountCodeCount,
  redeemAccountRecoveryCode
} = require('../services/account-recovery-service');
const { confirmVerificationToken, sendVerificationEmail } = require('../services/email-verification-service');
const { consumeGrant, resolveGrant } = require('../services/account-reenrolment-service');
const {
  APPROVALS_REQUIRED,
  claimApproverRecovery,
  requiresApproverRecovery,
  resolveStatusLink,
  startApproverRecovery
} = require('../services/approver-recovery-service');
const { isLocalTestRequest } = require('../middleware/local-test-mode');
const {
  ensureAccountAccessSubscription
} = require('../services/subscription-service');
const { hasCredentialMembershipForEmail } = require('../services/org-admin-service');
const {
  completeLogin,
  requireAnonymous,
  requirePendingSecondFactor
} = require('../middleware/auth');
const { authorize } = require('../middleware/authorization');
const { localeForRequest, SUPPORTED_LOCALES } = require('../services/i18n-service');
const {
  SESSION_KEY: SIGNUP_INTENT_KEY,
  attachCodeGrant,
  choosePlan,
  clearIntent,
  getIntent,
  grantFor,
  intendedPlan,
  isSettled
} = require('../services/signup-intent-service');
const { DEFAULT_PLAN_ID, describePrice, listPublicPlans } = require('../services/plan-service');
const { previewRegistrationCode } = require('../services/registration-code-service');

const router = express.Router();

router.get('/auth/register', requireAnonymous, async (req, res, next) => {
  try {
    captureReturnTo(req);
    res.render('pages/auth-register', await buildRegisterView(req));
  } catch (error) {
    next(error);
  }
});

router.post('/auth/register', requireAnonymous, authorize('auth.register'), async (req, res, next) => {
  try {
    // Settle the plan before creating anything. A bad code has to fail here,
    // not after an account exists that cannot be given what it asked for.
    const settled = await settleSignupFromForm(req);
    if (settled.codeError) {
      return res.status(422).render('pages/auth-register', await buildRegisterView(req, {
        formValues: req.body,
        codeError: settled.codeError
      }));
    }

    // The browser's language is the only signal we have about a person who
    // does not have an account yet. It is a guess, and they can change it.
    const user = await registerUser({ ...req.body, locale: localeForRequest(req) });
    req.session.pendingSecondFactorUserId = user.id;
    req.session.pendingSecondFactorMethod = user.preferredMfa;
    if (shouldCreateSubscriptionDraft(req)) {
      req.session.subscriptionDraft = buildSubscriptionDraft(req.body, user, intendedPlan(req.session));
    } else {
      delete req.session.subscriptionDraft;
    }

    if (user.preferredMfa === 'email' || user.preferredMfa === 'sms') {
      req.session.secondFactorDelivery = await createOtpChallenge(user.id, user.preferredMfa);
    }

    await writeAuditEvent('auth.user.registered', {
      userId: user.id,
      email: user.email,
      preferredMfa: user.preferredMfa
    });
    res.redirect(303, '/auth/verify');
  } catch (error) {
    if (error.status === 422 || error.status === 409) {
      const validation = error.details || validateRegistration(req.body);
      return res.status(error.status).render('pages/auth-register', await buildRegisterView(req, {
        formErrors: validation.errors,
        formValues: validation.values,
        errorMessage: error.status === 409 ? error.message : null
      }));
    }
    next(error);
  }
});

router.get('/auth/login', requireAnonymous, async (req, res, next) => {
  try {
    captureReturnTo(req);
    res.render('pages/auth-login', {
      title: 'Sign in',
      description: 'Sign in to Aegis ID.',
      formValues: { email: normalizeEmail(req.query.email || '') },
      passkeyLoginEnabled: await isFirstFactorEnabled('passkey'),
      walletLoginEnabled: await isFirstFactorEnabled('wallet'),
      errorMessage: req.session.authError || null
    });
    req.session.authError = null;
  } catch (error) {
    next(error);
  }
});

router.post('/auth/login', requireAnonymous, authorize('auth.login'), (req, res, next) => {
  passport.authenticate('local', async (error, user, info) => {
    try {
      if (error) {
        return next(error);
      }
      if (!user) {
        return res.status(401).render('pages/auth-login', {
          title: 'Sign in',
          description: 'Sign in to Aegis ID.',
          formValues: { email: req.body.email || '' },
          errorMessage: info?.message || 'Invalid email or password.'
        });
      }

      // Local test accounts skip the second factor so an automated journey can
      // sign in without reading a mailbox. Gated by isLocalTestRequest, which
      // requires the flag, a non-production build, and a loopback request.
      if (user.testAccount === true && isLocalTestRequest(req)) {
        return req.logIn(user, async (loginError) => {
          if (loginError) {
            return next(loginError);
          }
          await writeAuditEvent('auth.login.local-test-mode', {
            userId: user.id,
            email: user.email,
            secondFactor: 'bypassed'
          });
          return res.redirect(303, req.session.returnTo || '/');
        });
      }

      req.session.pendingSecondFactorUserId = user.id;
      req.session.pendingSecondFactorMethod = user.preferredMfa;
      if (user.preferredMfa === 'email' || user.preferredMfa === 'sms') {
        req.session.secondFactorDelivery = await createOtpChallenge(user.id, user.preferredMfa);
      }
      await writeAuditEvent('auth.login.password.accepted', {
        userId: user.id,
        email: user.email,
        preferredMfa: user.preferredMfa
      });
      return res.redirect(303, '/auth/verify');
    } catch (routeError) {
      return next(routeError);
    }
  })(req, res, next);
});

// Sign in by approving from the wallet — no password, no code.
//
// The same challenge the relying parties use, with the web app as the relying
// party: the wallet answers with its own Wallet ID, the server maps that
// wallet's registered email to an account, and the session opens. The wallet
// is possession plus the phone's own biometric, so it satisfies the second
// factor by itself. An email with no account is refused, never provisioned —
// the same rule as Entra.
const WEB_APP_CLIENT_ID = 'aegis-web-app';

function walletLoginRedirectUri(req) {
  return `${req.site.baseUrl}/auth/login/wallet/complete`;
}

router.get('/auth/login/wallet', requireAnonymous, async (req, res, next) => {
  try {
    if (!(await isFirstFactorEnabled('wallet'))) {
      return res.redirect(303, '/auth/login');
    }
    captureReturnTo(req);
    const challenge = await startWalletSignIn({
      clientId: WEB_APP_CLIENT_ID,
      redirectUri: walletLoginRedirectUri(req),
      appName: req.site.branding.appName
    });
    const deepLink = walletDeepLink(challenge.id);
    res.render('pages/auth-login-wallet', {
      title: 'Sign in with your wallet',
      description: 'Approve this sign-in from the Aegis ID wallet on your phone.',
      challengeId: challenge.id,
      deepLink,
      qrCodeDataUrl: await QRCode.toDataURL(deepLink, { margin: 1, width: 360 }),
      expiresInMinutes: Math.max(1, Math.round((Date.parse(challenge.expiresAt) - Date.now()) / 60000))
    });
  } catch (error) {
    next(error);
  }
});

router.post('/auth/login/wallet/complete', requireAnonymous, authorize('auth.login'), async (req, res, next) => {
  try {
    const { record } = await claimWalletSignIn(req.body.challengeId, {
      clientId: WEB_APP_CLIENT_ID,
      redirectUri: walletLoginRedirectUri(req)
    });
    const user = await findAccountByEmail(record.email);
    if (!user) {
      await writeAuditEvent('auth.login.wallet.refused', {
        walletId: record.walletId,
        reason: 'no-account'
      });
      return res.status(403).json({
        error: { message: 'No Aegis account is registered with that wallet\'s email address. Sign in another way, or register first.' }
      });
    }
    await writeAuditEvent('auth.login.wallet.accepted', {
      userId: user.id,
      email: user.email,
      walletId: record.walletId
    });
    return await finishInteractiveLogin(req, res, user, 'wallet', true);
  } catch (error) {
    if (error.expose) {
      return res.status(error.status || 400).json({ error: { message: error.message } });
    }
    next(error);
  }
});

router.get('/auth/verify', requirePendingSecondFactor, async (req, res, next) => {
  try {
    const user = await getUserById(req.session.pendingSecondFactorUserId);
    const method = req.session.pendingSecondFactorMethod || user.preferredMfa || 'email';
    res.render('pages/auth-verify', buildVerifyView(req, user, method));
  } catch (error) {
    next(error);
  }
});

router.post('/auth/verify', requirePendingSecondFactor, authorize('auth.secondFactor'), async (req, res, next) => {
  try {
    const user = await getUserById(req.session.pendingSecondFactorUserId);
    const ok = await verifyOtpChallenge(user.id, req.body.code);
    if (!ok) {
      return res.status(422).render('pages/auth-verify', buildVerifyView(req, user, req.session.pendingSecondFactorMethod, {
        errorMessage: 'Verification code was invalid or expired.'
      }));
    }
    await finishInteractiveLogin(req, res, user, 'otp');
  } catch (error) {
    next(error);
  }
});

router.post('/auth/verify/resend', requirePendingSecondFactor, authorize('auth.secondFactor'), async (req, res, next) => {
  try {
    const user = await getUserById(req.session.pendingSecondFactorUserId);
    const method = ['email', 'sms'].includes(req.body.method) ? req.body.method : user.preferredMfa;
    req.session.pendingSecondFactorMethod = method;
    req.session.secondFactorDelivery = await createOtpChallenge(user.id, method);
    res.redirect(303, '/auth/verify');
  } catch (error) {
    next(error);
  }
});

// --- passwordless enrolment ----------------------------------------------
//
// Creating an account with a security key or passkey and no password at all.
// Nothing is written until the authenticator answers, so an abandoned ceremony
// leaves no half-made account behind.

router.post('/auth/register/passkey/options', requireAnonymous, authorize('auth.passwordlessEnrolment'), async (req, res, next) => {
  try {
    if (!(await isEnrolmentEnabled('passkey'))) {
      return res.status(403).json({ error: 'Passwordless enrolment is not enabled.' });
    }

    const attempt = rateLimit.consume(`enrol:ip:${req.ip}`, { limit: 10, windowMs: 60 * 60 * 1000 });
    if (!attempt.allowed) {
      return res.status(429).json({ error: 'Too many attempts. Try again later.' });
    }

    const { options, pending } = await startPasswordlessRegistration(req.body, getPasskeyRequestInfo(req));
    req.session.passwordlessEnrolment = pending;
    return res.json(options);
  } catch (error) {
    if (error.status === 422 || error.status === 409) {
      return res.status(error.status).json({
        error: error.message,
        errors: error.details?.errors || null
      });
    }
    return next(error);
  }
});

router.post('/auth/register/passkey/verify', requireAnonymous, authorize('auth.passwordlessEnrolment'), async (req, res, next) => {
  try {
    if (!(await isEnrolmentEnabled('passkey'))) {
      return res.status(403).json({ error: 'Passwordless enrolment is not enabled.' });
    }

    const pending = req.session.passwordlessEnrolment;
    req.session.passwordlessEnrolment = null; // single use, whatever the outcome

    const user = await finishPasswordlessRegistration(req.body, getPasskeyRequestInfo(req), pending);

    // Losing the authenticator would otherwise mean losing the account, since
    // there is no password to reset. These are the only way back in.
    const recoveryCodes = await generateAccountRecoveryCodes(user.id);

    // With no password, registering proves nothing about the address, so it has
    // to be confirmed before the account is much use.
    await sendVerificationEmail(user, { baseUrl: req.site.baseUrl });

    await writeAuditEvent('auth.user.registered', {
      userId: user.id,
      email: user.email,
      passwordless: true,
      preferredMfa: 'passkey'
    });

    req.session.enrolmentRecoveryCodes = recoveryCodes;
    req.session.enrolmentUserId = user.id;
    return res.json({ ok: true, redirectUrl: '/auth/register/recovery-codes' });
  } catch (error) {
    if (error.status === 409 || error.status === 422 || error.expose) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    return next(error);
  }
});

// Shown once, straight after enrolment. Held in the session rather than the
// store, because the plaintext codes exist nowhere else by design.
router.get('/auth/register/recovery-codes', requireAnonymous, (req, res) => {
  const codes = req.session.enrolmentRecoveryCodes;
  if (!codes?.length) {
    return res.redirect(303, '/auth/login');
  }
  return res.render('pages/auth-recovery-codes', {
    title: 'Save your recovery codes',
    description: 'One-time codes that get you back into your Aegis ID account.',
    codes
  });
});

router.post('/auth/register/recovery-codes', requireAnonymous, authorize('auth.passwordlessEnrolment'), async (req, res, next) => {
  try {
    const userId = req.session.enrolmentUserId;
    req.session.enrolmentRecoveryCodes = null;
    req.session.enrolmentUserId = null;

    if (!userId) {
      return res.redirect(303, '/auth/login');
    }

    // Enrolment already proved the authenticator, so sign them in rather than
    // asking them to do the ceremony twice.
    const user = await getUserById(userId);
    return await finishInteractiveLogin(req, res, user, 'passwordless-enrolment');
  } catch (error) {
    return next(error);
  }
});

router.get('/auth/verify-email/:token', async (req, res, next) => {
  try {
    const confirmed = await confirmVerificationToken(req.params.token);
    return res.render('pages/auth-email-verified', {
      title: confirmed ? 'Email confirmed' : 'Link no longer valid',
      description: 'Confirm the email address on your Aegis ID account.',
      confirmed: Boolean(confirmed),
      email: confirmed?.email || null
    });
  } catch (error) {
    return next(error);
  }
});

// --- re-enrolment after an administrator's approval -----------------------
//
// The end of the road for someone with no authenticator and no codes left. An
// admin has verified who they are out of band and authorised one grant; the
// link arrived at the account's own address. They register a new passkey here
// and get a fresh set of codes, so the admin never handles a credential.

router.get('/auth/reenrol/:token', requireAnonymous, async (req, res, next) => {
  try {
    const resolved = await resolveGrant(req.params.token);
    if (resolved) {
      // Held in the session so the WebAuthn calls that follow do not put the
      // token itself in a request body.
      req.session.reenrolment = {
        grantId: resolved.grant.id,
        userId: resolved.user.id,
        // Carried so the binding evidence names the administrator who
        // authorised it, rather than reading as self-service.
        grantedBy: resolved.grant.grantedBy || null
      };
    }
    return res.render('pages/auth-reenrol', {
      title: 'Set up a new passkey',
      description: 'Register a new passkey for your Aegis ID account.',
      valid: Boolean(resolved),
      email: resolved?.user.email || null
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/auth/reenrol/options', requireAnonymous, authorize('auth.accountRecovery'), async (req, res, next) => {
  try {
    const pending = req.session.reenrolment;
    if (!pending?.userId) {
      return res.status(403).json({ error: 'This re-enrolment link is no longer valid.' });
    }
    const options = await startPasskeyRegistration(pending.userId, getPasskeyRequestInfo(req));
    return res.json(options);
  } catch (error) {
    return next(error);
  }
});

router.post('/auth/reenrol/verify', requireAnonymous, authorize('auth.accountRecovery'), async (req, res, next) => {
  try {
    const pending = req.session.reenrolment;
    if (!pending?.userId) {
      return res.status(403).json({ error: 'This re-enrolment link is no longer valid.' });
    }

    await finishPasskeyRegistration(pending.userId, req.body, getPasskeyRequestInfo(req), {
      boundBy: pending.grantedBy ? `reenrolment-grant:${pending.grantedBy}` : 'reenrolment-grant'
    });

    // Spend the grant only once the credential is actually registered, so a
    // failed ceremony does not burn the person's one chance.
    await consumeGrant(pending.grantId);
    req.session.reenrolment = null;

    // The old codes are useless to them and may be in someone else's hands.
    const codes = await generateAccountRecoveryCodes(pending.userId);
    const user = await getUserById(pending.userId);

    await writeAuditEvent('auth.account.reenrolment.completed', {
      userId: user.id,
      email: user.email
    });

    req.session.enrolmentRecoveryCodes = codes;
    req.session.enrolmentUserId = user.id;
    return res.json({ ok: true, redirectUrl: '/auth/register/recovery-codes' });
  } catch (error) {
    if (error.expose || error.status === 422) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    return next(error);
  }
});

// --- signing in with a recovery code --------------------------------------
//
// For an account with no password, losing the authenticator would otherwise be
// terminal. A recovery code on its own is only one factor — something written
// down — whereas the passkey it stands in for was possession plus inherence.
// So a code is paired with a code sent to the registered address, which is the
// same shape as Tier-1 wallet recovery.
//
// Every step answers identically whether or not the account exists, so the flow
// cannot be used to discover who holds an account or which are passwordless.

function recoveryStageView(overrides = {}) {
  return {
    title: 'Use a recovery code',
    description: 'Sign in to Aegis ID with a recovery code.',
    stage: 'code',
    errorMessage: null,
    ...overrides
  };
}

router.get('/auth/recover', requireAnonymous, (req, res) => {
  delete req.session.accountRecovery;
  res.render('pages/auth-recover', recoveryStageView({ stage: 'email' }));
});

router.post('/auth/recover', requireAnonymous, authorize('auth.accountRecovery'), async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const limit = rateLimit.consume(`recover:ip:${req.ip}`, { limit: 10, windowMs: 15 * 60 * 1000 });

    let userId = null;
    if (limit.allowed) {
      const account = await findAccountByEmail(email);
      // Only passwordless accounts recover this way; a password account has the
      // reset link instead. Either way the response is identical.
      //
      // An account whose organization has the recommended three confirmed root
      // wallets is withheld here too: a code plus an emailed code is weaker
      // than two root wallets, and leaving it in place would just be the way
      // in. The page says so to everybody rather than only to them, because
      // answering differently would turn this form into a way to discover
      // which organizations have how many root wallets.
      if (
        account?.passwordless &&
        (await getRemainingAccountCodeCount(account.id)) > 0 &&
        !(await requiresApproverRecovery(account))
      ) {
        userId = account.id;
      }
    }

    req.session.accountRecovery = { userId, email, stage: 'code', attempts: 0 };
    return res.render('pages/auth-recover', recoveryStageView({ stage: 'code' }));
  } catch (error) {
    return next(error);
  }
});

router.post('/auth/recover/code', requireAnonymous, authorize('auth.accountRecovery'), async (req, res, next) => {
  try {
    const pending = req.session.accountRecovery;
    if (!pending || pending.stage !== 'code') {
      return res.redirect(303, '/auth/recover');
    }

    pending.attempts = (pending.attempts || 0) + 1;
    const limit = rateLimit.consume(`recover-code:ip:${req.ip}`, { limit: 10, windowMs: 15 * 60 * 1000 });

    const accepted =
      limit.allowed &&
      pending.userId &&
      (await redeemAccountRecoveryCode(pending.userId, req.body.code));

    if (!accepted) {
      await writeAuditEvent('auth.account.recovery.code-rejected', {
        email: pending.email,
        ip: req.ip,
        attempt: pending.attempts
      });
      // Deliberately vague, and identical for an unknown account, a wrong code
      // and a spent budget.
      return res.status(400).render('pages/auth-recover', recoveryStageView({
        stage: 'code',
        errorMessage: 'That recovery code was not accepted.'
      }));
    }

    // A code alone is not enough. Prove control of the registered address too.
    const delivery = await createOtpChallenge(pending.userId, 'email');
    pending.stage = 'otp';
    req.session.secondFactorDelivery = delivery;

    return res.render('pages/auth-recover', recoveryStageView({
      stage: 'otp',
      delivery
    }));
  } catch (error) {
    return next(error);
  }
});

router.post('/auth/recover/verify', requireAnonymous, authorize('auth.accountRecovery'), async (req, res, next) => {
  try {
    const pending = req.session.accountRecovery;
    if (!pending || pending.stage !== 'otp' || !pending.userId) {
      return res.redirect(303, '/auth/recover');
    }

    const limit = rateLimit.consume(`recover-otp:ip:${req.ip}`, { limit: 10, windowMs: 15 * 60 * 1000 });
    const ok = limit.allowed && (await verifyOtpChallenge(pending.userId, req.body.code));
    if (!ok) {
      return res.status(400).render('pages/auth-recover', recoveryStageView({
        stage: 'otp',
        delivery: req.session.secondFactorDelivery,
        errorMessage: 'That code was not accepted.'
      }));
    }

    const user = await getUserById(pending.userId);
    delete req.session.accountRecovery;
    const remaining = await getRemainingAccountCodeCount(user.id);

    await writeAuditEvent('auth.account.recovery.completed', {
      userId: user.id,
      email: user.email,
      remainingCodes: remaining
    });

    // The authenticator they lost may still be registered, but they cannot use
    // it — so land them somewhere that tells them to add a new one.
    req.session.recoveryNotice = remaining;
    return await finishInteractiveLogin(req, res, user, 'account-recovery-code');
  } catch (error) {
    return next(error);
  }
});

// --- recovery approved by the organization's own root wallets ---------------
//
// The routine case root wallets were always meant to cover: an administrator
// who has lost their authenticator, recovered by their organization rather than
// by us. Two of its confirmed root wallets approve from their own devices, and
// the re-enrolment grant follows with no platform administrator anywhere in it.
//
// Every response here is identical whether or not the address is known and
// whether or not its organization has approvers. Varying it would turn this
// form into a way to enumerate accounts and to count somebody's root wallets.

function approverRecoveryView(overrides = {}) {
  return {
    title: 'Recover with your root wallets',
    description: "Ask your organization's root wallets to approve.",
    approvalsRequired: APPROVALS_REQUIRED,
    stage: 'email',
    errorMessage: null,
    ...overrides
  };
}

router.get('/auth/recover/approvals', requireAnonymous, (req, res) => {
  res.render('pages/auth-recover-approvals', approverRecoveryView());
});

router.post('/auth/recover/approvals', requireAnonymous, authorize('auth.accountRecovery'), async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const limit = rateLimit.consume(`recover-approvals:ip:${req.ip}`, { limit: 10, windowMs: 15 * 60 * 1000 });

    if (limit.allowed) {
      await startApproverRecovery(email, {
        baseUrl: `${req.protocol}://${req.get('host')}`,
        context: { ip: req.ip }
      });
    }

    // The same answer either way, including when the rate limit refused it.
    return res.render('pages/auth-recover-approvals', approverRecoveryView({ stage: 'sent' }));
  } catch (error) {
    return next(error);
  }
});

router.get('/auth/recover/approvals/:token', requireAnonymous, async (req, res, next) => {
  try {
    const request = await resolveStatusLink(req.params.token);
    if (!request) {
      return res.status(404).render('pages/auth-recover-approvals', approverRecoveryView({
        stage: 'expired'
      }));
    }
    return res.render('pages/auth-recover-approvals', approverRecoveryView({
      stage: 'status',
      statusToken: req.params.token,
      request
    }));
  } catch (error) {
    return next(error);
  }
});

router.post(
  '/auth/recover/approvals/:token/claim',
  requireAnonymous,
  authorize('auth.accountRecovery'),
  async (req, res, next) => {
    try {
      await claimApproverRecovery(req.params.token, {
        baseUrl: `${req.protocol}://${req.get('host')}`
      });
      // The re-enrolment link goes to the account's own address, exactly as it
      // does when an administrator authorises one. Nothing is shown here.
      return res.render('pages/auth-recover-approvals', approverRecoveryView({ stage: 'granted' }));
    } catch (error) {
      if (error.expose) {
        const request = await resolveStatusLink(req.params.token);
        return res.status(error.status || 400).render('pages/auth-recover-approvals', approverRecoveryView({
          stage: request ? 'status' : 'expired',
          statusToken: req.params.token,
          request,
          errorMessage: error.message
        }));
      }
      return next(error);
    }
  }
);

// --- passkey as a first factor -------------------------------------------
//
// These two are anonymous: nobody has identified themselves yet. The challenge
// lives in the session rather than on a user record, because which account is
// signing in is only known once the authenticator answers.

router.post('/auth/passkeys/login/options', requireAnonymous, authorize('auth.passkey'), async (req, res, next) => {
  try {
    if (!(await isFirstFactorEnabled('passkey'))) {
      return res.status(403).json({ error: 'Passkey sign-in is not enabled.' });
    }

    const attempt = rateLimit.consume(`passkey-login:ip:${req.ip}`, { limit: 20, windowMs: 15 * 60 * 1000 });
    if (!attempt.allowed) {
      return res.status(429).json({ error: 'Too many attempts. Try again shortly.' });
    }

    const { options, rpId, origin } = await startPasskeyLogin(getPasskeyRequestInfo(req));
    req.session.passkeyLogin = {
      challenge: options.challenge,
      rpId,
      origin,
      createdAt: new Date().toISOString()
    };
    return res.json(options);
  } catch (error) {
    return next(error);
  }
});

router.post('/auth/passkeys/login/verify', requireAnonymous, authorize('auth.passkey'), async (req, res, next) => {
  try {
    if (!(await isFirstFactorEnabled('passkey'))) {
      return res.status(403).json({ error: 'Passkey sign-in is not enabled.' });
    }

    const challenge = req.session.passkeyLogin;
    req.session.passkeyLogin = null; // single use, whatever the outcome
    const user = await finishPasskeyLogin(req.body, getPasskeyRequestInfo(req), challenge);

    // A verified passkey is possession plus inherence, so it completes the
    // sign-in on its own rather than handing off to a second factor.
    rateLimit.reset(`passkey-login:ip:${req.ip}`);
    await writeAuditEvent('auth.login.passkey', { userId: user.id, email: user.email });
    return await finishInteractiveLogin(req, res, user, 'passkey-login', true);
  } catch (error) {
    if (error.status === 422 || error.expose) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    return next(error);
  }
});

router.post('/auth/passkeys/register/options', requirePendingSecondFactor, authorize('auth.passkey'), async (req, res, next) => {
  try {
    const options = await startPasskeyRegistration(req.session.pendingSecondFactorUserId, getPasskeyRequestInfo(req));
    res.json(options);
  } catch (error) {
    next(error);
  }
});

router.post('/auth/passkeys/register/verify', requirePendingSecondFactor, authorize('auth.passkey'), async (req, res, next) => {
  try {
    const user = await getUserById(req.session.pendingSecondFactorUserId);
    await finishPasskeyRegistration(user.id, req.body, getPasskeyRequestInfo(req));
    await finishInteractiveLogin(req, res, user, 'passkey-registration', true);
  } catch (error) {
    next(error);
  }
});

router.post('/auth/passkeys/authenticate/options', requirePendingSecondFactor, authorize('auth.passkey'), async (req, res, next) => {
  try {
    const options = await startPasskeyAuthentication(req.session.pendingSecondFactorUserId, getPasskeyRequestInfo(req));
    res.json(options);
  } catch (error) {
    next(error);
  }
});

router.post('/auth/passkeys/authenticate/verify', requirePendingSecondFactor, authorize('auth.passkey'), async (req, res, next) => {
  try {
    const user = await getUserById(req.session.pendingSecondFactorUserId);
    await finishPasskeyAuthentication(user.id, req.body, getPasskeyRequestInfo(req));
    await finishInteractiveLogin(req, res, user, 'passkey-authentication', true);
  } catch (error) {
    next(error);
  }
});

router.get('/auth/forgot', requireAnonymous, (req, res) => {
  res.render('pages/auth-forgot', {
    title: 'Reset your password',
    description: 'Request a password reset link for Vanguard Aegis ID.',
    formValues: { email: '' },
    sent: false
  });
});

router.post('/auth/forgot', requireAnonymous, authorize('auth.passwordReset'), async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();

    // Throttle by address and by caller. When the budget is spent we still
    // render the same confirmation, so a rate limit cannot be used to probe
    // which addresses exist.
    const byEmail = rateLimit.consume(`forgot:email:${email}`, { limit: 3, windowMs: 15 * 60 * 1000 });
    const byIp = rateLimit.consume(`forgot:ip:${req.ip}`, { limit: 10, windowMs: 15 * 60 * 1000 });

    if (byEmail.allowed && byIp.allowed) {
      await requestPasswordReset(email, {
        baseUrl: req.site.baseUrl,
        context: { ip: req.ip }
      });
    } else {
      await writeAuditEvent('auth.password-reset.throttled', { email, ip: req.ip });
    }

    return res.render('pages/auth-forgot', {
      title: 'Reset your password',
      description: 'Request a password reset link for Vanguard Aegis ID.',
      formValues: { email: '' },
      sent: true,
      expiresInMinutes: TOKEN_TTL_MINUTES
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/auth/reset/:token', requireAnonymous, async (req, res, next) => {
  try {
    const resolved = await resolveResetToken(req.params.token);
    return res.render('pages/auth-reset', {
      title: 'Choose a new password',
      description: 'Set a new password for your Vanguard Aegis ID account.',
      token: req.params.token,
      valid: Boolean(resolved),
      errorMessage: null
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/auth/reset/:token', requireAnonymous, authorize('auth.passwordReset'), async (req, res, next) => {
  try {
    const attempt = rateLimit.consume(`reset:ip:${req.ip}`, { limit: 10, windowMs: 15 * 60 * 1000 });
    if (!attempt.allowed) {
      return res.status(429).render('pages/auth-reset', {
        title: 'Choose a new password',
        description: 'Set a new password for your Vanguard Aegis ID account.',
        token: req.params.token,
        valid: true,
        errorMessage: 'Too many attempts. Try again in a few minutes.'
      });
    }

    if (String(req.body.password || '') !== String(req.body.confirmPassword || '')) {
      return res.status(422).render('pages/auth-reset', {
        title: 'Choose a new password',
        description: 'Set a new password for your Vanguard Aegis ID account.',
        token: req.params.token,
        valid: true,
        errorMessage: 'Passwords must match.'
      });
    }

    await completePasswordReset(req.params.token, req.body.password, { context: { ip: req.ip } });
    rateLimit.reset(`reset:ip:${req.ip}`);
    req.session.authError = 'Your password has been changed. Sign in with your new password.';
    return res.redirect(303, '/auth/login');
  } catch (error) {
    if (error.expose) {
      return res.status(error.status || 400).render('pages/auth-reset', {
        title: 'Choose a new password',
        description: 'Set a new password for your Vanguard Aegis ID account.',
        token: req.params.token,
        valid: error.status !== 400,
        errorMessage: error.message
      });
    }
    return next(error);
  }
});

router.post('/auth/logout', authorize('auth.logout'), (req, res, next) => {
  req.logout((error) => {
    if (error) {
      return next(error);
    }
    req.session.destroy(() => {
      res.redirect(303, '/');
    });
  });
});

async function finishInteractiveLogin(req, res, user, method, json = false) {
  const postAuthState = await getPostAuthState(req, user);
  await completeLogin(req, user);
  restorePostAuthState(req, postAuthState);
  await writeAuditEvent('auth.second_factor.accepted', {
    userId: user.id,
    email: user.email,
    method
  });
  if (json) {
    return res.json({ ok: true, redirectUrl: postAuthState.redirectUrl });
  }
  return res.redirect(303, postAuthState.redirectUrl);
}

async function getPostAuthState(req, user) {
  const hasCredentialMembership = await hasCredentialMembershipForEmail(user.email);
  if (hasCredentialMembership) {
    const accountAccessSubscription = await ensureAccountAccessSubscription(user);
    return {
      redirectUrl: `/organizations/${accountAccessSubscription.id}`,
      subscriptionDraft: null
    };
  }

  // A paid plan that nothing has settled goes to checkout rather than to the
  // organization form: choosing Pro on the registration form is a request, not
  // a payment, and /subscribe would otherwise create it unpaid without ever
  // offering the card.
  const needsCheckout = Boolean(getIntent(req.session)) && !isSettled(req.session);
  const redirectUrl =
    req.session.returnTo ||
    (needsCheckout ? '/checkout' : req.session.subscriptionDraft ? '/subscribe' : '/');
  return {
    redirectUrl,
    subscriptionDraft: req.session.subscriptionDraft || null,
    // Carried across login for the same reason as the draft: logging in
    // regenerates the session, and losing this would silently drop the plan
    // the visitor chose — and any registration code they applied.
    signupIntent: getIntent(req.session)
  };
}

function restorePostAuthState(req, postAuthState) {
  if (postAuthState.subscriptionDraft) {
    req.session.subscriptionDraft = postAuthState.subscriptionDraft;
  } else {
    delete req.session.subscriptionDraft;
  }

  if (postAuthState.signupIntent) {
    req.session[SIGNUP_INTENT_KEY] = postAuthState.signupIntent;
  } else {
    clearIntent(req.session);
  }
  delete req.session.pendingSecondFactorUserId;
  delete req.session.pendingSecondFactorMethod;
  delete req.session.secondFactorDelivery;
  delete req.session.returnTo;
}

/**
 * Apply the plan and registration code chosen on the registration form.
 *
 * The form asks for a plan, it does not grant one: `choosePlan` validates
 * against the catalogue, and a paid plan still has to reach checkout before it
 * entitles anything. A code is only *checked* here — it is spent once, at
 * /subscribe — so abandoning the form does not burn a redemption.
 */
async function settleSignupFromForm(req) {
  const candidate = String(req.body.code || '').trim();

  if (candidate) {
    const preview = await previewRegistrationCode(candidate);
    if (!preview) {
      // One message for every failure, so this form cannot be used to discover
      // which codes exist.
      return { codeError: 'That registration code is not valid.' };
    }
    // The code decides the plan, whatever the dropdown said.
    choosePlan(req.session, preview.planId);
    attachCodeGrant(req.session, candidate);
    return { codeError: null };
  }

  // No code. An explicit choice replaces whatever was chosen earlier — and
  // clears any grant attached to it, which is what stops a code for one plan
  // being carried onto another.
  if (req.body.planId && req.body.planId !== getIntent(req.session)?.planId) {
    choosePlan(req.session, req.body.planId);
  } else if (!getIntent(req.session)) {
    choosePlan(req.session, req.body.planId || DEFAULT_PLAN_ID);
  }

  return { codeError: null };
}

async function buildRegisterView(req, overrides = {}) {
  const plan = intendedPlan(req.session);
  const selectedPlanId = overrides.formValues?.planId || plan.id;
  const formValues = {
    displayName: '',
    email: normalizeEmail(req.query.email || ''),
    phone: '',
    organization: '',
    interest: 'both',
    preferredMfa: config.auth.defaultMfaMethod,
    ...(req.session?.subscriptionDraft || {}),
    ...(overrides.formValues || {}),
    // What the form offers is a *request* for a plan, validated against the
    // catalogue before it becomes one. Picking a paid plan here still leads to
    // checkout — it never grants anything on its own.
    planId: selectedPlanId,
    plan: selectedPlanId
  };
  delete formValues.password;
  delete formValues.confirmPassword;
  delete formValues.code;

  return {
    title: 'Create account',
    description: 'Create a Aegis ID account.',
    formValues,
    formErrors: overrides.formErrors || {},
    planChoices: listPublicPlans().map((choice) => ({
      ...choice,
      isSelected: choice.id === selectedPlanId
    })),
    // A code already applied at checkout should not be asked for again.
    hasCode: grantFor(req.session)?.via === 'code',
    codeError: overrides.codeError || null,
    chosenPlan: {
      id: plan.id,
      label: plan.label,
      price: describePrice(plan),
      requiresPayment: plan.requiresPayment,
      // A code or a payment has already settled this signup.
      isSettled: Boolean(grantFor(req.session)),
      wasChosen: Boolean(getIntent(req.session))
    },
    passwordlessEnrolmentEnabled: await isEnrolmentEnabled('passkey'),
    errorMessage: overrides.errorMessage || null
  };
}

function shouldCreateSubscriptionDraft(req) {
  // An organization name, or a plan deliberately chosen on the way in. The
  // second is what carries somebody from the pricing page through to
  // /subscribe without re-asking which plan they picked.
  return Boolean(String(req.body.organization || '').trim()) || Boolean(getIntent(req.session));
}

function captureReturnTo(req) {
  const returnTo = normalizeReturnTo(req.query.returnTo);
  if (returnTo) {
    req.session.returnTo = returnTo;
  }
}

function normalizeReturnTo(value = '') {
  const candidate = String(value || '').trim();
  if (!candidate || !candidate.startsWith('/') || candidate.startsWith('//')) {
    return '';
  }
  return candidate;
}

function normalizeEmail(value = '') {
  return String(value || '').trim().toLowerCase();
}

function buildVerifyView(req, user, method, overrides = {}) {
  const delivery = req.session.secondFactorDelivery || null;
  const passkeyMode = user.passkeyCount > 0 ? 'authenticate' : 'register';

  return {
    title: 'Verify sign in',
    description: 'Complete second-factor verification for Aegis ID.',
    user,
    method,
    isOtp: method === 'email' || method === 'sms',
    isPasskey: method === 'passkey',
    passkeyMode,
    delivery,
    canUseSms: Boolean(user.phone),
    errorMessage: overrides.errorMessage || null
  };
}

function buildSubscriptionDraft(input, user, plan) {
  return {
    email: user.email,
    organization: input.organization || '',
    plan: plan.id,
    interest: input.interest || 'both',
    role: input.role || '',
    notes: input.notes || ''
  };
}

function getPasskeyRequestInfo(req) {
  const host = req.get('host').split(':')[0];
  return {
    origin: `${req.protocol}://${req.get('host')}`,
    rpId: host
  };
}

module.exports = router;
