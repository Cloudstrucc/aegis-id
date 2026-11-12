const path = require('node:path');
const dotenv = require('dotenv');

const rootDir = path.resolve(__dirname, '..', '..');
dotenv.config({ path: resolveEnvFile(rootDir) });

function resolveFromRoot(value, fallback) {
  return path.resolve(rootDir, value || fallback);
}

function resolveEnvFile(baseDir) {
  const envName =
    process.env.APP_ENV ||
    process.env.DEPLOY_ENV ||
    (process.env.NODE_ENV === 'production' ? 'prod' : 'local');

  const fileNameByEnv = {
    prod: '.env',
    production: '.env',
    local: '.env.local',
    localhost: '.env.local',
    dev: '.env.dev',
    development: '.env.dev',
    qa: '.env.qa',
    test: '.env.qa'
  };

  return path.join(baseDir, fileNameByEnv[envName] || envName || '.env.local');
}

function csvList(value) {
  return (value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function tokenList(value, fallback = []) {
  const source = value === undefined || value === null || value === '' ? fallback.join(' ') : value;
  return String(source || '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function booleanFlag(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function integerValue(value, fallback) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizedOrigin(value, fallback = '') {
  const candidate = (value || fallback || '').trim();
  if (!candidate) {
    return '';
  }

  try {
    return new URL(candidate).origin;
  } catch (error) {
    return candidate.replace(/\/+$/, '');
  }
}

function didWebIdForDomain(domain) {
  const normalized = (domain || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return normalized ? `did:web:${normalized.replace(/:/g, '%3A')}` : '';
}

const defaultIosBundleIds = [
  'ca.vanguardcs.aegisid.wallet',
  'ca.vanguardcs.aegisid.wallet.dev',
  'ca.vanguardcs.aegisid.wallet.qa'
];
const configuredIosBundleIds = csvList(process.env.IOS_APP_BUNDLE_IDS);
const legacyIosBundleId = (process.env.IOS_APP_BUNDLE_ID || '').trim();
const iosBundleIds = configuredIosBundleIds.length
  ? configuredIosBundleIds
  : [...new Set([legacyIosBundleId, ...defaultIosBundleIds].filter(Boolean))];
const didWebDomain = (process.env.AEGIS_DID_WEB_DOMAIN || '').trim();
const didWebOrigin = normalizedOrigin(process.env.AEGIS_DID_WEB_ORIGIN, didWebDomain ? `https://${didWebDomain}` : '');

// Local-only test affordances. Three independent conditions must hold, so that
// no single mistake can enable this outside a developer's machine:
//   1. LOCAL_TEST_MODE is explicitly set (default off)
//   2. the build is not a production build — dev, qa and prod all run
//      NODE_ENV=production, so this alone excludes every hosted environment
//   3. the request arrives on a loopback address (checked per-request in
//      middleware, since config cannot see the request)
const localTestModeRequested = booleanFlag(process.env.LOCAL_TEST_MODE, false);
const localTestModeAllowed = localTestModeRequested && (process.env.NODE_ENV || 'development') !== 'production';

const deployEnv = process.env.APP_ENV || process.env.DEPLOY_ENV ||
  (process.env.NODE_ENV === 'production' ? 'prod' : 'local');

// Every wallet deep link this server emits has to open *this* environment's
// build. Each build registers its own URL scheme so all four can be installed
// side by side, so emitting the bare `aegisid` sent every link to the
// production build — on iOS, where a scheme is claimed exclusively, that meant
// dev and qa links opened nothing at all.
//
// Keep this table in step with `aegisEnvironment(...)` in
// `android/VanguardAegisWallet/app/build.gradle.kts` and `AEGIS_URL_SCHEME` in
// the iOS project. `WALLET_URL_SCHEME` overrides it for a deployment whose name
// is not one of the four.
const walletUrlSchemes = {
  local: 'aegisid-local',
  dev: 'aegisid-dev',
  qa: 'aegisid-qa',
  prod: 'aegisid'
};
const walletUrlScheme = (process.env.WALLET_URL_SCHEME || '').trim() ||
  walletUrlSchemes[deployEnv] || 'aegisid';

const config = {
  app: {
    name: 'Aegis ID',
    env: process.env.NODE_ENV || 'development',
    // The deployment's own name (local/dev/qa/prod), as distinct from NODE_ENV,
    // which is 'production' for dev, qa and prod alike. Surfaced so a page can
    // tell a tester which build belongs to the site they are on.
    deployEnv,
    // The URL scheme this environment's wallet build registers. Every deep link
    // the server emits must use it, or the link opens the wrong build or none.
    walletUrlScheme,
    port: Number.parseInt(process.env.PORT || '3000', 10),
    publicBaseUrl: process.env.PUBLIC_BASE_URL || process.env.APP_PUBLIC_BASE_URL || 'http://localhost:3000',
    // The address on /support. Empty is a real state and the page says so
    // rather than printing a mailbox nobody reads — but the App Store requires
    // a support URL where somebody can actually get help, so set it before
    // submitting. It is deliberately not defaulted to a guess at a domain.
    supportEmail: process.env.SUPPORT_EMAIL || '',
    // Who runs the deployment, as opposed to who buys a plan on it.
    //
    // /admin is deployment-wide: sign-in methods for everybody, the SMTP and
    // SMS transport, registration codes that grant paid plans, break-glass
    // redemption, and registers that list every wallet, domain and message on
    // the installation. On a single-customer installation the subscriber and
    // the operator are the same person. On a hosted one they are not, and
    // every subscriber could read every other subscriber's holders.
    //
    // Empty is not "everybody": admin-access-service then grandfathers the
    // one account that demonstrably set the deployment up — the owner of the
    // oldest subscription that administers an organization — and startup says
    // so. Set it explicitly and nothing is inferred.
    platformOperatorEmails: csvList(process.env.PLATFORM_OPERATOR_EMAILS).map((entry) =>
      entry.trim().toLowerCase()
    ),
    // The published listings and the privacy policy behind them. Production
    // only — the deploy script blanks all four on dev and qa, because a test
    // site offering the public App Store build sends a tester to the wrong
    // application entirely.
    appStoreUrl: process.env.APP_STORE_URL || '',
    playStoreUrl: process.env.PLAY_STORE_URL || '',
    // Falls back to the policy this application serves. Set the variable only
    // to point at a different one — a corporate policy that covers more than
    // this service. Both stores require an absolute URL in the listing itself.
    privacyPolicyUrl: process.env.PRIVACY_POLICY_URL || '/privacy',
    iosTestFlightUrl: process.env.IOS_TESTFLIGHT_PUBLIC_URL || '',
    androidTestingUrl: process.env.ANDROID_TESTING_URL || '',
    // The signature demo lives inside the Business Expenses app.
    digitalSignatureUrl: process.env.DIGITAL_SIGNATURE_APP_URL || '',
    // Requested vs allowed are kept apart so startup can warn when the flag was
    // set but refused.
    localTestModeRequested,
    localTestMode: localTestModeAllowed,
    // "Fill with test data" on the issue-credential form. Off wherever
    // NODE_ENV is production — which is dev, qa and prod alike — unless an
    // environment turns it on explicitly. It is a testing affordance, and a
    // customer administrator should never see one.
    testFixturesEnabled: booleanFlag(
      process.env.TEST_FIXTURES_ENABLED,
      (process.env.NODE_ENV || 'development') !== 'production'
    ),
    businessExpensesUrl:
      process.env.BUSINESS_EXPENSES_APP_URL ||
      (process.env.NODE_ENV === 'production'
        ? 'https://vanguard-business-expenses-65067d.azurewebsites.net'
        : 'http://localhost:4300')
  },
  billing: {
    // Card checkout is off until a payment provider is configured. Kept as a
    // derived flag rather than its own switch, so it can never be on while
    // there is nothing behind it to take a payment.
    checkoutEnabled: Boolean(process.env.STRIPE_SECRET_KEY),
    // Which Stripe mode the key selects. Read from the key itself rather than
    // from the environment name, because those two can legitimately disagree:
    // a pre-production environment shown to prospective customers wants a test
    // key so nobody can be charged. What must never happen is a test key being
    // in place *unnoticed* once real money is expected, so this is surfaced on
    // the checkout page and in the startup log instead of being inferred.
    isTestMode: /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY || ''),
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
    stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || ''
  },
  rootWallets: {
    // Blocking issuance is the whole point of root wallets, but switching it on
    // stops every organization below the minimum — including every one that
    // already exists — so it is a deliberate act per environment rather than
    // something a deploy does to a live customer. Off until an operator has
    // given their organizations time to nominate.
    enforced: booleanFlag(process.env.ROOT_WALLET_POLICY_ENFORCED, false)
  },
  paths: {
    root: rootDir,
    public: path.join(rootDir, 'public'),
    views: path.join(rootDir, 'views'),
    // The in-product guide's page configuration, as shipped with the release.
    guide: path.join(rootDir, 'config', 'guide'),
    // An operator's own guide files, read after the shipped ones and winning
    // over them. It is a separate directory rather than an edit in place
    // because `wwwroot` is replaced on every deploy: an operator who rewrote
    // the shipped files would lose their wording at the next release. Point
    // this at `/home/data/aegis-id/<env>/guide` on a hosted environment and it
    // survives. Empty means shipped text only.
    guideOverlay: (process.env.GUIDE_CONFIG_DIR || '').trim()
      ? path.resolve(rootDir, process.env.GUIDE_CONFIG_DIR.trim())
      : '',
    subscriptions: resolveFromRoot(process.env.SUBSCRIPTION_STORE_PATH, 'data/subscriptions.json'),
    users: resolveFromRoot(process.env.USER_STORE_PATH, 'data/users.json'),
    subscriberWorkspaces: resolveFromRoot(process.env.SUBSCRIBER_WORKSPACE_STORE_PATH, 'data/subscriber-workspaces.json'),
    transactions: resolveFromRoot(process.env.TRANSACTION_STORE_PATH, 'data/transactions.json'),
    issuerOrganizations: resolveFromRoot(process.env.ISSUER_ORG_STORE_PATH, 'data/issuer-organizations.json'),
    orgAdmin: resolveFromRoot(process.env.ORG_ADMIN_STORE_PATH, 'data/org-admin.json'),
    orgAdminEvents: resolveFromRoot(process.env.ORG_ADMIN_EVENT_STORE_PATH, 'data/org-admin-events.json'),
    credentialImports: resolveFromRoot(process.env.CREDENTIAL_IMPORT_STORE_PATH, 'data/credential-imports.json'),
    connectedApps: resolveFromRoot(process.env.CONNECTED_APP_STORE_PATH, 'data/connected-apps.json'),
    connectedAppLogs: resolveFromRoot(process.env.CONNECTED_APP_LOG_STORE_PATH, 'data/connected-app-logs.json'),
    connectedAppOAuthCodes: resolveFromRoot(process.env.CONNECTED_APP_OAUTH_CODE_STORE_PATH, 'data/connected-app-oauth-codes.json'),
    connectedAppSigningKeys: resolveFromRoot(process.env.CONNECTED_APP_SIGNING_KEY_STORE_PATH, 'data/connected-app-signing-keys.json'),
    connectedAppUpstreamStates: resolveFromRoot(process.env.CONNECTED_APP_UPSTREAM_STATE_STORE_PATH, 'data/connected-app-upstream-states.json'),
    // Authentication adapters (SAML / Kerberos / CBA and future protocols) and
    // the short-lived state they issue during an authorization. New stores, so
    // they must be added to scripts/deploy-azure-webapp.sh and set as app
    // settings on hosted environments or the next deploy wipes them.
    authAdapters: resolveFromRoot(process.env.AUTH_ADAPTER_STORE_PATH, 'data/auth-adapters.json'),
    authAdapterStates: resolveFromRoot(process.env.AUTH_ADAPTER_STATE_STORE_PATH, 'data/auth-adapter-states.json'),
    oidcWalletSessions: resolveFromRoot(process.env.OIDC_WALLET_SESSION_STORE_PATH, 'data/oidc-wallet-sessions.json'),
    oidcCodes: resolveFromRoot(process.env.OIDC_CODE_STORE_PATH, 'data/oidc-codes.json'),
    oidcWalletSignIns: resolveFromRoot(
      process.env.OIDC_WALLET_SIGNIN_STORE_PATH,
      'data/oidc-wallet-signins.json'
    ),
    walletChallenges: resolveFromRoot(process.env.WALLET_CHALLENGE_STORE_PATH, 'data/wallet-challenges.json'),
    walletPasskeys: resolveFromRoot(process.env.WALLET_PASSKEY_STORE_PATH, 'data/wallet-passkeys.json'),
    audit: resolveFromRoot(process.env.AUDIT_STORE_PATH, 'data/audit-events.json'),
    wallets: resolveFromRoot(process.env.WALLET_STORE_PATH, 'data/wallets.json'),
    walletContactChallenges: resolveFromRoot(
      process.env.WALLET_CONTACT_CHALLENGE_STORE_PATH,
      'data/wallet-contact-challenges.json'
    ),
    walletRecoveryCodes: resolveFromRoot(
      process.env.WALLET_RECOVERY_CODE_STORE_PATH,
      'data/wallet-recovery-codes.json'
    ),
    walletRecoveryRequests: resolveFromRoot(
      process.env.WALLET_RECOVERY_REQUEST_STORE_PATH,
      'data/wallet-recovery-requests.json'
    ),
    notificationSettings: resolveFromRoot(
      process.env.NOTIFICATION_SETTINGS_STORE_PATH,
      'data/notification-settings.json'
    ),
    notificationLog: resolveFromRoot(
      process.env.NOTIFICATION_LOG_STORE_PATH,
      'data/notification-log.json'
    ),
    passwordResets: resolveFromRoot(
      process.env.PASSWORD_RESET_STORE_PATH,
      'data/password-resets.json'
    ),
    signInMethods: resolveFromRoot(
      process.env.SIGN_IN_METHOD_STORE_PATH,
      'data/sign-in-methods.json'
    ),
    accountRecoveryCodes: resolveFromRoot(
      process.env.ACCOUNT_RECOVERY_CODE_STORE_PATH,
      'data/account-recovery-codes.json'
    ),
    emailVerifications: resolveFromRoot(
      process.env.EMAIL_VERIFICATION_STORE_PATH,
      'data/email-verifications.json'
    ),
    rootWallets: resolveFromRoot(process.env.ROOT_WALLET_STORE_PATH, 'data/root-wallets.json'),
    breakGlassCodes: resolveFromRoot(process.env.BREAK_GLASS_STORE_PATH, 'data/break-glass-codes.json'),
    organizationIdentities: resolveFromRoot(
      process.env.ORGANIZATION_IDENTITY_STORE_PATH,
      'data/organization-identities.json'
    ),
    checkoutSessions: resolveFromRoot(
      process.env.CHECKOUT_SESSION_STORE_PATH,
      'data/checkout-sessions.json'
    ),
    registrationCodes: resolveFromRoot(
      process.env.REGISTRATION_CODE_STORE_PATH,
      'data/registration-codes.json'
    ),
    accountReenrolmentGrants: resolveFromRoot(
      process.env.ACCOUNT_REENROLMENT_STORE_PATH,
      'data/account-reenrolment-grants.json'
    ),
    approverRecoveryRequests: resolveFromRoot(
      process.env.APPROVER_RECOVERY_STORE_PATH,
      'data/approver-recovery-requests.json'
    ),
    // Where the filesystem mail transport drops messages during local
    // development. Outside the repo's data directory because it is not state.
    mailDrop: resolveFromRoot(process.env.MAIL_DROP_PATH, 'artifacts/mail'),
    // The rendered HTML part, beside the drop rather than inside it: several
    // things treat the drop as exactly one file per message — the delivery
    // tests count its entries and the end-to-end harness reads them all — so
    // a second file per message belongs somewhere else.
    //
    // Derived from the drop rather than given its own variable. It only
    // exists under the filesystem transport, which is a localhost
    // affordance, so a hosted app setting for it would be one more thing the
    // deploy script has to forward and nothing would ever read.
    mailHtmlDrop: `${resolveFromRoot(process.env.MAIL_DROP_PATH, 'artifacts/mail')}-html`
  },
  auth: {
    sessionSecret: process.env.SESSION_SECRET || 'dev-change-this-session-secret',
    defaultMfaMethod: process.env.DEFAULT_MFA_METHOD || 'email',
    passkeyRpName: process.env.PASSKEY_RP_NAME || 'Aegis ID',
    passkeyRpId: process.env.PASSKEY_RP_ID || '',
    passkeyOrigin: process.env.PASSKEY_ORIGIN || '',
    // Pin wallet approval on for this deployment, whatever is saved in the
    // sign-in-methods store. Sign-in methods are otherwise runtime state on
    // /home, so this is how an environment guarantees wallet sign-in is on
    // (and stays on across deploys) without editing that store by hand.
    walletSignInForceEnabled: booleanFlag(process.env.WALLET_SIGNIN_FORCE_ENABLED, false)
  },
  mobileApps: {
    iosTeamId: process.env.IOS_APP_TEAM_ID || 'GL46AP73ZQ',
    iosBundleId: legacyIosBundleId || iosBundleIds[0] || defaultIosBundleIds[0],
    iosBundleIds,
    androidPackageName: process.env.ANDROID_APP_PACKAGE_NAME || 'ca.vanguardcs.aegisid.wallet',
    androidSha256CertFingerprints: (process.env.ANDROID_SHA256_CERT_FINGERPRINTS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  },
  verifiedId: {
    mode: process.env.VID_MODE || 'mock',
    tenantId: process.env.AZURE_TENANT_ID || '',
    clientId: process.env.AZURE_CLIENT_ID || '',
    clientSecret: process.env.AZURE_CLIENT_SECRET || '',
    scope: '3db474b9-6a0c-4840-96ac-1fceb342124f/.default',
    apiBaseUrl: 'https://verifiedid.did.msidentity.com/v1.0/verifiableCredentials',
    clientName: process.env.VID_CLIENT_NAME || 'Aegis ID',
    authorityDid: process.env.VID_AUTHORITY_DID || '',
    manifestUrl: process.env.VID_MANIFEST_URL || '',
    credentialType: process.env.VID_CREDENTIAL_TYPE || 'VanguardEmployeeCredential',
    callbackApiKey: process.env.VID_CALLBACK_API_KEY || ''
  },
  // Serving the platform from an organization's own hostname
  // (docs/plans/custom-domains-and-branding.md). `none` hides the feature;
  // `manual` activates a hostname once its CNAME points here and leaves the
  // App Service binding and certificate to the operator; `azure` (phase D)
  // provisions both.
  // Email transport from the environment, so a deployment can send mail
  // without an admin typing SMTP settings into /admin/notifications. When a
  // host and from-address are set here, they take precedence over the stored
  // settings and turn email delivery on — that is how dev, qa and prod are
  // guaranteed to send. The password is a secret set as an app setting, never
  // committed. Leave SMTP_HOST empty to keep the runtime-configured behaviour.
  notifications: {
    email: {
      host: (process.env.SMTP_HOST || '').trim(),
      port: integerValue(process.env.SMTP_PORT, 587),
      secure: booleanFlag(process.env.SMTP_SECURE, false),
      requireTls: booleanFlag(process.env.SMTP_REQUIRE_TLS, true),
      username: process.env.SMTP_USERNAME || '',
      password: process.env.SMTP_PASSWORD || '',
      fromAddress: (process.env.SMTP_FROM_ADDRESS || '').trim(),
      fromName: process.env.SMTP_FROM_NAME || 'Vanguard Aegis ID'
    },
    // Microsoft Graph, app-only. Preferred over SMTP for Microsoft 365 and
    // checked first, because it needs no licence on the sending mailbox, no
    // password anywhere, and Microsoft is retiring SMTP AUTH client
    // submission. The application is granted Mail.Send as an *application*
    // permission and then fenced to one mailbox with an
    // ApplicationAccessPolicy, so the secret below cannot send as anybody
    // else even if it leaks.
    //
    // The from-address falls back to SMTP_FROM_ADDRESS so an environment that
    // already names its sender does not have to name it twice.
    graph: {
      tenantId: (process.env.GRAPH_MAIL_TENANT_ID || '').trim(),
      clientId: (process.env.GRAPH_MAIL_CLIENT_ID || '').trim(),
      clientSecret: process.env.GRAPH_MAIL_CLIENT_SECRET || '',
      fromAddress: (
        process.env.GRAPH_MAIL_FROM_ADDRESS || process.env.SMTP_FROM_ADDRESS || ''
      ).trim(),
      fromName:
        process.env.GRAPH_MAIL_FROM_NAME || process.env.SMTP_FROM_NAME || 'Vanguard Aegis ID'
    }
  },
  // The repository whose releases the in-product release notes page reads.
  // A token is optional and only raises GitHub's rate limit — the repository
  // is public, so the page works without one.
  releases: {
    repo: (process.env.RELEASES_REPO || 'Cloudstrucc/aegis-id').trim(),
    token: process.env.GITHUB_TOKEN || '',
    cacheSeconds: integerValue(process.env.RELEASES_CACHE_SECONDS, 900)
  },

  hosting: {
    provider: (process.env.CUSTOM_HOSTING_PROVIDER || 'none').trim().toLowerCase(),
    // Which App Service the `azure` provider binds hostnames to. On the host
    // itself App Service sets WEBSITE_SITE_NAME and WEBSITE_RESOURCE_GROUP, so
    // a deployment usually needs to set only the subscription id; the deploy
    // script's AZURE_* values are the fallback for running the calls locally.
    azure: {
      subscriptionId: process.env.HOSTING_AZURE_SUBSCRIPTION_ID || process.env.AZURE_SUBSCRIPTION_ID || '',
      resourceGroup: process.env.WEBSITE_RESOURCE_GROUP || process.env.AZURE_RESOURCE_GROUP || '',
      siteName: process.env.WEBSITE_SITE_NAME || process.env.AZURE_WEBAPP_NAME || ''
    }
  },
  didWeb: {
    enabled: booleanFlag(process.env.AEGIS_DID_WEB_ENABLED, false),
    domain: didWebDomain,
    origin: didWebOrigin,
    did: process.env.AEGIS_DID_WEB_ID || didWebIdForDomain(didWebDomain),
    didDocumentUrl:
      process.env.AEGIS_DID_WEB_DID_DOCUMENT_URL ||
      (didWebOrigin ? `${didWebOrigin}/.well-known/did.json` : ''),
    configurationUrl:
      process.env.AEGIS_DID_WEB_CONFIGURATION_URL ||
      (didWebOrigin ? `${didWebOrigin}/.well-known/did-configuration.json` : ''),
    keyName: process.env.AEGIS_DID_WEB_KEY_NAME || 'aegis-did-web-signing',
    keyAlgorithm: process.env.AEGIS_DID_WEB_KEY_ALG || 'ES256',
    keyCurve: process.env.AEGIS_DID_WEB_KEY_CURVE || 'P-256',
    keyVaultUrl: process.env.AEGIS_DID_WEB_KEYVAULT_URL || '',
    keyVaultKeyId: process.env.AEGIS_DID_WEB_KEYVAULT_KEY_ID || '',
    cacheTtlSeconds: integerValue(process.env.AEGIS_DID_WEB_CACHE_TTL_SECONDS, 300),
    credentialTtlDays: integerValue(process.env.AEGIS_DID_WEB_CREDENTIAL_TTL_DAYS, 365)
  },
  connectedApps: {
    upstreamIdp: {
      mode: process.env.CONNECTED_APP_UPSTREAM_IDP_MODE || 'local',
      entra: {
        tenantId: process.env.CONNECTED_APP_UPSTREAM_ENTRA_TENANT_ID || '',
        clientId: process.env.CONNECTED_APP_UPSTREAM_ENTRA_CLIENT_ID || '',
        clientSecret: process.env.CONNECTED_APP_UPSTREAM_ENTRA_CLIENT_SECRET || '',
        redirectUri: process.env.CONNECTED_APP_UPSTREAM_ENTRA_REDIRECT_URI || '',
        scopes: tokenList(process.env.CONNECTED_APP_UPSTREAM_ENTRA_SCOPES, ['openid', 'profile', 'email']),
        issuer: process.env.CONNECTED_APP_UPSTREAM_ENTRA_ISSUER || '',
        authorizationEndpoint: process.env.CONNECTED_APP_UPSTREAM_ENTRA_AUTHORIZATION_ENDPOINT || '',
        tokenEndpoint: process.env.CONNECTED_APP_UPSTREAM_ENTRA_TOKEN_ENDPOINT || '',
        jwksUri: process.env.CONNECTED_APP_UPSTREAM_ENTRA_JWKS_URI || ''
      }
    }
  },
  authAdapters: {
    // The adapter framework (SAML 2.0, Kerberos/SPNEGO, certificate/CBA, and the
    // provider presets built on them). On by default off-prod so pilots and the
    // local suite exercise it; off in dev/qa/prod until an operator turns it on,
    // because it changes how people can authenticate into connected apps.
    enabled: booleanFlag(
      process.env.ADAPTER_FRAMEWORK_ENABLED,
      (process.env.NODE_ENV || 'development') !== 'production'
    )
  },
  aries: {
    // 'product' (default) issues self-contained aegisid:// org invites with no
    // ACA-Py dependency. 'aries-lab' uses DIDComm out-of-band invitations and
    // requires the Aries lab to be running.
    orgInvitationMode: process.env.ARIES_ORG_INVITATION_MODE || 'product',
    holderAdminUrl: process.env.ARIES_HOLDER_ADMIN_URL || 'http://localhost:6011',
    issuerAdminUrl: process.env.ARIES_ISSUER_ADMIN_URL || 'http://localhost:4011',
    verifierAdminUrl: process.env.ARIES_VERIFIER_ADMIN_URL || 'http://localhost:5011',
    mediatorAdminUrl: process.env.ARIES_MEDIATOR_ADMIN_URL || 'http://localhost:3011',
    holderAdminApiKey: process.env.ARIES_HOLDER_ADMIN_API_KEY || process.env.ARIES_ADMIN_API_KEY || '',
    issuerAdminApiKey: process.env.ARIES_ISSUER_ADMIN_API_KEY || process.env.ARIES_ADMIN_API_KEY || '',
    verifierAdminApiKey: process.env.ARIES_VERIFIER_ADMIN_API_KEY || process.env.ARIES_ADMIN_API_KEY || '',
    mediatorAdminApiKey: process.env.ARIES_MEDIATOR_ADMIN_API_KEY || process.env.ARIES_ADMIN_API_KEY || ''
  },
  oidcWalletDemo: {
    mode: process.env.OIDC_WALLET_DEMO_MODE || 'mock',
    issuer: process.env.OIDC_WALLET_ISSUER || 'https://mock-idp.vanguardcs.local',
    publicBaseUrl: process.env.OIDC_WALLET_PUBLIC_BASE_URL || '',
    authorizationEndpoint:
      process.env.OIDC_WALLET_AUTHORIZATION_ENDPOINT || '/demo/oidc-wallet/mock-authorize',
    clientId: process.env.OIDC_WALLET_CLIENT_ID || 'vanguard-aegis-wallet-gated-app',
    scope: process.env.OIDC_WALLET_SCOPE || 'openid profile email',
    redirectPath: '/demo/oidc-wallet/callback',
    sessionTtlSeconds: Number.parseInt(process.env.OIDC_WALLET_SESSION_TTL_SECONDS || '900', 10)
  },
  evidenceLedger: {
    // Feature A — tamper-evident evidence ledger. Chaining is on by default
    // (cheap, no external deps); signing/anchoring default off locally.
    chainingEnabled: booleanFlag(process.env.AUDIT_CHAIN_ENABLED, true),
    signingEnabled: booleanFlag(process.env.AUDIT_SIGNING_ENABLED, false),
    signingMode: process.env.AUDIT_SIGNING_MODE || 'local',
    signingKeyVaultKeyId: process.env.AUDIT_SIGNING_KEYVAULT_KEY_ID || '',
    signingKeyPath: resolveFromRoot(process.env.AUDIT_SIGNING_LOCAL_KEY_PATH, 'data/keys/audit-signing-dev.json'),
    anchorMode: process.env.AUDIT_ANCHOR_MODE || 'none',
    anchorContainer: process.env.AUDIT_ANCHOR_CONTAINER || '',
    anchorDir: resolveFromRoot(process.env.AUDIT_ANCHOR_DIR, 'data/audit-heads'),
    anchorIntervalSeconds: integerValue(process.env.AUDIT_ANCHOR_INTERVAL_SECONDS, 3600)
  },
  assurance: {
    // A7: how a credential's assurance level is decided when the issuer does not
    // set one explicitly. 'derive' infers it from the credential's assurance
    // claim (hardware/YubiKey/passkey => high); 'explicit' uses the supplied
    // value only. Tier-1 wallet recovery suspends whatever lands on 'high'.
    mode: process.env.CREDENTIAL_ASSURANCE_MODE || 'derive',
    // Claim values that count as high assurance, matched case-insensitively.
    highSignals: tokenList(process.env.CREDENTIAL_ASSURANCE_HIGH_SIGNALS, [
      'fido2',
      'yubikey',
      'hardware',
      'passkey',
      'webauthn',
      'high'
    ]),
    // Roles whose credentials default to high assurance.
    highRolePattern: process.env.CREDENTIAL_ASSURANCE_HIGH_ROLE_PATTERN || 'admin',
    defaultLevel: process.env.CREDENTIAL_ASSURANCE_DEFAULT || 'medium'
  },
  ledger: {
    // Features B/C/D — Indy ledger-profile registry + did:indy / TAA settings.
    network: process.env.LEDGER_NETWORK || 'none',
    genesisUrl: process.env.LEDGER_GENESIS_URL || '',
    taaAccept: process.env.LEDGER_TAA_ACCEPT || '',
    taaMechanism: process.env.LEDGER_TAA_MECHANISM || 'service_agreement',
    taaTextSha256: process.env.LEDGER_TAA_TEXT_SHA256 || '',
    endorserDid: process.env.LEDGER_ENDORSER_DID || '',
    tailsServerBaseUrl: process.env.TAILS_SERVER_BASE_URL || '',
    issuerDidMethod: process.env.AEGIS_ISSUER_DID_METHOD || 'web',
    indyDidNamespace: process.env.AEGIS_INDY_DID_NAMESPACE || '',
    issuerWalletDbUrl: process.env.ISSUER_WALLET_DB_URL || ''
  }
};

module.exports = config;
