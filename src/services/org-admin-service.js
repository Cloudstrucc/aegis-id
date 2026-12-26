const crypto = require('node:crypto');
const QRCode = require('qrcode');

const config = require('../config');
const { baseUrlForWorkspace } = require('./site-context-service');
const FileJsonStore = require('./file-json-store');
const { listAllWorkspaces, revokeWorkspaceMemberRole, setWorkspaceMemberRole } = require('./platform-service');
const { assertBinding } = require('./wallet-registry-service');
const { assertCanIssueCredential } = require('./plan-service');
const { parseWalletId } = require('./wallet-id');
const { listRecoveryRequestsForOrg } = require('./wallet-recovery-service');

const stateStore = new FileJsonStore(config.paths.orgAdmin, []);
const eventStore = new FileJsonStore(config.paths.orgAdminEvents, []);

const PALETTES = [
  {
    id: 'vanguard',
    name: 'Vanguard Default',
    primaryColor: '#0f4fa8',
    accentColor: '#149566',
    backgroundColor: '#f3f8fc',
    textColor: '#132033'
  },
  {
    id: 'federal-blue',
    name: 'Federal Blue',
    primaryColor: '#14345c',
    accentColor: '#2d9cdb',
    backgroundColor: '#f5f8fb',
    textColor: '#111827'
  },
  {
    id: 'secure-green',
    name: 'Secure Green',
    primaryColor: '#0f5f4d',
    accentColor: '#28a77a',
    backgroundColor: '#f3fbf8',
    textColor: '#17221f'
  },
  {
    id: 'executive-slate',
    name: 'Executive Slate',
    primaryColor: '#263445',
    accentColor: '#5f8fb8',
    backgroundColor: '#f6f8fb',
    textColor: '#151c24'
  },
  {
    id: 'civic-gold',
    name: 'Civic Gold',
    primaryColor: '#24324c',
    accentColor: '#c58b2a',
    backgroundColor: '#fbf8f1',
    textColor: '#1c2230'
  }
];

const DEFAULT_CLAIMS = [
  { key: 'employeeId', label: 'Employee ID', type: 'text', required: true, defaultValue: 'VCS-10027' },
  { key: 'displayName', label: 'Display name', type: 'text', required: true, defaultValue: 'Vanguard Team Member' },
  { key: 'email', label: 'Email', type: 'email', required: true, defaultValue: 'identity@vanguardcs.ca' },
  { key: 'department', label: 'Department', type: 'text', required: true, defaultValue: 'Cloud Services' },
  { key: 'employmentStatus', label: 'Employment status', type: 'text', required: true, defaultValue: 'active' },
  {
    key: 'assuranceLevel',
    label: 'Assurance level',
    type: 'select',
    required: true,
    defaultValue: 'FIDO2_YUBIKEY',
    // How the holder proves themselves. Presented as a choice so the issuer
    // states it deliberately rather than inheriting a value that claims hardware
    // backing. Hardware and passkey count as high assurance, which is what a
    // self-service wallet recovery suspends until an organization re-attests.
    options: [
      { value: 'FIDO2_YUBIKEY', label: 'Hardware security key (YubiKey / FIDO2)' },
      { value: 'PASSKEY', label: 'Passkey (device biometric)' },
      { value: 'PASSWORD', label: 'Password only' }
    ]
  }
];

// Seeded into every new workspace.
//
// "Organization admin" is here rather than only in ROLE_TEMPLATES because a
// fresh organization previously had no assignable administrator role at all:
// the only admin-sounding option was "Admin Eligible", which grants nomination
// eligibility and nothing else, so an administrator assigned it stayed an
// employee. Its privilegeIds are left empty on purpose — normalizePrivilegeIds
// unions ADMIN_BASE_PRIVILEGES in for any adminRole, and that constant is
// declared further down this file.
const DEFAULT_ROLES = [
  {
    id: 'role-org-admin',
    name: 'Organization admin',
    description:
      'Administers this organization: people, roles, claims, branding, adapters, wallets and its domain. Grants nothing outside this organization.',
    adminRole: true,
    privilegeIds: []
  },
  {
    id: 'role-employee',
    name: 'Employee',
    description: 'Standard employee credential holder.',
    adminRole: false,
    privilegeIds: ['workspace.view', 'credentials.view.own', 'claims.view.own', 'ledger.view.own']
  },
  {
    id: 'role-contractor',
    name: 'Contractor',
    description: 'External contributor with portable proof of engagement.',
    adminRole: false,
    privilegeIds: ['workspace.view', 'credentials.view.own', 'claims.view.own', 'ledger.view.own']
  },
  {
    // Renamed from "Admin Eligible", which read as the administrator role and
    // was the likeliest thing an admin would pick. It confers no access.
    id: 'role-admin-eligible',
    name: 'Co-admin nominee',
    description:
      'May be nominated for co-administration through the dual wallet challenge. Grants no administrative access on its own.',
    adminRole: false,
    privilegeIds: [
      'workspace.view',
      'credentials.view.own',
      'claims.view.own',
      'ledger.view.own',
      'admin.nomination.eligible'
    ]
  }
];

/** The seeded role that actually administers an organization. */
const ORG_ADMIN_ROLE_ID = 'role-org-admin';

const PRIVILEGE_GROUPS = [
  {
    id: 'workspace',
    name: 'Workspace',
    description: 'Baseline access to the selected organization workspace.',
    privileges: [
      {
        id: 'workspace.view',
        name: 'View workspace',
        description: 'Open the org workspace, dashboard guidance, and non-sensitive org context.'
      },
      {
        id: 'org.profile.view',
        name: 'View org profile',
        description: 'See organization name, branding, divisions, and public wallet profile details.'
      }
    ]
  },
  {
    id: 'people',
    name: 'People and credentials',
    description: 'Controls who can inspect, invite, update, and revoke credential holders.',
    privileges: [
      {
        id: 'people.view',
        name: 'View people directory',
        description: 'See all credential holders and invitation status for the org.'
      },
      {
        id: 'credentials.view.own',
        name: 'View own credential',
        description: 'See only the holder credential, roles, claims, and wallet events for this user.'
      },
      {
        id: 'credentials.view.all',
        name: 'View all credentials',
        description: 'Open credential profile and transaction details for all holders.'
      },
      {
        id: 'credentials.issue',
        name: 'Issue credentials',
        description: 'Invite employees, contractors, or admins and generate wallet QR links.'
      },
      {
        id: 'credentials.update',
        name: 'Update credentials',
        description: 'Edit holder profile fields, role assignments, consent request scope, and expiry.'
      },
      {
        id: 'wallet.recovery.approve',
        name: 'Approve wallet recovery',
        description:
          'Confirm a holder\'s identity in person and restore their wallet on a new device. Deliberately separate from issuing credentials so it can be granted and audited on its own.'
      },
      {
        id: 'credentials.revoke',
        name: 'Revoke credentials',
        description: 'Disable an issued credential and preserve the audit record.'
      }
    ]
  },
  {
    id: 'configuration',
    name: 'Claims and roles',
    description: 'Defines what credentials contain and what a role is allowed to do.',
    privileges: [
      {
        id: 'roles.view',
        name: 'View roles',
        description: 'Read the role catalog and understand what each role permits.'
      },
      {
        id: 'roles.manage',
        name: 'Manage roles',
        description: 'Create, edit, revoke, and classify roles as admin or non-admin.'
      },
      {
        id: 'roles.assign',
        name: 'Assign roles',
        description: 'Apply one or more roles to a credential holder.'
      },
      {
        id: 'claims.view.own',
        name: 'View own claims',
        description: 'See the claims shared with this organization by the holder.'
      },
      {
        id: 'claims.view.all',
        name: 'View all claims',
        description: 'Inspect credential claims across the organization.'
      },
      {
        id: 'claims.manage',
        name: 'Manage claims',
        description: 'Create, edit, and revoke claim definitions used in credentials.'
      },
      {
        id: 'claims.request',
        name: 'Request claim consent',
        description: 'Ask holders to share additional or updated claims by wallet challenge.'
      }
    ]
  },
  {
    id: 'organization',
    name: 'Org structure and branding',
    description: 'Controls divisions, wallet visual context, and issuer configuration.',
    privileges: [
      {
        id: 'orgchart.view',
        name: 'View org chart',
        description: 'See sub-organizations, divisions, inherited roles, and requested claims.'
      },
      {
        id: 'orgchart.manage',
        name: 'Manage org chart',
        description: 'Create or remove divisions and assign default roles or claims.'
      },
      {
        id: 'branding.view',
        name: 'View branding',
        description: 'Preview the palette and logo shown in the mobile wallet.'
      },
      {
        id: 'branding.manage',
        name: 'Manage branding',
        description: 'Update the logo and color palette used in the org wallet context.'
      }
    ]
  },
  {
    id: 'integrations',
    name: 'Integrations and assurance',
    description: 'Platform setup, issuer invitations, and high-assurance admin operations.',
    privileges: [
      {
        id: 'integrations.view',
        name: 'View integrations',
        description: 'See configured Verified ID, YubiKey, OIDC, SAML, Keycloak, and Okta state.'
      },
      {
        id: 'integrations.manage',
        name: 'Manage integrations',
        description: 'Open setup wizards, test providers, and create org issuer invitations.'
      },
      {
        id: 'connectedApps.view',
        name: 'View connected apps',
        description: 'See relying-party app registrations, protocol settings, and non-secret configuration.'
      },
      {
        id: 'connectedApps.manage',
        name: 'Manage connected apps',
        description: 'Create, edit, disable, and configure relying-party applications that trust Aegis ID.'
      },
      {
        id: 'connectedApps.credentials.manage',
        name: 'Manage connected app credentials',
        description: 'Generate client secrets, import certificates, and rotate application credentials.'
      },
      {
        id: 'connectedApps.logs.view',
        name: 'View connected app logs',
        description: 'Review authentication, API, and wallet challenge events for relying-party applications.'
      },
      {
        id: 'connectedApps.logs.export',
        name: 'Export connected app logs',
        description: 'Export connected app authentication, API, and wallet challenge evidence as CSV.'
      },
      {
        id: 'admin.nomination.eligible',
        name: 'Admin nomination eligible',
        description: 'Marks a holder as eligible for co-admin promotion after wallet challenges.'
      },
      {
        id: 'admin.assurance.manage',
        name: 'Manage admin assurance',
        description: 'Submit or review administrator identity assurance requirements.'
      }
    ]
  },
  {
    id: 'ledger',
    name: 'Ledger and audit',
    description: 'Evidence for wallet challenges, decisions, promotions, and revocations.',
    privileges: [
      {
        id: 'ledger.view.own',
        name: 'View own ledger',
        description: 'See wallet challenge evidence associated with this holder.'
      },
      {
        id: 'ledger.view.org',
        name: 'View org ledger',
        description: 'See wallet challenge evidence for the organization.'
      },
      {
        id: 'ledger.export',
        name: 'Export ledger',
        description: 'Prepare evidence packages for audit, legal, or management review.'
      }
    ]
  }
];

const ALL_PRIVILEGE_IDS = PRIVILEGE_GROUPS.flatMap((group) => group.privileges.map((privilege) => privilege.id));
const HOLDER_BASE_PRIVILEGES = ['workspace.view', 'org.profile.view', 'credentials.view.own', 'claims.view.own', 'ledger.view.own'];
const ADMIN_BASE_PRIVILEGES = ALL_PRIVILEGE_IDS;

const ROLE_TEMPLATES = [
  {
    id: 'employee',
    name: 'Employee holder',
    description: 'Baseline holder access to their own credential, claims, and wallet ledger.',
    adminRole: false,
    privilegeIds: ['workspace.view', 'org.profile.view', 'credentials.view.own', 'claims.view.own', 'ledger.view.own']
  },
  {
    id: 'manager',
    name: 'Department manager',
    description: 'View people, org structure, and org ledger without changing credentials.',
    adminRole: false,
    privilegeIds: [
      'workspace.view',
      'org.profile.view',
      'people.view',
      'credentials.view.own',
      'credentials.view.all',
      'claims.view.own',
      'claims.view.all',
      'orgchart.view',
      'ledger.view.own',
      'ledger.view.org'
    ]
  },
  {
    id: 'issuer',
    name: 'Credential issuer',
    description: 'Invite and update holders, request consent, and view ledger evidence.',
    adminRole: false,
    privilegeIds: [
      'workspace.view',
      'org.profile.view',
      'people.view',
      'credentials.view.own',
      'credentials.view.all',
      'credentials.issue',
      'credentials.update',
      'roles.view',
      'roles.assign',
      'claims.view.own',
      'claims.view.all',
      'claims.request',
      'orgchart.view',
      'ledger.view.own',
      'ledger.view.org'
    ]
  },
  {
    id: 'auditor',
    name: 'Auditor',
    description: 'Read-only view of people, configuration, and audit evidence.',
    adminRole: false,
    privilegeIds: [
      'workspace.view',
      'org.profile.view',
      'people.view',
      'credentials.view.own',
      'credentials.view.all',
      'roles.view',
      'claims.view.own',
      'claims.view.all',
      'orgchart.view',
      'branding.view',
      'integrations.view',
      'ledger.view.own',
      'ledger.view.org',
      'ledger.export'
    ]
  },
  {
    id: 'admin',
    name: 'Organization admin',
    description: 'Full administrator role. Use sparingly and require wallet challenge approval.',
    adminRole: true,
    privilegeIds: ADMIN_BASE_PRIVILEGES
  }
];

const DEFAULT_INVITE_TTL_DAYS = 7;
const MAX_INVITE_TTL_DAYS = 365;
const DEFAULT_LEDGER_RETENTION_DAYS = 365;
const MAX_LEDGER_RETENTION_DAYS = 3650;
const DEFAULT_ADMIN_REVALIDATION_MONTHS = 6;
const MAX_ADMIN_REVALIDATION_MONTHS = 36;

const PERSON_TYPES = [
  { id: 'employee', name: 'Employee' },
  { id: 'contractor', name: 'Contractor' },
  { id: 'administrator', name: 'Administrator' }
];

async function getOrgAdminView(workspace, subscription, query = {}, options = {}) {
  const state = await getOrCreateState(workspace);
  const events = await listEvents(workspace.id);
  const allCredentials = await Promise.all(
    state.credentials.map((credential) => decorateCredential(credential, state, events, workspace, options))
  );
  const viewer = buildViewerAccess(workspace, subscription, state);
  const credentials = viewer.canViewAllCredentials
    ? allCredentials
    : allCredentials.filter((credential) => normalizeEmail(credential.holderEmail) === viewer.email);
  const activeCount = credentials.filter((credential) => credential.status === 'active').length;
  const invitedCount = credentials.filter((credential) => credential.status === 'invited').length;
  const revokedCount = credentials.filter((credential) => credential.status === 'revoked').length;
  const coAdminCount = credentials.filter((credential) => credential.coAdminStatus === 'approved').length;
  const adminProfile = buildAdminProfile(workspace, subscription, state);
  // The administrator now holds a real credential of their own, issued when
  // their wallet connected. People lists *people*, so it stays one row: the
  // administrator's, carrying what their wallet holds. Without this the owner
  // appeared twice under the same address — once as the profile and once as the
  // credential — which reads as two accounts.
  attachOwnCredential(adminProfile, credentials);
  const peopleTable = buildPeopleTable(credentials, query, viewer.canSeeAdminProfile ? adminProfile : null, state);
  const orgChartNodes = buildOrgChartNodes(state, credentials);
  const orgChartData = buildOrgChartData(state, orgChartNodes, credentials);

  return {
    ...state,
    palettes: PALETTES.map((palette) => ({
      ...palette,
      selected: state.branding.paletteId === palette.id
    })),
    customPaletteSelected: state.branding.paletteId === 'custom',
    // The four palette colours as one list, so the form renders one editor
    // four times rather than four hand-written pairs of markup that drift.
    brandColorFields: BRAND_COLOR_FIELDS.map((field) => ({
      ...field,
      value: state.branding[field.key] || '#000000'
    })),
    // Records written before the control existed have no scales.
    brandLogoScales: LOGO_PLACES.map((place) => ({
      place,
      name: `logoScale_${place}`,
      inputId: `logoScale-${place}`,
      label: { panel: 'Panel', chip: 'Sidebar', switcher: 'Switcher' }[place],
      size: { panel: 40, chip: 28, switcher: 22 }[place],
      value: readLogoScale(state.branding, place)
    })),
    roles: state.roles.map((role) => decorateRole(role)),
    privilegeGroups: buildPrivilegeGroups(),
    roleTemplates: ROLE_TEMPLATES.map(decorateRoleTemplate),
    credentials,
    allCredentialCount: allCredentials.length,
    peopleTable,
    personTypes: PERSON_TYPES,
    orgUnitOptions: buildOrgUnitOptions(state),
    orgChartNodes,
    orgChartLevels: buildOrgChartLevels(state),
    orgChartData,
    orgChartStats: buildOrgChartStats(state, orgChartNodes, credentials),
    orgPolicy: decorateOrgPolicy(state.policy),
    claimConsentOptions: state.claimDefinitions.map((claim) => ({
      ...claim,
      checked: Boolean(claim.required)
    })),
    activeCount,
    invitedCount,
    revokedCount,
    coAdminCount,
    adminProfile,
    isAdmin: viewer.canAdminister,
    isWorkspaceAdmin: viewer.isWorkspaceAdmin,
    viewer,
    canViewPeople: viewer.canViewPeople,
    canManagePeople: viewer.canManagePeople,
    canManageCredentials: viewer.canManageCredentials,
    canViewRoles: viewer.canViewRoles,
    canManageRoles: viewer.canManageRoles,
    canApproveWalletRecovery: viewer.canApproveWalletRecovery,
    walletRecoveryRequests: viewer.canApproveWalletRecovery
      ? await listRecoveryRequestsForOrg(workspace.id)
      : [],
    canViewClaims: viewer.canViewClaims,
    canManageClaims: viewer.canManageClaims,
    canViewConfiguration: viewer.canViewRoles || viewer.canViewClaims,
    canManageConfiguration: viewer.canManageRoles || viewer.canManageClaims,
    canViewOrgChart: viewer.canViewOrgChart,
    canManageOrgChart: viewer.canManageOrgChart,
    canViewBranding: viewer.canViewBranding,
    canManageBranding: viewer.canManageBranding,
    canViewIntegrations: viewer.canViewIntegrations,
    canManageIntegrations: viewer.canManageIntegrations,
    canViewConnectedApps: viewer.canViewConnectedApps,
    canManageConnectedApps: viewer.canManageConnectedApps,
    canManageConnectedAppCredentials: viewer.canManageConnectedAppCredentials,
    canExportConnectedAppLogs: viewer.canExportConnectedAppLogs,
    canViewOrgLedger: viewer.canViewOrgLedger,
    canManageAdminAssurance: viewer.canManageAdminAssurance,
    events: viewer.canViewOrgLedger
      ? events.slice(0, 25).map(decorateEvent)
      : events
        .filter((event) => normalizeEmail(event.data?.holderEmail || event.actorEmail) === viewer.email)
        .slice(0, 25)
        .map(decorateEvent),
    bladeNavSections: buildBladeNavSections(viewer, adminProfile),
    bladeNavItems: buildBladeNavItems(viewer, adminProfile)
  };
}

async function issueCredential(workspace, subscription, input = {}) {
  const { assertRootWalletPolicy } = require('./root-wallet-service');
  await assertOrgPrivilege(workspace, subscription, 'credentials.issue');
  const state = await getOrCreateState(workspace);

  // Enforced at the single point every credential passes through. Revoked
  // credentials still count: they hold a Wallet ID binding and evidence, so
  // they are capacity the plan is paying for.
  assertCanIssueCredential(subscription, state.credentials.length);

  // And the organization must have a way back. An organization with no root
  // wallets has no recovery path that does not run through the platform
  // administrator, so losing its single admin would strand every holder it had
  // issued to. Enforced here, at the same single point, rather than in the form.
  await assertRootWalletPolicy(workspace.id);

  const personType = normalizePersonType(input.personType);
  // A contact is the only thing an invitation genuinely needs. Everything
  // else has a sensible answer the issuer should not have to type: the role
  // follows the person type, the display name follows the address.
  const roleIds = defaultRoleIds(state, normalizeArray(input.roleIds), personType);
  // Distinguish an email the admin actually supplied from one defaulted by the
  // claim definitions, so a phone-only invite is not misread as email-bound.
  const explicitEmail = normalizeEmail(input.holderEmail || '');
  const walletId = parseWalletId(input.walletId) || null;
  const holderPhone = normalizeText(input.holderPhone, 40) || null;
  const displayName = normalizeText(
    input.displayName || input.claim_displayName || displayNameFromEmail(explicitEmail),
    180
  );
  const claims = buildClaims(state.claimDefinitions, {
    ...input,
    // The sample defaults on the claim definitions are placeholders; a real
    // name and address beat them whenever the issuer gave one.
    claim_displayName: input.claim_displayName || displayName || input.claim_displayName,
    claim_email: input.claim_email || explicitEmail || input.claim_email
  });
  // An email the issuer typed into the claim counts as a contact; the sample
  // default on the claim definition does not, or an empty form would issue a
  // credential to the placeholder address.
  const holderEmail = explicitEmail || normalizeEmail(input.claim_email || '');
  if (!holderEmail && !walletId && !holderPhone) {
    throw validationError('A Wallet ID, holder email, or holder phone is required.');
  }
  if (input.walletId && !walletId) {
    throw validationError('That Wallet ID is not valid. Check for a typo.');
  }
  // Binding mode drives how the wallet is matched on accept (plan §3.2).
  const bindingMode = walletId ? 'wallet-id' : !explicitEmail && holderPhone ? 'phone' : 'email';

  const now = new Date().toISOString();
  const inviteTtlDays = normalizeInviteTtlDays(input.inviteTtlDays || state.policy.inviteTtlDays);
  const requestedClaimKeys = normalizeClaimSelection(state.claimDefinitions, input.requestedClaimKeys);
  const credential = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    organizationName: workspace.organization,
    holderEmail,
    holderPhone,
    walletId,
    bindingMode,
    // A7: explicit per-credential assurance flag. Admin-role credentials default
    // to high, which is what a Tier-1 (self-service) recovery suspends.
    assuranceLevel: normalizeAssuranceLevel(input.assuranceLevel, {
      // Derive only from an assurance value the issuer actually supplied. The
      // claim definition ships with a sample default, and treating that as a
      // real hardware signal would mark every credential high assurance.
      assuranceClaim: input.claim_assuranceLevel || input.assurance || '',
      roleNames: roleIds
        .map((roleId) => state.roles.find((role) => role.id === roleId)?.name || roleId)
    }),
    displayName: displayName || normalizeText(claims.displayName || holderEmail, 180),
    personType,
    divisionId: normalizeOrgUnitId(state, input.divisionId),
    status: 'invited',
    roleIds,
    claims: {
      ...claims,
      email: holderEmail
    },
    inviteTtlDays,
    inviteExpiresAt: addDays(now, inviteTtlDays).toISOString(),
    consent: {
      status: 'requested',
      requestedClaimKeys,
      sharedClaims: {},
      deltaClaims: [],
      requestedAt: now,
      grantedAt: null
    },
    createdBy: subscription.email,
    createdAt: now,
    updatedAt: now,
    invitedAt: now,
    coAdminRequestId: null,
    coAdminStatus: null
  };

  state.credentials.unshift(credential);
  await writeState(state);
  // An invitation that carries an admin role makes an administrator, so the
  // membership has to follow it here rather than only on a later edit.
  await syncAdminMembership(workspace, subscription, state, credential.holderEmail);
  await appendCredentialEvent(workspace, credential, subscription, 'credential.invited', {
    holderEmail,
    roleIds,
    personType: credential.personType,
    divisionId: credential.divisionId,
    inviteExpiresAt: credential.inviteExpiresAt,
    requestedClaimKeys
  });
  await appendCredentialEvent(workspace, credential, subscription, 'wallet.challenge.sent', {
    challenge: 'credential-issuance',
    target: holderEmail,
    requestedClaimKeys,
    immutable: true
  });
  return credential;
}

async function markCredentialAccepted(workspace, subscription, credentialId) {
  await assertOrgPrivilege(workspace, subscription, 'credentials.update');
  return mutateCredential(workspace, subscription, credentialId, 'credential.accepted', (credential) => {
    if (isInviteExpired(credential)) {
      throw validationError('This invitation has expired. Issue a new invite or update the invitation window.');
    }
    credential.status = 'active';
    credential.acceptedAt = new Date().toISOString();
  });
}

/**
 * Issue the founding administrator their own credential, bound to the wallet
 * that has just connected to the organization.
 *
 * Why at wallet connect and not at registration. A credential exists to be held
 * in a wallet, and the first moment a wallet binding is possible at all is when
 * the owner scans the organization invitation during setup. Issued at
 * registration it could only ever be `email`-bound — the weakest of the three
 * binding modes — and it left the owner holding an invitation with no device to
 * accept it on. Until this existed their row in People was a synthetic profile
 * assembled from the subscription, which is why an organization whose owner had
 * finished setup still reported no credentials.
 *
 * Why holder roles and never an admin role. A credential can be revoked, and
 * `syncAdminMembership` withdraws the administration an admin role conferred.
 * The owner's administration comes from owning the organization, so it must not
 * also hang off something revocable: an auto-issued admin credential would make
 * "revoke" a way to demote the owner of their own organization. What they get
 * is the ordinary holder role for their person type, filtered against
 * `adminRole` so a renamed or operator-added role cannot smuggle one in. (The
 * previous version matched role *names* against /admin/i, which picked up both
 * "Organization admin" and "Co-admin nominee".)
 *
 * Never throws. The wallet has already connected by the time this runs, so a
 * failure here must not read as a failed connection, and a plan limit is a real
 * answer rather than a fault. The outcome is returned instead, so the caller can
 * state what happened rather than consuming a credential — or failing to —
 * silently.
 *
 * @returns {Promise<{outcome: string, credential: object|null, reason: string|null}>}
 *   outcome is one of `issued`, `existing`, `no-email`, `limit` or `error`.
 */
async function ensureOwnerCredential(workspace, subscription, input = {}) {
  const email = normalizeEmail(subscription.email);
  if (!email) {
    return { outcome: 'no-email', credential: null, reason: 'The subscription has no email address.' };
  }

  const state = await getOrCreateState(workspace);
  const existing = state.credentials.find(
    (credential) => normalizeEmail(credential.holderEmail) === email && credential.status !== 'revoked'
  );
  if (existing) {
    return { outcome: 'existing', credential: existing, reason: null };
  }

  const personType = 'employee';
  // Holder roles only. `defaultRoleIds` already resolves the person type's own
  // role, and the filter is the guarantee: whatever an operator has renamed or
  // added, nothing carrying adminRole reaches this credential.
  const roleIds = defaultRoleIds(state, [], personType).filter(
    (roleId) => !state.roles.find((role) => role.id === roleId)?.adminRole
  );

  try {
    const credential = await issueCredential(workspace, subscription, {
      holderEmail: email,
      walletId: input.walletId,
      // Deliberately not falling back to the address: `issueCredential` turns
      // an empty name into "Dana Owner" from `dana.owner@…`, and passing the
      // address here would defeat that and leave the directory full of emails.
      displayName: input.displayName || subscription.contactName || '',
      personType,
      roleIds,
      // The wallet proved possession by accepting on the device, but nothing
      // here verified the person, so this is not a high-assurance binding —
      // the administrator profile check is what raises that, separately. The
      // old version asked for 'high' on the strength of an admin role it should
      // not have been assigning in the first place.
      assuranceLevel: 'medium'
    });
    return { outcome: 'issued', credential, reason: null };
  } catch (error) {
    // 402 is the plan limit specifically (plan-service `limitError`), and it is
    // the one the owner most needs told in their own words.
    return {
      outcome: error.status === 402 ? 'limit' : 'error',
      credential: null,
      reason: error.message
    };
  }
}

// Lightweight status lookup so the admin invite modal can poll and auto-close
// once the holder accepts on their phone.
async function getCredentialInvitationStatus(organizationId, credentialId) {
  const states = await stateStore.read();
  const state = states.find((record) => record.workspaceId === organizationId);
  if (!state) {
    throw notFound('Credential invitation was not found.');
  }
  normalizeState(state);

  const credential = findCredential(state, credentialId);
  return {
    id: credential.id,
    organizationId,
    status: credential.status,
    consentStatus: credential.consent?.status || null,
    bindingMode: credential.bindingMode || null,
    acceptedAt: credential.acceptedAt || null,
    expiresAt: credential.inviteExpiresAt || null,
    expired: credential.status !== 'active' && isInviteExpired(credential),
    updatedAt: credential.updatedAt
  };
}

async function acceptCredentialInvitation(organizationId, credentialId, input = {}) {
  const states = await stateStore.read();
  const state = states.find((record) => record.workspaceId === organizationId);
  if (!state) {
    throw notFound('Credential invitation was not found.');
  }
  normalizeState(state);

  const credential = findCredential(state, credentialId);
  const holderEmail = normalizeEmail(input.holderEmail || '');
  const presentedWalletId = String(input.walletId || '').trim();
  let bindingMode = credential.bindingMode || null;

  if (presentedWalletId) {
    // Authoritative binding check (plan §3.2). Mode 1 binds on the Wallet ID, so
    // the credential's email may be any per-organization address; modes 2 and 3
    // require the invite contact to be the wallet's registered contact.
    const binding = await assertBinding(
      {
        walletId: credential.walletId,
        holderEmail: credential.holderEmail,
        holderPhone: credential.holderPhone,
        bindingMode: credential.bindingMode
      },
      presentedWalletId
    );
    bindingMode = binding.mode;
  } else if (credential.bindingMode !== 'wallet-id' && holderEmail && holderEmail !== credential.holderEmail) {
    // Legacy path for wallet builds that predate the Wallet ID. Kept so existing
    // installs continue to work until they upgrade.
    //
    // A wallet-id invite binds on the Wallet ID, not the email — its contact may
    // be any per-organization address (e.g. a "+" alias) — so a legacy client
    // that sends only its registered email must not be rejected on an email
    // mismatch here. The wallet has already checked the invite's Wallet ID
    // against its own before accepting; newer builds send the Wallet ID so the
    // authoritative check above runs.
    throw validationError('Credential invite holder did not match this wallet.');
  }

  if (credential.status === 'revoked') {
    throw validationError('This credential was revoked and cannot be accepted.');
  }
  if (credential.status !== 'active' && isInviteExpired(credential)) {
    throw validationError('This invitation has expired. Ask an administrator to re-issue it.');
  }

  const now = new Date().toISOString();
  if (credential.status !== 'active') {
    credential.status = 'active';
    credential.acceptedAt = now;
    credential.acceptedBy = holderEmail || credential.holderEmail;
    credential.bindingMode = bindingMode;
    if (presentedWalletId && !credential.walletId) {
      credential.walletId = presentedWalletId.toUpperCase();
    }

    // Accepting the invitation in the wallet IS the holder's consent, so grant it
    // here. Previously only the admin-side grantCredentialConsent could do this,
    // which left every wallet-accepted credential stuck at "requested".
    credential.consent = normalizeConsent(credential, state);
    const sharedClaims = {};
    for (const key of credential.consent.requestedClaimKeys) {
      sharedClaims[key] = credential.claims[key] || '';
    }
    credential.consent.status = 'granted';
    credential.consent.sharedClaims = sharedClaims;
    credential.consent.grantedAt = now;
    credential.updatedAt = now;

    await writeState(state);
    const actor = { email: holderEmail || credential.holderEmail };
    const workspaceRef = { id: organizationId, organization: state.organizationName };
    await appendWorkspaceEvent(workspaceRef, actor, 'credential.accepted.wallet', {
      credentialId: credential.id,
      holderEmail: credential.holderEmail,
      walletId: credential.walletId || null,
      bindingMode,
      source: normalizeText(input.source || 'mobile-wallet', 120)
    });
    await appendWorkspaceEvent(workspaceRef, actor, 'wallet.challenge.accepted', {
      credentialId: credential.id,
      challenge: 'claim-consent',
      target: credential.holderEmail,
      sharedClaimKeys: credential.consent.requestedClaimKeys,
      immutable: true
    });
  }

  return {
    id: credential.id,
    organizationId,
    organizationName: state.organizationName,
    holderEmail: credential.holderEmail,
    walletId: credential.walletId || null,
    bindingMode: credential.bindingMode || null,
    displayName: credential.displayName,
    status: credential.status,
    consentStatus: credential.consent?.status || null,
    acceptedAt: credential.acceptedAt || null,
    updatedAt: credential.updatedAt
  };
}

// Credential holders for a connected organization, used to offer a real chooser
// instead of asking a tester to retype an address. Read-only and non-privileged:
// it exposes only what an operator running the demo already knows.
async function listCredentialHoldersForOrganization(organizationId) {
  const states = await stateStore.read();
  const state = states.find((record) => record.workspaceId === organizationId);
  if (!state) {
    return [];
  }
  normalizeState(state);

  return state.credentials
    .filter((credential) => credential.status !== 'revoked' && credential.holderEmail)
    .map((credential) => ({
      email: credential.holderEmail,
      displayName: credential.displayName || credential.holderEmail,
      walletId: credential.walletId || null,
      status: credential.status,
      organizationId,
      organizationName: state.organizationName
    }));
}

async function listCredentialMembershipsForEmail(email) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    return [];
  }

  const states = await stateStore.read();
  const memberships = [];

  for (const state of states) {
    normalizeState(state);
    for (const credential of state.credentials) {
      if (normalizeEmail(credential.holderEmail) !== normalizedEmail || credential.status === 'revoked') {
        continue;
      }

      const roleLabels = normalizeArray(credential.roleIds)
        .map((roleId) => state.roles.find((role) => role.id === roleId)?.name)
        .filter(Boolean);
      memberships.push({
        workspaceId: state.workspaceId,
        organizationName: state.organizationName,
        credentialId: credential.id,
        holderEmail: credential.holderEmail,
        displayName: credential.displayName,
        personType: normalizePersonType(credential.personType),
        personTypeLabel: personTypeLabel(credential.personType),
        divisionId: credential.divisionId || null,
        status: credential.status || 'invited',
        statusLabel: statusLabel(credential.status || 'invited'),
        roleIds: normalizeArray(credential.roleIds),
        roleLabels,
        inviteExpiresAt: credential.inviteExpiresAt || null,
        acceptedAt: credential.acceptedAt || null,
        updatedAt: credential.updatedAt || credential.createdAt || null
      });
    }
  }

  return memberships.sort((left, right) => {
    const leftTime = new Date(left.updatedAt || left.acceptedAt || left.inviteExpiresAt || 0).getTime();
    const rightTime = new Date(right.updatedAt || right.acceptedAt || right.inviteExpiresAt || 0).getTime();
    return rightTime - leftTime;
  });
}

async function hasCredentialMembershipForEmail(email) {
  const memberships = await listCredentialMembershipsForEmail(email);
  return memberships.length > 0;
}

async function revokeCredential(workspace, subscription, credentialId, reason = '') {
  await assertOrgPrivilege(workspace, subscription, 'credentials.revoke');
  const credential = await mutateCredential(workspace, subscription, credentialId, 'credential.revoked', (record) => {
    record.status = 'revoked';
    record.revokedAt = new Date().toISOString();
    record.revocationReason = normalizeText(reason, 500);
  });
  // Revoking the credential that carried the admin role has to withdraw the
  // administration it conferred, or a revoked holder keeps administering.
  await syncAdminMembership(workspace, subscription, await getOrCreateState(workspace), credential.holderEmail);
  return credential;
}

async function updateCredentialProfile(workspace, subscription, credentialId, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'credentials.update');
  const state = await getOrCreateState(workspace);
  const credential = findCredential(state, credentialId);
  const previousEmail = normalizeEmail(credential.holderEmail);
  credential.roleIds = normalizeArray(input.roleIds).filter((roleId) => state.roles.some((role) => role.id === roleId));
  credential.personType = normalizePersonType(input.personType || credential.personType);
  credential.divisionId = normalizeOrgUnitId(state, input.divisionId || credential.divisionId);
  credential.claims = {
    ...credential.claims,
    ...buildClaims(state.claimDefinitions, input),
    email: normalizeEmail(input.holderEmail || credential.holderEmail)
  };
  credential.holderEmail = credential.claims.email;
  credential.displayName = normalizeText(input.displayName || credential.claims.displayName || credential.holderEmail, 180);
  if (input.inviteTtlDays) {
    credential.inviteTtlDays = normalizeInviteTtlDays(input.inviteTtlDays);
    credential.inviteExpiresAt = addDays(new Date(), credential.inviteTtlDays).toISOString();
  }
  credential.consent = normalizeConsent(credential, state);
  credential.consent.requestedClaimKeys = normalizeClaimSelection(
    state.claimDefinitions,
    input.requestedClaimKeys,
    credential.consent.requestedClaimKeys
  );
  credential.updatedAt = new Date().toISOString();
  await writeState(state);
  // This is the path the People UI uses to change somebody's role, so it is the
  // one that has to make an administrator an administrator. Both addresses are
  // synced in case the edit also moved the credential to a new one.
  await syncAdminMembership(workspace, subscription, state, credential.holderEmail);
  if (previousEmail && previousEmail !== normalizeEmail(credential.holderEmail)) {
    await syncAdminMembership(workspace, subscription, state, previousEmail);
  }
  await appendCredentialEvent(workspace, credential, subscription, 'credential.profile.updated', {
    holderEmail: credential.holderEmail,
    roleIds: credential.roleIds,
    personType: credential.personType,
    divisionId: credential.divisionId,
    claims: credential.claims,
    requestedClaimKeys: credential.consent.requestedClaimKeys
  });
  return credential;
}

async function resetCredentialProfileValidation(workspace, subscription, credentialId) {
  await assertOrgPrivilege(workspace, subscription, 'admin.assurance.manage');
  const state = await getOrCreateState(workspace);
  const credential = findCredential(state, credentialId);
  const email = normalizeEmail(credential.holderEmail);
  delete state.adminIdentityVerifications[email];
  credential.updatedAt = new Date().toISOString();
  await writeState(state);
  await appendCredentialEvent(workspace, credential, subscription, 'wallet.challenge.accepted', {
    challenge: 'reset-profile-validation',
    target: email,
    immutable: true
  });
  await appendCredentialEvent(workspace, credential, subscription, 'profile.validation.reset', {
    target: email
  });
  return credential;
}

async function reissueCredentialInvitation(workspace, subscription, credentialId, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'credentials.issue');
  const credential = await mutateCredential(workspace, subscription, credentialId, 'credential.reinvited', (record) => {
    const inviteTtlDays = normalizeInviteTtlDays(input.inviteTtlDays || record.inviteTtlDays);
    record.status = 'invited';
    record.inviteTtlDays = inviteTtlDays;
    record.invitedAt = new Date().toISOString();
    record.inviteExpiresAt = addDays(record.invitedAt, inviteTtlDays).toISOString();
    record.revokedAt = null;
    record.revocationReason = '';
  });
  // Re-inviting a revoked credential restores whatever its roles grant.
  await syncAdminMembership(workspace, subscription, await getOrCreateState(workspace), credential.holderEmail);
  return credential;
}

async function createRole(workspace, subscription, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'roles.manage');
  const state = await getOrCreateState(workspace);
  const role = normalizeRoleDefinition({
    id: crypto.randomUUID(),
    name: normalizeText(input.name, 90),
    description: normalizeText(input.description, 300),
    adminRole: normalizeBoolean(input.adminRole),
    privilegeIds: normalizeRolePrivilegeInput(input),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  if (!role.name) {
    throw validationError('Role name is required.');
  }
  state.roles.push(role);
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'role.created', { roleId: role.id, name: role.name });
  return role;
}

async function updateRole(workspace, subscription, roleId, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'roles.manage');
  const state = await getOrCreateState(workspace);
  const role = state.roles.find((candidate) => candidate.id === roleId);
  if (!role) {
    throw notFound('Role not found.');
  }
  const name = normalizeText(input.name || role.name, 90);
  if (!name) {
    throw validationError('Role name is required.');
  }
  role.name = name;
  role.description = normalizeText(input.description || role.description, 300);
  role.adminRole = normalizeBoolean(input.adminRole);
  role.privilegeIds = normalizeRolePrivilegeInput(input, role);
  role.updatedAt = new Date().toISOString();
  await writeState(state);
  // Turning adminRole on or off moves administration for everybody holding this
  // role, not for one person.
  await syncAllAdminMemberships(workspace, subscription, state);
  await appendWorkspaceEvent(workspace, subscription, 'role.updated', { roleId: role.id, name: role.name });
  return role;
}

async function deleteRole(workspace, subscription, roleId) {
  await assertOrgPrivilege(workspace, subscription, 'roles.manage');
  const state = await getOrCreateState(workspace);
  const role = state.roles.find((candidate) => candidate.id === roleId);
  if (!role) {
    throw notFound('Role not found.');
  }
  state.roles = state.roles.filter((candidate) => candidate.id !== roleId);
  state.credentials = state.credentials.map((credential) => ({
    ...credential,
    roleIds: credential.roleIds.filter((candidate) => candidate !== roleId)
  }));
  state.orgUnits = state.orgUnits.map((unit) => ({
    ...unit,
    roleIds: normalizeArray(unit.roleIds).filter((candidate) => candidate !== roleId)
  }));
  await writeState(state);
  // Deleting an admin role withdraws the administration it granted.
  await syncAllAdminMemberships(workspace, subscription, state);
  await appendWorkspaceEvent(workspace, subscription, 'role.deleted', { roleId, name: role.name });
}

async function createClaimDefinition(workspace, subscription, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'claims.manage');
  const state = await getOrCreateState(workspace);
  const key = normalizeClaimKey(input.key || input.label);
  if (!key) {
    throw validationError('Claim key is required.');
  }
  if (state.claimDefinitions.some((claim) => claim.key === key)) {
    throw validationError('Claim key already exists.');
  }

  const claim = {
    id: crypto.randomUUID(),
    key,
    label: normalizeText(input.label || key, 90),
    type: ['text', 'email', 'number', 'date'].includes(input.type) ? input.type : 'text',
    required: input.required === 'yes',
    defaultValue: normalizeText(input.defaultValue, 400),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  state.claimDefinitions.push(claim);
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'claim.created', { key: claim.key, label: claim.label });
  return claim;
}

async function updateClaimDefinition(workspace, subscription, claimId, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'claims.manage');
  const state = await getOrCreateState(workspace);
  const claim = state.claimDefinitions.find((candidate) => candidate.id === claimId);
  if (!claim) {
    throw notFound('Claim not found.');
  }
  const key = normalizeClaimKey(input.key || claim.key);
  if (!key) {
    throw validationError('Claim key is required.');
  }
  if (state.claimDefinitions.some((candidate) => candidate.id !== claimId && candidate.key === key)) {
    throw validationError('Claim key already exists.');
  }

  const oldKey = claim.key;
  claim.key = key;
  claim.label = normalizeText(input.label || key, 90);
  claim.type = ['text', 'email', 'number', 'date'].includes(input.type) ? input.type : claim.type || 'text';
  claim.required = input.required === 'yes';
  claim.defaultValue = normalizeText(input.defaultValue, 400);
  claim.updatedAt = new Date().toISOString();

  if (oldKey !== key) {
    for (const credential of state.credentials) {
      if (Object.prototype.hasOwnProperty.call(credential.claims || {}, oldKey)) {
        credential.claims[key] = credential.claims[oldKey];
        delete credential.claims[oldKey];
      }
      credential.consent = normalizeConsent(credential, state);
      credential.consent.requestedClaimKeys = credential.consent.requestedClaimKeys.map((candidate) =>
        candidate === oldKey ? key : candidate
      );
    }
    for (const unit of state.orgUnits) {
      unit.claimKeys = normalizeArray(unit.claimKeys).map((candidate) => (candidate === oldKey ? key : candidate));
    }
  }

  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'claim.updated', { claimId: claim.id, key: claim.key, label: claim.label });
  return claim;
}

async function deleteClaimDefinition(workspace, subscription, claimId) {
  await assertOrgPrivilege(workspace, subscription, 'claims.manage');
  const state = await getOrCreateState(workspace);
  const claim = state.claimDefinitions.find((candidate) => candidate.id === claimId);
  if (!claim) {
    throw notFound('Claim not found.');
  }
  state.claimDefinitions = state.claimDefinitions.filter((candidate) => candidate.id !== claimId);
  for (const credential of state.credentials) {
    delete credential.claims[claim.key];
    credential.consent = normalizeConsent(credential, state);
  }
  state.orgUnits = state.orgUnits.map((unit) => ({
    ...unit,
    claimKeys: normalizeArray(unit.claimKeys).filter((candidate) => candidate !== claim.key)
  }));
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'claim.deleted', { key: claim.key, label: claim.label });
}

async function createOrgUnit(workspace, subscription, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'orgchart.manage');
  const state = await getOrCreateState(workspace);
  const name = normalizeText(input.name, 120);
  if (!name) {
    throw validationError('Sub-organization name is required.');
  }

  const parentId = normalizeOrgUnitId(state, input.parentId);
  const unit = {
    id: crypto.randomUUID(),
    name,
    parentId,
    description: normalizeText(input.description, 300),
    avatarDataUrl: normalizeDataUrl(input.avatarDataUrl),
    roleIds: normalizeArray(input.roleIds).filter((roleId) => state.roles.some((role) => role.id === roleId)),
    claimKeys: normalizeClaimSelection(state.claimDefinitions, input.claimKeys, []),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  state.orgUnits.push(unit);
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'orgunit.created', {
    orgUnitId: unit.id,
    parentId: unit.parentId,
    name: unit.name,
    roleIds: unit.roleIds,
    claimKeys: unit.claimKeys
  });
  return unit;
}

async function updateOrgUnit(workspace, subscription, unitId, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'orgchart.manage');
  const state = await getOrCreateState(workspace);
  const unit = state.orgUnits.find((candidate) => candidate.id === unitId);
  if (!unit) {
    throw notFound('Sub-organization not found.');
  }

  const name = normalizeText(input.name, 120);
  if (!name) {
    throw validationError('Sub-organization name is required.');
  }

  const parentId = unitId === 'unit-root' ? '' : normalizeOrgUnitId(state, input.parentId);
  if (parentId === unitId || isDescendantOrgUnit(state, parentId, unitId)) {
    throw validationError('A division cannot be moved beneath itself or one of its child divisions.');
  }

  unit.name = name;
  unit.parentId = parentId;
  unit.description = normalizeText(input.description, 300);
  unit.avatarDataUrl = normalizeDataUrl(input.avatarDataUrl);
  unit.roleIds = normalizeArray(input.roleIds).filter((roleId) => state.roles.some((role) => role.id === roleId));
  unit.claimKeys = normalizeClaimSelection(state.claimDefinitions, input.claimKeys, []);
  unit.updatedAt = new Date().toISOString();

  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'orgunit.updated', {
    orgUnitId: unit.id,
    parentId: unit.parentId,
    name: unit.name,
    roleIds: unit.roleIds,
    claimKeys: unit.claimKeys
  });
  return unit;
}

async function deleteOrgUnit(workspace, subscription, unitId) {
  await assertOrgPrivilege(workspace, subscription, 'orgchart.manage');
  if (unitId === 'unit-root') {
    throw validationError('The root organization node cannot be deleted.');
  }

  const state = await getOrCreateState(workspace);
  const unit = state.orgUnits.find((candidate) => candidate.id === unitId);
  if (!unit) {
    throw notFound('Sub-organization not found.');
  }

  const assignedCredentialCount = state.credentials.filter((credential) => credential.divisionId === unitId).length;
  if (assignedCredentialCount > 0) {
    throw validationError(
      'This division has active users. Open the People blade, filter by this division, then revoke those users or edit them to another division before deleting the node.'
    );
  }

  for (const child of state.orgUnits) {
    if (child.parentId === unitId) {
      child.parentId = unit.parentId || 'unit-root';
      child.updatedAt = new Date().toISOString();
    }
  }
  state.orgUnits = state.orgUnits.filter((candidate) => candidate.id !== unitId);
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'orgunit.deleted', { orgUnitId: unitId, name: unit.name });
}

async function requestCredentialConsent(workspace, subscription, credentialId, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'claims.request');
  const state = await getOrCreateState(workspace);
  const credential = findCredential(state, credentialId);
  credential.consent = normalizeConsent(credential, state);
  credential.consent.status = 'requested';
  credential.consent.requestedClaimKeys = normalizeClaimSelection(state.claimDefinitions, input.requestedClaimKeys);
  credential.consent.requestedAt = new Date().toISOString();
  credential.consent.grantedAt = null;
  credential.updatedAt = new Date().toISOString();
  await writeState(state);
  await appendCredentialEvent(workspace, credential, subscription, 'wallet.challenge.sent', {
    challenge: 'claim-consent',
    target: credential.holderEmail,
    requestedClaimKeys: credential.consent.requestedClaimKeys,
    immutable: true
  });
  return credential.consent;
}

async function grantCredentialConsent(workspace, subscription, credentialId, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'claims.request');
  const state = await getOrCreateState(workspace);
  const credential = findCredential(state, credentialId);
  credential.consent = normalizeConsent(credential, state);
  const sharedKeys = normalizeClaimSelection(
    state.claimDefinitions,
    input.sharedClaimKeys,
    credential.consent.requestedClaimKeys
  );
  const sharedClaims = {};
  const deltaClaims = [];
  for (const key of sharedKeys) {
    const providedValue = normalizeText(input[`consent_claim_${key}`], 500);
    const value = providedValue || credential.claims[key] || '';
    sharedClaims[key] = value;
    if (providedValue && providedValue !== credential.claims[key]) {
      credential.claims[key] = providedValue;
      deltaClaims.push(key);
    }
  }
  credential.consent.status = 'granted';
  credential.consent.sharedClaims = sharedClaims;
  credential.consent.deltaClaims = deltaClaims;
  credential.consent.grantedAt = new Date().toISOString();
  credential.updatedAt = new Date().toISOString();
  await writeState(state);
  await appendCredentialEvent(workspace, credential, subscription, 'wallet.challenge.accepted', {
    challenge: 'claim-consent',
    target: credential.holderEmail,
    sharedClaimKeys: sharedKeys,
    deltaClaims,
    immutable: true
  });
  return credential.consent;
}

async function updateBranding(workspace, subscription, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'branding.manage');
  const state = await getOrCreateState(workspace);
  const selectedPalette = PALETTES.find((palette) => palette.id === input.paletteId) || PALETTES[0];
  const useCustom = input.paletteId === 'custom';
  state.branding = {
    paletteId: input.paletteId || selectedPalette.id,
    primaryColor: normalizeColor(useCustom ? input.primaryColor : selectedPalette.primaryColor, selectedPalette.primaryColor),
    accentColor: normalizeColor(useCustom ? input.accentColor : selectedPalette.accentColor, selectedPalette.accentColor),
    backgroundColor: normalizeColor(useCustom ? input.backgroundColor : selectedPalette.backgroundColor, selectedPalette.backgroundColor),
    textColor: normalizeColor(useCustom ? input.textColor : selectedPalette.textColor, selectedPalette.textColor),
    logoDataUrl: input.removeLogo ? '' : normalizeLogoDataUrl(input.logoDataUrl) || state.branding.logoDataUrl || '',
    // How much of its plate the logo fills, per place it is drawn.
    //
    // A mark drawn with its own generous margin — most are — comes out tiny
    // once it is fitted inside a 40px tile, and a wordmark under it becomes
    // unreadable. The organization knows how its own file is cropped, so it
    // sets this rather than the product guessing at a trim.
    //
    // Three values rather than one, because the three places are three
    // different sizes: a mark that reads at 40px in a panel is often a smudge
    // at 22px in the switcher, where cropping in harder is what rescues it.
    // Above 100% the plate crops rather than the logo growing out of it.
    logoScales: normalizeLogoScales(input, state.branding),
    // Site-wide identity: what replaces the platform name and
    // "Aegis ID" once the organization is served from its own host. Stored
    // now so the blade can be set up ahead of the host going live.
    displayName: normalizeText(input.displayName, 80) || '',
    productName: normalizeText(input.productName, 80) || '',
    faviconDataUrl: input.removeFavicon ? '' : normalizeFaviconDataUrl(input.faviconDataUrl) || state.branding.faviconDataUrl || '',
    supportEmail: normalizeEmail(input.supportEmail || '').slice(0, 160),
    poweredByHidden: booleanInput(input.poweredByHidden),
    updatedAt: new Date().toISOString()
  };
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'branding.updated', {
    paletteId: state.branding.paletteId,
    hasLogo: Boolean(state.branding.logoDataUrl),
    displayName: state.branding.displayName || null,
    productName: state.branding.productName || null
  });
  return state.branding;
}

async function submitAdminIdentityVerification(workspace, subscription, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'admin.assurance.manage');
  const state = await getOrCreateState(workspace);
  const idImage = normalizeImageEvidence(input.idImageDataUrl);
  const faceImage = normalizeImageEvidence(input.faceImageDataUrl);
  if (!idImage || !faceImage) {
    throw validationError('Upload an ID image and capture or upload a face image before submitting verification.');
  }

  const email = normalizeEmail(subscription.email);
  const now = new Date().toISOString();
  const captureScore = normalizeDetectorScore(input.faceDetectionScore);
  const score = combineLabFaceScores(estimateLabFaceMatchScore(idImage, faceImage), captureScore);
  const captureProvider = normalizeText(input.faceDetectionProvider, 80) || 'mediapipe-face-detection';
  const record = {
    email,
    status: score >= 0.85 ? 'verified' : 'review_required',
    provider: 'mock-open-source-face-match',
    captureProvider,
    assuranceLevel: score >= 0.85 ? 'lab-idv-high' : 'lab-idv-review',
    score,
    captureScore,
    idImageHash: hashEvidence(idImage),
    faceImageHash: hashEvidence(faceImage),
    submittedAt: now,
    verifiedAt: score >= 0.85 ? now : null,
    updatedAt: now
  };

  state.adminIdentityVerifications[email] = record;
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'admin.identity.verification.submitted', {
    email,
    status: record.status,
    provider: record.provider,
    captureProvider: record.captureProvider,
    score: record.score
  });
  return record;
}

async function resetAllProfileValidations(workspace, subscription) {
  await assertOrgPrivilege(workspace, subscription, 'admin.assurance.manage');
  const state = await getOrCreateState(workspace);
  state.adminIdentityVerifications = {};
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'wallet.challenge.accepted', {
    challenge: 'reset-all-profile-validations',
    target: 'all-users',
    immutable: true
  });
  await appendWorkspaceEvent(workspace, subscription, 'profile.validation.reset.all', {
    resetCredentialCount: state.credentials.length + 1
  });
  return { resetCredentialCount: state.credentials.length + 1 };
}

async function updateWorkspacePolicy(workspace, subscription, input = {}) {
  await assertOrgPrivilege(workspace, subscription, 'admin.assurance.manage');
  const state = await getOrCreateState(workspace);
  const nextPolicy = {
    ...state.policy
  };
  const policyScope = normalizeText(input.policyScope, 80);
  if (policyScope === 'invite-expiry' || input.inviteTtlDays !== undefined) {
    nextPolicy.inviteTtlDays = normalizeInviteTtlDays(input.inviteTtlDays);
  }
  if (policyScope === 'ledger-retention' || input.ledgerRetentionDays !== undefined) {
    nextPolicy.ledgerRetentionDays = normalizeLedgerRetentionDays(input.ledgerRetentionDays);
  }
  if (policyScope === 'admin-revalidation' || input.adminRevalidationMonths !== undefined || input.adminRevalidationEnabled !== undefined) {
    nextPolicy.adminRevalidationEnabled = normalizeBoolean(input.adminRevalidationEnabled);
    if (input.adminRevalidationMonths !== undefined) {
      nextPolicy.adminRevalidationMonths = normalizeAdminRevalidationMonths(input.adminRevalidationMonths);
    }
  }
  nextPolicy.updatedAt = new Date().toISOString();
  state.policy = normalizeOrgPolicy(nextPolicy);
  await writeState(state);
  await appendWorkspaceEvent(workspace, subscription, 'wallet.challenge.accepted', {
    challenge: 'workspace-policy-update',
    policyScope,
    immutable: true
  });
  await appendWorkspaceEvent(workspace, subscription, 'workspace.policy.updated', {
    policyScope,
    policy: state.policy
  });
  return state.policy;
}

async function requestCoAdmin(workspace, subscription, credentialId) {
  await assertOrgPrivilege(workspace, subscription, 'admin.assurance.manage');
  const state = await getOrCreateState(workspace);
  const credential = findCredential(state, credentialId);
  if (credential.status !== 'active') {
    throw validationError('Only active credential holders can be promoted to co-admin.');
  }

  const request = {
    id: crypto.randomUUID(),
    credentialId,
    holderEmail: credential.holderEmail,
    requestedBy: subscription.email,
    status: 'pending',
    adminChallenge: {
      status: 'sent',
      sentAt: new Date().toISOString()
    },
    holderChallenge: {
      status: 'sent',
      sentAt: new Date().toISOString()
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  state.coAdminRequests.unshift(request);
  credential.coAdminRequestId = request.id;
  credential.coAdminStatus = request.status;
  credential.updatedAt = new Date().toISOString();
  await writeState(state);
  await appendCredentialEvent(workspace, credential, subscription, 'coadmin.requested', {
    requestId: request.id,
    holderEmail: credential.holderEmail
  });
  await appendCredentialEvent(workspace, credential, subscription, 'wallet.challenge.sent', {
    challenge: 'coadmin-admin-approval',
    target: subscription.email,
    requestId: request.id,
    immutable: true
  });
  await appendCredentialEvent(workspace, credential, subscription, 'wallet.challenge.sent', {
    challenge: 'coadmin-holder-approval',
    target: credential.holderEmail,
    requestId: request.id,
    immutable: true
  });
  return request;
}

async function acceptCoAdminChallenge(workspace, subscription, requestId, side) {
  await assertOrgPrivilege(workspace, subscription, 'admin.assurance.manage');
  const state = await getOrCreateState(workspace);
  const request = findCoAdminRequest(state, requestId);
  const credential = findCredential(state, request.credentialId);
  const challengeKey = side === 'holder' ? 'holderChallenge' : 'adminChallenge';
  request[challengeKey].status = 'accepted';
  request[challengeKey].acceptedAt = new Date().toISOString();
  request.updatedAt = new Date().toISOString();
  await appendCredentialEvent(workspace, credential, subscription, 'wallet.challenge.accepted', {
    challenge: challengeKey,
    target: challengeKey === 'holderChallenge' ? credential.holderEmail : subscription.email,
    requestId,
    immutable: true
  });

  if (request.adminChallenge.status === 'accepted' && request.holderChallenge.status === 'accepted') {
    request.status = 'approved';
    request.approvedAt = new Date().toISOString();
    credential.coAdminStatus = 'approved';
    credential.updatedAt = new Date().toISOString();
    await setWorkspaceMemberRole(workspace.id, credential.holderEmail, 'administrator', {
      sourceCredentialId: credential.id
    });
    await appendCredentialEvent(workspace, credential, subscription, 'coadmin.approved', {
      requestId,
      holderEmail: credential.holderEmail
    });
  } else {
    credential.coAdminStatus = 'pending';
  }

  await writeState(state);
  return request;
}

async function revokeCoAdmin(workspace, subscription, credentialId) {
  await assertOrgPrivilege(workspace, subscription, 'admin.assurance.manage');
  const state = await getOrCreateState(workspace);
  const credential = findCredential(state, credentialId);
  if (!credential.coAdminRequestId) {
    throw validationError('This credential holder is not a co-admin.');
  }
  const request = findCoAdminRequest(state, credential.coAdminRequestId);
  request.status = 'revoked';
  request.revokedAt = new Date().toISOString();
  request.updatedAt = new Date().toISOString();
  credential.coAdminStatus = 'revoked';
  credential.updatedAt = new Date().toISOString();
  await revokeWorkspaceMemberRole(workspace.id, credential.holderEmail, 'administrator');
  await writeState(state);
  await appendCredentialEvent(workspace, credential, subscription, 'coadmin.revoked', {
    requestId: request.id,
    holderEmail: credential.holderEmail
  });
}

async function getOrganizationProfile(organizationId) {
  const state = await getOrCreateState({ id: organizationId });
  return {
    organizationId,
    organizationName: state.organizationName,
    branding: state.branding,
    roles: state.roles,
    claimDefinitions: state.claimDefinitions,
    orgUnits: buildOrgChartNodes(state),
    credentials: state.credentials.map((credential) => ({
      id: credential.id,
      holderEmail: credential.holderEmail,
      displayName: credential.displayName,
      personType: credential.personType,
      divisionId: credential.divisionId,
      divisionName: state.orgUnits.find((unit) => unit.id === credential.divisionId)?.name || state.organizationName,
      status: credential.status,
      inviteTtlDays: credential.inviteTtlDays,
      inviteExpiresAt: credential.inviteExpiresAt,
      inviteExpired: isInviteExpired(credential),
      roles: credential.roleIds
        .map((roleId) => state.roles.find((role) => role.id === roleId))
        .filter(Boolean)
        .map((role) => ({
          id: role.id,
          name: role.name,
          description: role.description,
          adminRole: Boolean(role.adminRole),
          privilegeIds: role.privilegeIds || []
        })),
      claims: credential.claims,
      consent: normalizeConsent(credential, state),
      coAdminStatus: credential.coAdminStatus || null,
      updatedAt: credential.updatedAt
    }))
  };
}

/**
 * Every organization's branding, keyed by workspace id.
 *
 * One read for a page that shows several organizations at once. The landing
 * page needs the logo and the two palette colours for each tile it draws, and
 * calling getOrganizationBranding per tile re-reads the whole store each time.
 */
async function listBrandingByWorkspace() {
  const states = await stateStore.read();
  const branding = new Map();

  for (const state of states) {
    normalizeState(state);
    branding.set(state.workspaceId, state.branding);
  }

  return branding;
}

/** One place's trim, however old the record is. */
function readLogoScale(branding = {}, place = 'panel') {
  const scales = branding.logoScales || {};
  const value = Number.parseInt(scales[place] ?? branding.logoScale, 10);
  return Number.isFinite(value) ? Math.min(200, Math.max(50, value)) : DEFAULT_LOGO_SCALE;
}

async function getOrganizationBranding(organizationId) {
  const states = await stateStore.read();
  const state = states.find((record) => record.workspaceId === organizationId);
  if (!state) {
    return null;
  }
  normalizeState(state);
  return state.branding;
}

async function getCredentialInvitationView(organizationId, credentialId, options = {}) {
  const states = await stateStore.read();
  const publicBaseUrl = (options.publicBaseUrl || await baseUrlForWorkspace(organizationId)).replace(/\/$/, '');
  const state = states.find((record) => record.workspaceId === organizationId);
  if (!state) {
    throw notFound('Credential invitation was not found.');
  }
  normalizeState(state);
  const credential = findCredential(state, credentialId);
  const invitePath = `/wallet/credential-invitations/${encodeURIComponent(credential.id)}?organizationId=${encodeURIComponent(organizationId)}`;
  const portalParams = new URLSearchParams({
    email: credential.holderEmail,
    returnTo: invitePath
  });
  const invitation = await buildCredentialInvitation(
    { id: organizationId, organization: state.organizationName },
    credential,
    { ...options, publicBaseUrl }
  );
  return {
    organizationId,
    organizationName: state.organizationName,
    credentialId: credential.id,
    displayName: credential.displayName,
    holderEmail: credential.holderEmail,
    inviteExpiresLabel: formatDate(credential.inviteExpiresAt),
    inviteExpired: isInviteExpired(credential),
    status: credential.status,
    portalRegisterUrl: `${publicBaseUrl}/auth/register?${portalParams.toString()}`,
    portalLoginUrl: `${publicBaseUrl}/auth/login?${portalParams.toString()}`,
    ...invitation
  };
}

async function getOrCreateState(workspace) {
  const states = await stateStore.read();
  let state = states.find((record) => record.workspaceId === workspace.id);
  if (state) {
    state.organizationName = workspace.organization || state.organizationName;
    state.roles = state.roles || defaultRoles();
    state.claimDefinitions = state.claimDefinitions || defaultClaims();
    state.credentials = state.credentials || [];
    state.coAdminRequests = state.coAdminRequests || [];
    state.branding = state.branding || defaultBranding();
    state.orgUnits = state.orgUnits || defaultOrgUnits(state.organizationName);
    state.adminIdentityVerifications = state.adminIdentityVerifications || {};
    state.policy = state.policy || defaultOrgPolicy();
    normalizeState(state);
    return state;
  }

  state = {
    workspaceId: workspace.id,
    organizationName: workspace.organization || 'Organization',
    roles: defaultRoles(),
    claimDefinitions: defaultClaims(),
    orgUnits: defaultOrgUnits(workspace.organization || 'Organization'),
    credentials: [],
    coAdminRequests: [],
    adminIdentityVerifications: {},
    policy: defaultOrgPolicy(),
    branding: defaultBranding(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  states.push(state);
  await stateStore.write(states);
  return state;
}

async function writeState(nextState) {
  const states = await stateStore.read();
  const index = states.findIndex((record) => record.workspaceId === nextState.workspaceId);
  nextState.updatedAt = new Date().toISOString();
  if (index === -1) {
    states.push(nextState);
  } else {
    states[index] = nextState;
  }
  await stateStore.write(states);
}

async function mutateCredential(workspace, subscription, credentialId, eventType, mutate) {
  const state = await getOrCreateState(workspace);
  const credential = findCredential(state, credentialId);
  mutate(credential);
  credential.updatedAt = new Date().toISOString();
  await writeState(state);
  await appendCredentialEvent(workspace, credential, subscription, eventType, {
    holderEmail: credential.holderEmail,
    status: credential.status
  });
  return credential;
}

async function appendCredentialEvent(workspace, credential, subscription, type, data = {}) {
  return appendWorkspaceEvent(workspace, subscription, type, {
    credentialId: credential.id,
    holderEmail: credential.holderEmail,
    ...data
  });
}

async function appendWorkspaceEvent(workspace, subscription, type, data = {}) {
  return eventStore.append({
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    organizationName: workspace.organization,
    type,
    actorEmail: subscription.email,
    data,
    createdAt: new Date().toISOString()
  });
}

async function listEvents(workspaceId) {
  const events = await eventStore.read();
  return events
    .filter((event) => event.workspaceId === workspaceId)
    .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
}

async function decorateCredential(credential, state, events, workspace, options = {}) {
  credential.consent = normalizeConsent(credential, state);
  credential.personType = normalizePersonType(credential.personType);
  credential.divisionId = normalizeOrgUnitId(state, credential.divisionId);
  const eventList = events
    .filter((event) => event.data?.credentialId === credential.id)
    .map(decorateEvent);
  const division = state.orgUnits.find((unit) => unit.id === credential.divisionId);
  const consent = credential.consent;
  const invitation = await buildCredentialInvitation(workspace, credential, options);
  return {
    ...credential,
    ...invitation,
    isAdminProfile: false,
    detailModalId: `credential-detail-${credential.id}`,
    editModalId: `credential-edit-${credential.id}`,
    inviteModalId: `credential-invite-${credential.id}`,
    revokeModalId: `credential-revoke-${credential.id}`,
    statusLabel: statusLabel(credential.status),
    bindingModeLabel: bindingModeLabel(credential.bindingMode),
    // Modes 2/3 bind on a contact rather than a Wallet ID, so flag them as
    // lower assurance in the admin UI.
    isLowerAssuranceBinding: Boolean(credential.bindingMode) && credential.bindingMode !== 'wallet-id',
    personTypeLabel: personTypeLabel(credential.personType),
    divisionName: division?.name || state.organizationName,
    inviteExpired: isInviteExpired(credential),
    inviteExpiresLabel: formatDate(credential.inviteExpiresAt),
    consentStatusLabel: consentStatusLabel(consent.status),
    requestedClaimLabels: consent.requestedClaimKeys
      .map((key) => state.claimDefinitions.find((claim) => claim.key === key)?.label || key)
      .filter(Boolean),
    sharedClaimFields: Object.keys(consent.sharedClaims || {}).map((key) => ({
      key,
      label: state.claimDefinitions.find((claim) => claim.key === key)?.label || key,
      value: consent.sharedClaims[key] || ''
    })),
    deltaClaimLabels: (consent.deltaClaims || []).map(
      (key) => state.claimDefinitions.find((claim) => claim.key === key)?.label || key
    ),
    roleLabels: credential.roleIds.map((roleId) => state.roles.find((role) => role.id === roleId)?.name).filter(Boolean),
    availableRoles: state.roles.map((role) => ({
      ...role,
      checked: credential.roleIds.includes(role.id)
    })),
    divisionOptions: buildOrgUnitOptions(state, credential.divisionId),
    personTypeOptions: PERSON_TYPES.map((personType) => ({
      ...personType,
      selected: personType.id === credential.personType
    })),
    claimFields: state.claimDefinitions.map((claim) => ({
      ...claim,
      value: credential.claims[claim.key] || ''
    })),
    consentClaimFields: state.claimDefinitions.map((claim) => ({
      ...claim,
      value: credential.claims[claim.key] || claim.defaultValue || '',
      checked: consent.requestedClaimKeys.includes(claim.key),
      shared: Object.prototype.hasOwnProperty.call(consent.sharedClaims || {}, claim.key)
    })),
    events: eventList
  };
}

function decorateEvent(event) {
  return {
    ...event,
    title: event.type.replace(/\./g, ' '),
    details: JSON.stringify(event.data || {}, null, 2)
  };
}

function buildClaims(claimDefinitions, input) {
  return Object.fromEntries(
    claimDefinitions.map((claim) => {
      const value = input[`claim_${claim.key}`] || claim.defaultValue || '';
      return [claim.key, normalizeText(value, 500)];
    })
  );
}

function findCredential(state, credentialId) {
  const credential = state.credentials.find((candidate) => candidate.id === credentialId);
  if (!credential) {
    throw notFound('Credential not found.');
  }
  return credential;
}

function findCoAdminRequest(state, requestId) {
  const request = state.coAdminRequests.find((candidate) => candidate.id === requestId);
  if (!request) {
    throw notFound('Co-admin request not found.');
  }
  return request;
}

function assertWorkspaceAdmin(workspace, subscription) {
  if (!isWorkspaceAdmin(workspace, subscription)) {
    const error = new Error('Organization administrator access is required.');
    error.status = 403;
    throw error;
  }
}

/**
 * The viewer's effective access to one organization, resolved from an address
 * rather than from a subscription.
 *
 * Tenancy is keyed on the organization, so the resolver has a user and a
 * workspace in hand and no subscription — but the privilege engine itself is
 * sound and only ever reads `subscription.email`, so it is reused as-is rather
 * than reimplemented beside it.
 */
async function getViewerAccessForEmail(workspace, email) {
  const state = await getOrCreateState(workspace);
  return buildViewerAccess(workspace, { email: normalizeEmail(email) }, state);
}

async function assertOrgPrivilege(workspace, subscription, privilegeId) {
  if (isWorkspaceAdmin(workspace, subscription)) {
    return;
  }
  const state = await getOrCreateState(workspace);
  const viewer = buildViewerAccess(workspace, subscription, state);
  if (viewer.privilegeIds.includes(privilegeId)) {
    return;
  }
  const error = new Error('This organization role does not allow that action.');
  error.status = 403;
  throw error;
}

/** Does any non-revoked credential for this address carry an adminRole role? */
function holdsAdminRole(state, email) {
  const normalizedEmail = normalizeEmail(email);
  return state.credentials.some(
    (credential) =>
      normalizeEmail(credential.holderEmail) === normalizedEmail &&
      credential.status !== 'revoked' &&
      normalizeArray(credential.roleIds).some(
        (roleId) => state.roles.find((role) => role.id === roleId)?.adminRole
      )
  );
}

/**
 * Keep workspace membership in step with the roles actually assigned.
 *
 * Two unrelated notions of "administrator" existed: `workspace.members[].role`,
 * which is the only thing `isWorkspaceAdmin()` reads, and the org role
 * definitions carrying `adminRole: true`, which is what the People UI assigns.
 * Nothing wrote the first from the second, so assigning the administrator role
 * in the UI left the person an employee everywhere that mattered.
 *
 * Role assignment is now the source of truth and this writes membership from
 * it, so the two cannot disagree. `isWorkspaceAdmin()` is left alone: it is
 * called in hot paths with only `(workspace, subscription)` in hand, and
 * teaching it to read role definitions would mean loading org state everywhere.
 *
 * Withdrawal is deliberately narrow. Only administration *this* function
 * granted is taken away again — a workspace owner, or a co-admin approved
 * through the dual wallet challenge, is not ours to demote.
 */
async function syncAdminMembership(workspace, subscription, state, holderEmail) {
  const email = normalizeEmail(holderEmail);
  if (!email || normalizeEmail(workspace.ownerEmail) === email) {
    return null;
  }

  const shouldAdminister = holdsAdminRole(state, email);
  const member = (workspace.members || []).find((item) => normalizeEmail(item.email) === email);
  const administersNow = Boolean(member && member.role === 'administrator' && !member.revokedAt);

  if (shouldAdminister === administersNow) {
    return null;
  }

  if (shouldAdminister) {
    await setWorkspaceMemberRole(workspace.id, email, 'administrator', { grantedByRole: true });
    await recordAdminMembershipChange(workspace, subscription, email, 'granted');
    return 'granted';
  }

  if (!member?.grantedByRole) {
    return null;
  }

  await revokeWorkspaceMemberRole(workspace.id, email, 'administrator');
  await recordAdminMembershipChange(workspace, subscription, email, 'revoked');
  return 'revoked';
}

/**
 * Bring every existing organization's memberships in line with its roles.
 *
 * Before role assignment wrote membership, somebody given an admin role in the
 * People UI was an administrator in one role system and an employee in the
 * other. Those people exist in the stores already, so without this they stay
 * locked out until somebody edits them again. Idempotent, and run at startup.
 *
 * Grants only. An existing administrator is never demoted here: this cannot
 * tell a membership that predates the sync from one it would have created, and
 * guessing wrong would lock an administrator out of their own organization.
 */
async function backfillAdminMemberships() {
  const workspaces = await listAllWorkspaces();
  let granted = 0;

  for (const workspace of workspaces) {
    const states = await stateStore.read();
    const stored = states.find((record) => record.workspaceId === workspace.id);
    if (!stored) {
      continue;
    }
    normalizeState(stored);

    const emails = new Set(
      stored.credentials.map((credential) => normalizeEmail(credential.holderEmail)).filter(Boolean)
    );
    for (const email of emails) {
      if (normalizeEmail(workspace.ownerEmail) === email || !holdsAdminRole(stored, email)) {
        continue;
      }
      const member = (workspace.members || []).find((item) => normalizeEmail(item.email) === email);
      if (member && member.role === 'administrator' && !member.revokedAt) {
        continue;
      }
      await setWorkspaceMemberRole(workspace.id, email, 'administrator', { grantedByRole: true });
      await recordAdminMembershipChange(workspace, { email: 'system' }, email, 'granted');
      granted += 1;
    }
  }

  return { scanned: workspaces.length, granted };
}

/**
 * Re-sync every holder in the organization.
 *
 * Used after a change to the roles themselves — marking a role as an admin
 * role, or deleting one — which moves administration for everybody holding it
 * rather than for one person. Most addresses are unchanged and cost a
 * comparison; only the ones that actually moved are written.
 */
async function syncAllAdminMemberships(workspace, subscription, state) {
  const emails = new Set(
    state.credentials.map((credential) => normalizeEmail(credential.holderEmail)).filter(Boolean)
  );
  for (const email of emails) {
    await syncAdminMembership(workspace, subscription, state, email);
  }
}

/**
 * A privilege change, so it goes on the evidence chain as well as the org event
 * log — "who made this person an administrator of my organization, and when" is
 * exactly the question an audit asks.
 */
async function recordAdminMembershipChange(workspace, subscription, email, outcome) {
  const { writeAuditEvent } = require('./audit-service');
  const data = {
    workspaceId: workspace.id,
    organizationName: workspace.organization,
    holderEmail: email,
    actorEmail: subscription?.email || null,
    via: 'role-assignment'
  };
  await appendWorkspaceEvent(workspace, subscription || { email: null }, `workspace.admin.${outcome}`, data);
  await writeAuditEvent(`org.admin.${outcome}`, data);
}

function isWorkspaceAdmin(workspace, subscription) {
  const email = normalizeEmail(subscription.email);
  if (normalizeEmail(workspace.ownerEmail) === email) {
    return true;
  }
  return (workspace.members || []).some(
    (member) => normalizeEmail(member.email) === email && member.role === 'administrator' && !member.revokedAt
  );
}

function defaultRoles() {
  return DEFAULT_ROLES.map((role) => normalizeRoleDefinition({
    ...role,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }));
}

function defaultClaims() {
  return DEFAULT_CLAIMS.map((claim) => ({
    id: crypto.randomUUID(),
    ...claim,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }));
}

function defaultBranding() {
  return {
    paletteId: PALETTES[0].id,
    primaryColor: PALETTES[0].primaryColor,
    accentColor: PALETTES[0].accentColor,
    backgroundColor: PALETTES[0].backgroundColor,
    textColor: PALETTES[0].textColor,
    logoDataUrl: '',
    logoScales: { panel: DEFAULT_LOGO_SCALE, chip: DEFAULT_LOGO_SCALE, switcher: DEFAULT_LOGO_SCALE },
    displayName: '',
    productName: '',
    faviconDataUrl: '',
    supportEmail: '',
    poweredByHidden: false,
    updatedAt: new Date().toISOString()
  };
}

function defaultOrgPolicy() {
  return {
    inviteTtlDays: DEFAULT_INVITE_TTL_DAYS,
    ledgerRetentionDays: DEFAULT_LEDGER_RETENTION_DAYS,
    adminRevalidationEnabled: true,
    adminRevalidationMonths: DEFAULT_ADMIN_REVALIDATION_MONTHS,
    updatedAt: new Date().toISOString()
  };
}

function defaultOrgUnits(organizationName) {
  const now = new Date().toISOString();
  return [
    {
      id: 'unit-root',
      name: organizationName || 'Organization',
      parentId: '',
      description: 'Top-level organization.',
      // Administration is granted deliberately, per person — never inherited
      // from the division somebody happens to be filed under.
      roleIds: DEFAULT_ROLES.filter((role) => !role.adminRole).map((role) => role.id),
      claimKeys: DEFAULT_CLAIMS.map((claim) => claim.key),
      createdAt: now,
      updatedAt: now
    }
  ];
}

function normalizeState(state) {
  state.roles = ensureSeededRoles(normalizeRoleDefinitions(state.roles));
  state.orgUnits = normalizeOrgUnits(state);
  state.credentials = state.credentials.map((credential) => normalizeCredential(credential, state));
  state.adminIdentityVerifications = normalizeAdminIdentityVerifications(state.adminIdentityVerifications);
  state.policy = normalizeOrgPolicy(state.policy);
}

function normalizeOrgPolicy(policy = {}) {
  return {
    inviteTtlDays: normalizeInviteTtlDays(policy.inviteTtlDays),
    ledgerRetentionDays: normalizeLedgerRetentionDays(policy.ledgerRetentionDays),
    adminRevalidationEnabled: policy.adminRevalidationEnabled === undefined ? true : normalizeBoolean(policy.adminRevalidationEnabled),
    adminRevalidationMonths: normalizeAdminRevalidationMonths(policy.adminRevalidationMonths),
    updatedAt: policy.updatedAt || new Date().toISOString()
  };
}

function decorateOrgPolicy(policy = defaultOrgPolicy()) {
  const normalized = normalizeOrgPolicy(policy);
  return {
    ...normalized,
    inviteTtlLabel: `${normalized.inviteTtlDays} day${normalized.inviteTtlDays === 1 ? '' : 's'}`,
    ledgerRetentionLabel: `${normalized.ledgerRetentionDays} day${normalized.ledgerRetentionDays === 1 ? '' : 's'}`,
    adminRevalidationLabel: normalized.adminRevalidationEnabled
      ? `${normalized.adminRevalidationMonths} month${normalized.adminRevalidationMonths === 1 ? '' : 's'}`
      : 'Off'
  };
}

function normalizeRoleDefinitions(roles = []) {
  const source = Array.isArray(roles) && roles.length > 0 ? roles : DEFAULT_ROLES;
  return source.map((role) => normalizeRoleDefinition(role));
}

/**
 * Make sure an organization has an assignable administrator role, and that the
 * old "Admin Eligible" label no longer reads like one.
 *
 * Organizations created before `role-org-admin` was seeded have no role with
 * `adminRole: true` at all, so there was nothing an admin could assign to make
 * somebody an administrator. Repaired here rather than in a one-shot migration
 * because every read passes through normalizeState: the role appears the first
 * time the organization is opened, and persists on the next write.
 *
 * An organization that already defined its own admin role keeps it — a second
 * one would only be a duplicate to choose between.
 */
function ensureSeededRoles(roles = []) {
  const next = roles.map((role) => {
    if (role.id !== 'role-admin-eligible' || role.name !== 'Admin Eligible') {
      return role;
    }
    const seeded = DEFAULT_ROLES.find((candidate) => candidate.id === 'role-admin-eligible');
    return { ...role, name: seeded.name, description: seeded.description };
  });

  if (next.some((role) => role.adminRole)) {
    return next;
  }

  const seeded = DEFAULT_ROLES.find((role) => role.id === ORG_ADMIN_ROLE_ID);
  return [normalizeRoleDefinition(seeded), ...next];
}

function normalizeRoleDefinition(role = {}) {
  const adminRole = normalizeBoolean(role.adminRole || role.isAdminRole);
  const privilegeIds = normalizePrivilegeIds(role.privilegeIds || defaultPrivilegesForRole(role), adminRole);
  return {
    id: normalizeText(role.id, 120) || crypto.randomUUID(),
    name: normalizeText(role.name, 90) || 'Role',
    description: normalizeText(role.description, 300),
    adminRole,
    privilegeIds,
    createdAt: role.createdAt || new Date().toISOString(),
    updatedAt: role.updatedAt || role.createdAt || new Date().toISOString()
  };
}

function defaultPrivilegesForRole(role = {}) {
  const normalizedName = normalizeText(role.name, 90).toLowerCase();
  const matchingTemplate = ROLE_TEMPLATES.find((template) => normalizedName.includes(template.id) || normalizedName === template.name.toLowerCase());
  if (matchingTemplate) {
    return matchingTemplate.privilegeIds;
  }
  if (normalizedName.includes('auditor')) {
    return ROLE_TEMPLATES.find((template) => template.id === 'auditor').privilegeIds;
  }
  if (normalizedName.includes('issuer') || normalizedName.includes('operator')) {
    return ROLE_TEMPLATES.find((template) => template.id === 'issuer').privilegeIds;
  }
  return HOLDER_BASE_PRIVILEGES;
}

function normalizeRolePrivilegeInput(input = {}, existingRole = null) {
  const adminRole = normalizeBoolean(input.adminRole);
  const selected = normalizeArray(input.privilegeIds).filter((privilegeId) => ALL_PRIVILEGE_IDS.includes(privilegeId));
  if (selected.length > 0) {
    return normalizePrivilegeIds(selected, adminRole);
  }

  const template = ROLE_TEMPLATES.find((candidate) => candidate.id === input.privilegeTemplate);
  if (template) {
    return normalizePrivilegeIds(template.privilegeIds, adminRole || template.adminRole);
  }

  if (existingRole?.privilegeIds?.length) {
    return normalizePrivilegeIds(existingRole.privilegeIds, adminRole);
  }

  return normalizePrivilegeIds(HOLDER_BASE_PRIVILEGES, adminRole);
}

function normalizePrivilegeIds(value = [], adminRole = false) {
  const selected = normalizeArray(value).filter((privilegeId) => ALL_PRIVILEGE_IDS.includes(privilegeId));
  const base = adminRole ? ADMIN_BASE_PRIVILEGES : HOLDER_BASE_PRIVILEGES;
  return [...new Set([...base, ...selected])];
}

/**
 * The four colours a holder sees, in the order they matter.
 *
 * Primary and accent are what the wallet paints the organization with;
 * background and text are what it reads against. Named here once because the
 * form, the preview and the stored record all have to agree on them.
 */
const BRAND_COLOR_FIELDS = Object.freeze([
  { role: 'primary', key: 'primaryColor', name: 'primaryColor', inputId: 'primaryColor', label: 'Primary' },
  { role: 'accent', key: 'accentColor', name: 'accentColor', inputId: 'accentColor', label: 'Accent' },
  { role: 'background', key: 'backgroundColor', name: 'backgroundColor', inputId: 'backgroundColor', label: 'Background' },
  { role: 'text', key: 'textColor', name: 'textColor', inputId: 'textColor', label: 'Text' }
]);

function decorateRole(role = {}) {
  const normalized = normalizeRoleDefinition(role);
  return {
    ...normalized,
    adminRoleLabel: normalized.adminRole ? 'Admin role' : 'Scoped role',
    privilegeCount: normalized.privilegeIds.length,
    privilegeSummary: summarizePrivileges(normalized.privilegeIds),
    privilegeGroups: buildPrivilegeGroups(normalized.privilegeIds)
  };
}

function decorateRoleTemplate(template = {}) {
  return {
    ...template,
    adminRoleValue: template.adminRole ? 'true' : 'false',
    privilegeCsv: normalizePrivilegeIds(template.privilegeIds, template.adminRole).join(',')
  };
}

function buildPrivilegeGroups(selectedIds = []) {
  const selected = new Set(selectedIds);
  return PRIVILEGE_GROUPS.map((group) => ({
    ...group,
    privileges: group.privileges.map((privilege) => ({
      ...privilege,
      checked: selected.has(privilege.id)
    }))
  }));
}

function summarizePrivileges(privilegeIds = []) {
  const selected = new Set(privilegeIds);
  const groupNames = PRIVILEGE_GROUPS
    .filter((group) => group.privileges.some((privilege) => selected.has(privilege.id)))
    .map((group) => group.name);
  if (groupNames.length === 0) {
    return 'No privileges selected';
  }
  return groupNames.slice(0, 3).join(', ') + (groupNames.length > 3 ? ` +${groupNames.length - 3} more` : '');
}

function buildViewerAccess(workspace, subscription, state) {
  const email = normalizeEmail(subscription.email);
  const isOwner = normalizeEmail(workspace.ownerEmail) === email;
  const isAdminMember = isWorkspaceAdmin(workspace, subscription);
  const holderCredentials = state.credentials.filter(
    (credential) => normalizeEmail(credential.holderEmail) === email && credential.status !== 'revoked'
  );
  const assignedRoles = holderCredentials
    .flatMap((credential) => normalizeArray(credential.roleIds))
    .map((roleId) => state.roles.find((role) => role.id === roleId))
    .filter(Boolean)
    .map((role) => normalizeRoleDefinition(role));

  const privileges = new Set(HOLDER_BASE_PRIVILEGES);
  if (isAdminMember) {
    for (const privilegeId of ADMIN_BASE_PRIVILEGES) {
      privileges.add(privilegeId);
    }
  }
  for (const role of assignedRoles) {
    const rolePrivileges = role.adminRole ? ADMIN_BASE_PRIVILEGES : role.privilegeIds;
    for (const privilegeId of rolePrivileges) {
      privileges.add(privilegeId);
    }
  }

  const has = (privilegeId) => privileges.has(privilegeId);
  const hasAny = (privilegeIds) => privilegeIds.some((privilegeId) => privileges.has(privilegeId));
  const canAdminister = isAdminMember || assignedRoles.some((role) => role.adminRole);
  const canManagePeople = hasAny(['credentials.issue', 'credentials.update', 'credentials.revoke', 'roles.assign']);
  const canViewPeople = canManagePeople || hasAny(['people.view', 'credentials.view.all']);
  const canViewAllCredentials = canViewPeople || canAdminister;
  const canManageCredentials = hasAny(['credentials.issue', 'credentials.update', 'credentials.revoke']);
  const canViewRoles = hasAny(['roles.view', 'roles.manage', 'roles.assign']);
  const canManageRoles = has('roles.manage');
  const canApproveWalletRecovery = has('wallet.recovery.approve');
  const canViewClaims = hasAny(['claims.view.all', 'claims.manage', 'claims.request']);
  const canManageClaims = has('claims.manage');
  const canViewOrgChart = hasAny(['orgchart.view', 'orgchart.manage']);
  const canManageOrgChart = has('orgchart.manage');
  const canViewBranding = hasAny(['branding.view', 'branding.manage']);
  const canManageBranding = has('branding.manage');
  const canViewIntegrations = hasAny(['integrations.view', 'integrations.manage']);
  const canManageIntegrations = has('integrations.manage');
  const canViewConnectedApps = hasAny(['connectedApps.view', 'connectedApps.manage', 'connectedApps.logs.view']);
  const canManageConnectedApps = has('connectedApps.manage');
  const canManageConnectedAppCredentials = hasAny(['connectedApps.manage', 'connectedApps.credentials.manage']);
  const canExportConnectedAppLogs = has('connectedApps.logs.export');
  const canViewOrgLedger = has('ledger.view.org');
  const canManageAdminAssurance = has('admin.assurance.manage');

  return {
    email,
    isOwner,
    isWorkspaceAdmin: isAdminMember,
    canAdminister,
    assignedRoles,
    assignedRoleLabels: assignedRoles.map((role) => role.name),
    holderCredentialCount: holderCredentials.length,
    privilegeIds: [...privileges],
    privilegeSummary: summarizePrivileges([...privileges]),
    canSeeAdminProfile: canAdminister || canViewPeople,
    canViewAllCredentials,
    canViewPeople,
    canManagePeople,
    canManageCredentials,
    canViewRoles,
    canManageRoles,
    canApproveWalletRecovery,
    canViewClaims,
    canManageClaims,
    canViewConfiguration: canViewRoles || canViewClaims,
    canManageConfiguration: canManageRoles || canManageClaims,
    canViewOrgChart,
    canManageOrgChart,
    canViewBranding,
    canManageBranding,
    canViewIntegrations,
    canManageIntegrations,
    canViewConnectedApps,
    canManageConnectedApps,
    canManageConnectedAppCredentials,
    canExportConnectedAppLogs,
    canViewOrgLedger,
    canManageAdminAssurance,
    modeLabel: canAdminister ? 'Administrator workspace' : canViewPeople ? 'Privileged contributor workspace' : 'Credential holder workspace',
    nextActionTitle: canAdminister
      ? 'Review people, claims, roles, and integrations from the blade menu.'
      : canManagePeople
        ? 'Start with People to manage holder invitations assigned to your role.'
        : 'Start with My Credential to review your claims, roles, and wallet activity.',
    nextActionAdvice: canAdminister
      ? 'Use roles for privileges, claims for data, and integrations for systems. Keep admin roles narrow and use wallet challenges for high-risk changes.'
      : canViewPeople
        ? 'You can see more than a standard holder, but some configuration actions remain hidden unless your role includes those privileges.'
        : 'Your view is intentionally limited to your own credential, consented claims, and ledger evidence for this organization.'
  };
}

function buildBladeNavSections(viewer, adminProfile = null) {
  const sections = [
    {
      label: 'Overview',
      items: [
        {
          key: 'dashboard',
          href: '#dashboard-overview',
          label: 'Dashboard',
          description: 'Home',
          icon: '01',
          visible: true
        },
        {
          key: 'people',
          href: '#credential-admin',
          label: viewer.canViewAllCredentials ? 'People' : 'My credential',
          description: viewer.canViewAllCredentials ? 'Users' : 'Mine',
          icon: '02',
          visible: true
        },
        {
          key: 'credentials',
          href: '#credentials-issuance',
          label: 'Credentials',
          description: 'Issue',
          icon: '03',
          visible: viewer.canManageCredentials
        }
      ]
    },
    {
      label: 'Configuration',
      items: [
        {
          key: 'roles',
          href: '#roles-management',
          label: 'Roles',
          description: 'RBAC',
          icon: '04',
          visible: viewer.canViewRoles
        },
        {
          key: 'claims',
          href: '#claims-management',
          label: 'Claims',
          description: 'Data',
          icon: '05',
          visible: viewer.canViewClaims
        },
        {
          key: 'org-structure',
          href: '#org-structure',
          label: 'Org chart',
          description: 'Units',
          icon: '06',
          visible: viewer.canViewOrgChart
        },
        {
          key: 'branding',
          href: '#org-branding',
          label: 'Branding',
          description: 'Theme',
          icon: '07',
          visible: viewer.canViewBranding
        }
      ]
    },
    {
      label: 'Assurance',
      items: [
        {
          key: 'connected-apps',
          href: '#connected-apps',
          label: 'Connected apps',
          description: 'Relying parties',
          icon: '08',
          visible: viewer.canViewConnectedApps
        },
        {
          key: 'platforms',
          href: '#identity-platforms',
          label: 'Integrations',
          description: 'IdP',
          icon: '09',
          visible: viewer.canViewIntegrations
        },
        {
          key: 'issuer-orgs',
          href: '#issuer-orgs',
          label: 'Issuer orgs',
          description: 'Wallet',
          icon: '10',
          visible: viewer.canViewIntegrations
        },
        {
          key: 'wallet-recovery',
          href: '#wallet-recovery',
          label: 'Wallet recovery',
          description: 'Approvals',
          icon: 'R',
          visible: viewer.canApproveWalletRecovery
        },
        {
          key: 'wallet-events',
          href: '#wallet-challenge-events',
          label: 'Wallet events',
          description: 'Audit',
          icon: '11',
          visible: true
        },
        {
          key: 'ledger',
          href: '#external-wallet-ledger',
          label: viewer.canViewOrgLedger ? 'App ledger' : 'My ledger',
          description: 'Apps',
          icon: '12',
          visible: true
        },
        {
          key: 'admin-verification',
          href: '#admin-verification',
          label: 'Admin verification',
          description: 'IDV',
          icon: '13',
          statusTone: adminProfile?.isVerified ? 'success' : 'warning',
          statusLabel: adminProfile?.isVerified ? 'Profile validated' : 'Verification required',
          visible: viewer.canManageAdminAssurance
        },
        {
          key: 'settings',
          href: '#workspace-settings',
          label: 'Settings',
          description: 'Policy',
          icon: '14',
          visible: viewer.canAdminister
        }
      ]
    }
  ];

  return sections
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => item.visible)
    }))
    .filter((section) => section.items.length > 0);
}

function buildBladeNavItems(viewer, adminProfile = null) {
  return buildBladeNavSections(viewer, adminProfile).flatMap((section) => section.items);
}

function normalizeOrgUnits(state) {
  const units = Array.isArray(state.orgUnits) ? state.orgUnits : [];
  const root = units.find((unit) => unit.id === 'unit-root') || defaultOrgUnits(state.organizationName)[0];
  root.name = root.name || state.organizationName || 'Organization';
  root.parentId = '';
  root.avatarDataUrl = normalizeDataUrl(root.avatarDataUrl);
  root.roleIds = normalizeArray(root.roleIds).filter((roleId) => state.roles.some((role) => role.id === roleId));
  root.claimKeys = normalizeClaimSelection(state.claimDefinitions, root.claimKeys, state.claimDefinitions.map((claim) => claim.key));

  const seen = new Set(['unit-root']);
  const normalized = [root];
  for (const unit of units) {
    if (!unit || unit.id === 'unit-root' || seen.has(unit.id)) {
      continue;
    }
    seen.add(unit.id);
    normalized.push({
      id: unit.id,
      name: normalizeText(unit.name, 120) || 'Division',
      parentId: units.some((candidate) => candidate.id === unit.parentId) ? unit.parentId : 'unit-root',
      description: normalizeText(unit.description, 300),
      avatarDataUrl: normalizeDataUrl(unit.avatarDataUrl),
      roleIds: normalizeArray(unit.roleIds).filter((roleId) => state.roles.some((role) => role.id === roleId)),
      claimKeys: normalizeClaimSelection(state.claimDefinitions, unit.claimKeys, []),
      createdAt: unit.createdAt || new Date().toISOString(),
      updatedAt: unit.updatedAt || new Date().toISOString()
    });
  }
  return normalized;
}

function normalizeCredential(credential, state) {
  const now = new Date().toISOString();
  credential.personType = normalizePersonType(credential.personType);
  credential.divisionId = normalizeOrgUnitId(state, credential.divisionId);
  credential.inviteTtlDays = normalizeInviteTtlDays(credential.inviteTtlDays);
  credential.inviteExpiresAt =
    credential.inviteExpiresAt || addDays(credential.invitedAt || credential.createdAt || now, credential.inviteTtlDays).toISOString();
  credential.consent = normalizeConsent(credential, state);
  return credential;
}

function normalizeAdminIdentityVerifications(value = {}) {
  const normalized = {};
  for (const [email, record] of Object.entries(value || {})) {
    const normalizedEmail = normalizeEmail(email || record?.email);
    if (!normalizedEmail) {
      continue;
    }
    normalized[normalizedEmail] = {
      email: normalizedEmail,
      status: ['pending', 'verified', 'review_required', 'revoked'].includes(record.status) ? record.status : 'pending',
      provider: normalizeText(record.provider || 'mock-open-source-face-match', 120),
      assuranceLevel: normalizeText(record.assuranceLevel || 'unverified', 120),
      score: typeof record.score === 'number' ? record.score : null,
      idImageHash: normalizeText(record.idImageHash, 160),
      faceImageHash: normalizeText(record.faceImageHash, 160),
      submittedAt: record.submittedAt || null,
      verifiedAt: record.verifiedAt || null,
      updatedAt: record.updatedAt || record.submittedAt || new Date().toISOString()
    };
  }
  return normalized;
}

function normalizeConsent(credential, state) {
  const existing = credential.consent || {};
  const fallbackRequested = normalizeClaimSelection(state.claimDefinitions, existing.requestedClaimKeys);
  const sharedClaims = {};
  for (const key of Object.keys(existing.sharedClaims || {})) {
    if (state.claimDefinitions.some((claim) => claim.key === key)) {
      sharedClaims[key] = normalizeText(existing.sharedClaims[key], 500);
    }
  }
  return {
    status: ['requested', 'granted', 'revoked'].includes(existing.status) ? existing.status : 'requested',
    requestedClaimKeys: normalizeClaimSelection(state.claimDefinitions, existing.requestedClaimKeys, fallbackRequested),
    sharedClaims,
    deltaClaims: normalizeArray(existing.deltaClaims).filter((key) => state.claimDefinitions.some((claim) => claim.key === key)),
    requestedAt: existing.requestedAt || credential.invitedAt || credential.createdAt || new Date().toISOString(),
    grantedAt: existing.grantedAt || null
  };
}

function buildPeopleTable(credentials, query = {}, adminProfile = null, state = null) {
  const search = normalizeText(query.peopleSearch, 120).toLowerCase();
  const status = ['all', 'invited', 'active', 'revoked'].includes(query.peopleStatus) ? query.peopleStatus : 'all';
  const personType = PERSON_TYPES.some((candidate) => candidate.id === query.peopleType) ? query.peopleType : 'all';
  const division = state?.orgUnits?.some((candidate) => candidate.id === query.peopleDivision) ? query.peopleDivision : 'all';
  const sort = ['displayName', 'holderEmail', 'status', 'divisionName', 'inviteExpiresAt', 'consent'].includes(query.peopleSort)
    ? query.peopleSort
    : 'displayName';
  const direction = query.peopleDir === 'desc' ? 'desc' : 'asc';
  const pageSize = 8;

  // The administrator's own credential is shown on their profile row rather
  // than as a second row for the same person. Only when that row is actually in
  // the table: with no profile row, the credential is the only thing that would
  // represent them, and hiding it would lose them from People entirely.
  const ownCredentialId = adminProfile?.ownCredentialId || null;

  let credentialRows = credentials.filter((credential) => {
    if (ownCredentialId && credential.id === ownCredentialId) {
      return false;
    }
    const matchesStatus = status === 'all' || credential.status === status;
    const matchesType = personType === 'all' || credential.personType === personType;
    const matchesDivision = division === 'all' || credential.divisionId === division;
    const searchable = [
      credential.displayName,
      credential.holderEmail,
      credential.divisionName,
      credential.statusLabel,
      credential.roleLabels.join(' ')
    ]
      .join(' ')
      .toLowerCase();
    const matchesSearch = !search || searchable.includes(search);
    return matchesStatus && matchesType && matchesDivision && matchesSearch;
  });

  credentialRows = credentialRows.sort((left, right) => comparePeople(left, right, sort, direction));
  const adminRow = adminProfile && adminMatchesPeopleFilters(adminProfile, { search, status, personType, division }) ? adminProfile : null;
  const rows = adminRow ? [adminRow, ...credentialRows] : credentialRows;
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(Math.max(Number.parseInt(query.peoplePage || '1', 10) || 1, 1), pageCount);
  const start = (page - 1) * pageSize;
  const pagedRows = rows.slice(start, start + pageSize);
  const filters = { peopleSearch: search, peopleStatus: status, peopleType: personType, peopleDivision: division, peopleSort: sort, peopleDir: direction };

  return {
    rows: pagedRows,
    // One entry per person: the profile row stands in for the owner's own
    // credential, so that credential is not counted a second time.
    totalCount: credentials.length + (adminProfile ? 1 : 0) - (ownCredentialId ? 1 : 0),
    filteredCount: rows.length,
    empty: rows.length === 0,
    search,
    status,
    personType,
    division,
    sort,
    direction,
    page,
    pageCount,
    pageSummary: `${rows.length === 0 ? 0 : start + 1}-${Math.min(start + pageSize, rows.length)} of ${rows.length}`,
    hasPrevious: page > 1,
    hasNext: page < pageCount,
    previousUrl: buildPeopleUrl(filters, { peoplePage: page - 1 }),
    nextUrl: buildPeopleUrl(filters, { peoplePage: page + 1 }),
    sortLinks: {
      displayName: buildPeopleUrl(filters, nextSort(sort, direction, 'displayName')),
      holderEmail: buildPeopleUrl(filters, nextSort(sort, direction, 'holderEmail')),
      status: buildPeopleUrl(filters, nextSort(sort, direction, 'status')),
      divisionName: buildPeopleUrl(filters, nextSort(sort, direction, 'divisionName')),
      inviteExpiresAt: buildPeopleUrl(filters, nextSort(sort, direction, 'inviteExpiresAt')),
      consent: buildPeopleUrl(filters, nextSort(sort, direction, 'consent'))
    },
    statusOptions: [
      { value: 'all', label: 'All statuses', selected: status === 'all' },
      { value: 'invited', label: 'Invited', selected: status === 'invited' },
      { value: 'active', label: 'Active', selected: status === 'active' },
      { value: 'revoked', label: 'Revoked', selected: status === 'revoked' }
    ],
    personTypeOptions: [
      { value: 'all', label: 'All people', selected: personType === 'all' },
      ...PERSON_TYPES.map((candidate) => ({
        value: candidate.id,
        label: candidate.name,
        selected: personType === candidate.id
      }))
    ],
    divisionOptions: [
      { value: 'all', label: 'All divisions', selected: division === 'all' },
      ...(state
        ? buildOrgUnitOptions(state, division).map((unit) => ({
            value: unit.id,
            label: unit.indentedName,
            selected: division === unit.id
          }))
        : [])
    ]
  };
}

/**
 * Hang the administrator's own credential off their People profile.
 *
 * The profile row is the person; the credential is what their wallet holds. One
 * row, with the credential named on it, so "do I hold a credential in my own
 * organization?" is answerable from the list rather than only from the count.
 * Mutates in place because the profile object is built fresh per request.
 */
function attachOwnCredential(adminProfile, credentials = []) {
  if (!adminProfile) {
    return adminProfile;
  }
  const email = normalizeEmail(adminProfile.holderEmail);
  const own = credentials.find(
    (credential) => normalizeEmail(credential.holderEmail) === email && credential.status !== 'revoked'
  );

  adminProfile.ownCredentialId = own ? own.id : null;
  adminProfile.hasOwnCredential = Boolean(own);
  adminProfile.ownCredential = own
    ? {
        id: own.id,
        status: own.status,
        statusLabel: own.statusLabel,
        walletId: own.walletId || null,
        bindingModeLabel: own.bindingModeLabel || null,
        detailModalId: own.detailModalId
      }
    : null;
  // What the row says about it. An invited credential is waiting on the wallet,
  // which is a thing to do and should not read like a finished state.
  adminProfile.ownCredentialLabel = own
    ? own.status === 'active'
      ? 'Holds a credential'
      : 'Credential awaiting wallet'
    : null;
  return adminProfile;
}

function adminMatchesPeopleFilters(adminProfile, filters) {
  const matchesStatus = filters.status === 'all' || filters.status === adminProfile.status;
  const matchesType = filters.personType === 'all' || filters.personType === adminProfile.personType;
  const matchesDivision = filters.division === 'all' || filters.division === adminProfile.divisionId;
  const searchable = [
    adminProfile.displayName,
    adminProfile.holderEmail,
    adminProfile.divisionName,
    adminProfile.statusLabel,
    adminProfile.roleLabels.join(' ')
  ]
    .join(' ')
    .toLowerCase();
  const matchesSearch = !filters.search || searchable.includes(filters.search);
  return matchesStatus && matchesType && matchesDivision && matchesSearch;
}

function buildAdminProfile(workspace, subscription, state) {
  const email = normalizeEmail(subscription.email);
  const membership = (workspace.members || []).find((member) => normalizeEmail(member.email) === email);
  const registeredAt = membership?.addedAt || subscription.createdAt || workspace.createdAt || state.createdAt || new Date().toISOString();
  const verification = state.adminIdentityVerifications[email] || {
    email,
    status: 'pending',
    provider: 'mock-open-source-face-match',
    assuranceLevel: 'unverified',
    score: null,
    submittedAt: null,
    verifiedAt: null
  };
  const daysOpen = Math.max(0, Math.floor((Date.now() - new Date(registeredAt).getTime()) / (24 * 60 * 60 * 1000)));
  const daysRemaining = Math.max(0, 30 - daysOpen);
  const isVerified = verification.status === 'verified';
  const policy = normalizeOrgPolicy(state.policy);
  const verifiedAt = verification.verifiedAt || verification.updatedAt || null;
  const nextValidationAt = policy.adminRevalidationEnabled && verifiedAt
    ? addMonths(verifiedAt, policy.adminRevalidationMonths).toISOString()
    : null;

  return {
    id: `admin-${crypto.createHash('sha1').update(email).digest('hex').slice(0, 12)}`,
    isAdminProfile: true,
    isOwnerAdmin: normalizeEmail(workspace.ownerEmail) === email,
    detailModalId: 'admin-profile-detail',
    editModalId: 'admin-identity-verification',
    inviteModalId: 'admin-identity-verification',
    revokeModalId: '',
    displayName: subscription.role || 'Organization administrator',
    holderEmail: email,
    personType: 'administrator',
    personTypeLabel: 'Administrator',
    divisionId: 'unit-root',
    divisionName: workspace.organization || state.organizationName,
    roleLabels: [normalizeEmail(workspace.ownerEmail) === email ? 'Original Subscriber' : 'Co-admin', 'Organization Admin'],
    status: 'active',
    statusLabel: isVerified ? 'Admin / Validated' : 'Admin / Verification Due',
    statusClass: isVerified ? 'active' : 'invited',
    inviteExpiresLabel: 'Not applicable',
    inviteExpired: false,
    consentStatusLabel: isVerified ? 'Profile validated' : 'ID verification due',
    verification,
    isVerified,
    verificationStatusLabel: isVerified ? 'Profile validated' : 'Verification required',
    verificationDaysRemaining: daysRemaining,
    verificationDeadlineLabel: formatDate(addDays(registeredAt, 30).toISOString()),
    lastValidatedLabel: verifiedAt ? formatDateTime(verifiedAt) : 'Not validated yet',
    nextValidationDueLabel: nextValidationAt ? formatDate(nextValidationAt) : 'Re-validation disabled',
    revalidationEnabled: policy.adminRevalidationEnabled,
    revalidationMonths: policy.adminRevalidationMonths,
    // Whether there is anything to do right now. A validated profile with no
    // re-validation due needs no action, and the People table was offering
    // "Verify" to an administrator who had just finished verifying — which
    // reads as "that did not work, do it again".
    revalidationDue: Boolean(
      isVerified && nextValidationAt && Date.parse(nextValidationAt) <= Date.now()
    ),
    needsVerification: !isVerified,
    showVerificationBanner: !isVerified,
    createdAt: registeredAt
  };
}

async function buildCredentialInvitation(workspace, credential, options = {}) {
  const publicBaseUrl = (options.publicBaseUrl || await baseUrlForWorkspace(workspace.id)).replace(/\/$/, '');
  const walletParams = new URLSearchParams({
    organization_id: workspace.id,
    organization_name: workspace.organization || credential.organizationName || 'Vanguard organization',
    credential_id: credential.id,
    holder_email: credential.holderEmail || '',
    expires_at: credential.inviteExpiresAt || '',
    vanguard_web_app_url: publicBaseUrl
  });
  // Wallet-ID-bound invites (mode 1) carry the ID so the wallet can reject an
  // invitation addressed to a different holder before contacting the server.
  if (credential.walletId) {
    walletParams.set('wallet_id', credential.walletId);
  }
  if (credential.bindingMode) {
    walletParams.set('binding_mode', credential.bindingMode);
  }
  const inviteUrl = `${config.app.walletUrlScheme}://credential-invite?${walletParams.toString()}`;
  const webInviteUrl = `${publicBaseUrl}/wallet/credential-invitations/${encodeURIComponent(credential.id)}?organizationId=${encodeURIComponent(workspace.id)}`;
  const invitePayload = {
    credentialId: credential.id,
    holderEmail: credential.holderEmail,
    walletId: credential.walletId || null,
    bindingMode: credential.bindingMode || null,
    organizationId: workspace.id,
    organizationName: workspace.organization || credential.organizationName || 'Vanguard organization',
    personType: credential.personType,
    roleIds: credential.roleIds || [],
    requestedClaimKeys: credential.consent?.requestedClaimKeys || credential.requestedClaimKeys || [],
    expiresAt: credential.inviteExpiresAt || '',
    inviteUrl,
    webInviteUrl
  };
  return {
    inviteUrl,
    webInviteUrl,
    inviteQrCodeDataUrl: await QRCode.toDataURL(inviteUrl, { margin: 1, width: 360 }),
    invitePayloadJson: JSON.stringify(invitePayload, null, 2)
  };
}

function comparePeople(left, right, sort, direction) {
  const leftValue = peopleSortValue(left, sort);
  const rightValue = peopleSortValue(right, sort);
  const comparison = String(leftValue).localeCompare(String(rightValue), undefined, { sensitivity: 'base' });
  return direction === 'desc' ? comparison * -1 : comparison;
}

function peopleSortValue(credential, sort) {
  if (sort === 'consent') {
    return credential.consent?.status || '';
  }
  return credential[sort] || '';
}

function nextSort(currentSort, currentDirection, nextColumn) {
  return {
    peopleSort: nextColumn,
    peopleDir: currentSort === nextColumn && currentDirection === 'asc' ? 'desc' : 'asc',
    peoplePage: 1
  };
}

function buildPeopleUrl(filters, overrides = {}) {
  const params = new URLSearchParams();
  const merged = { ...filters, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined && value !== null && value !== '' && value !== 'all') {
      params.set(key, value);
    }
  }
  const query = params.toString();
  return `${query ? `?${query}` : '?'}#people-directory`;
}

function buildOrgUnitOptions(state, selectedId = '') {
  return buildOrgChartNodes(state).map((unit) => ({
    ...unit,
    selected: (selectedId || 'unit-root') === unit.id,
    indentedName: `${'-- '.repeat(unit.depth)}${unit.name}`
  }));
}

function buildOrgUnitOptionsForUnits(units = [], excludedId = '', selectedId = '') {
  const childrenByParent = new Map();
  for (const unit of units) {
    const parent = unit.parentId || '';
    if (!childrenByParent.has(parent)) {
      childrenByParent.set(parent, []);
    }
    childrenByParent.get(parent).push(unit);
  }

  const excluded = new Set();
  const markExcluded = (unitId) => {
    if (!unitId || excluded.has(unitId)) {
      return;
    }
    excluded.add(unitId);
    for (const child of childrenByParent.get(unitId) || []) {
      markExcluded(child.id);
    }
  };
  markExcluded(excludedId);

  const options = [];
  const visit = (unit, depth) => {
    if (!excluded.has(unit.id)) {
      options.push({
        id: unit.id,
        name: unit.name,
        depth,
        selected: (selectedId || 'unit-root') === unit.id,
        indentedName: `${'-- '.repeat(depth)}${unit.name}`
      });
      for (const child of (childrenByParent.get(unit.id) || []).sort((left, right) => left.name.localeCompare(right.name))) {
        visit(child, depth + 1);
      }
    }
  };

  const root = units.find((unit) => unit.id === 'unit-root') || units[0];
  if (root) {
    visit(root, 0);
  }
  return options;
}

function buildOrgChartNodes(state, decoratedCredentials = []) {
  const childrenByParent = new Map();
  for (const unit of state.orgUnits) {
    const parent = unit.parentId || '';
    if (!childrenByParent.has(parent)) {
      childrenByParent.set(parent, []);
    }
    childrenByParent.get(parent).push(unit);
  }

  const nodes = [];
  const visit = (unit, depth, path) => {
    const roleLabels = normalizeArray(unit.roleIds)
      .map((roleId) => state.roles.find((role) => role.id === roleId)?.name)
      .filter(Boolean);
    const claimLabels = normalizeArray(unit.claimKeys)
      .map((key) => state.claimDefinitions.find((claim) => claim.key === key)?.label || key)
      .filter(Boolean);
    const people = decoratedCredentials
      .filter((credential) => credential.divisionId === unit.id)
      .sort((left, right) => left.displayName.localeCompare(right.displayName))
      .map((credential) => ({
        id: credential.id,
        displayName: credential.displayName,
        holderEmail: credential.holderEmail,
        personTypeLabel: credential.personTypeLabel,
        status: credential.status,
        statusLabel: credential.statusLabel,
        roleLabels: credential.roleLabels,
        detailModalId: credential.detailModalId,
        initials: initialsFromName(credential.displayName || credential.holderEmail)
      }));
    nodes.push({
      ...unit,
      depth,
      path: [...path, unit.name].join(' / '),
      initials: initialsFromName(unit.name),
      avatarDataUrl: normalizeDataUrl(unit.avatarDataUrl),
      roleLabels,
      claimLabels,
      availableRoles: state.roles.map((role) => ({
        ...role,
        checked: normalizeArray(unit.roleIds).includes(role.id)
      })),
      availableClaims: state.claimDefinitions.map((claim) => ({
        ...claim,
        checked: normalizeArray(unit.claimKeys).includes(claim.key)
      })),
      parentOptions: buildOrgUnitOptionsForUnits(state.orgUnits, unit.id, unit.parentId || 'unit-root'),
      credentialCount: state.credentials.filter((credential) => credential.divisionId === unit.id).length,
      people,
      hasPeople: people.length > 0,
      detailModalId: `org-unit-detail-${unit.id}`,
      updateModalId: `org-unit-detail-${unit.id}`,
      canDelete: unit.id !== 'unit-root' && people.length === 0,
      deleteBlocked: unit.id !== 'unit-root' && people.length > 0,
      peopleFilterUrl: buildPeopleUrl({ peopleDivision: unit.id }, { peoplePage: 1 })
    });
    for (const child of (childrenByParent.get(unit.id) || []).sort((left, right) => left.name.localeCompare(right.name))) {
      visit(child, depth + 1, [...path, unit.name]);
    }
  };

  const root = state.orgUnits.find((unit) => unit.id === 'unit-root') || state.orgUnits[0];
  if (root) {
    visit(root, 0, []);
  }
  return nodes;
}

function buildOrgChartData(state, orgChartNodes, credentials) {
  const divisionNodes = orgChartNodes.map((unit) => ({
    id: unit.id,
    parentId: unit.parentId || '',
    type: 'division',
    name: unit.name,
    path: unit.path,
    description: unit.description || (unit.id === 'unit-root' ? 'Root organization' : ''),
    initials: unit.initials,
    avatarDataUrl: unit.avatarDataUrl,
    credentialCount: unit.credentialCount,
    roleLabels: unit.roleLabels,
    claimLabels: unit.claimLabels,
    modalId: unit.detailModalId,
    depth: unit.depth
  }));

  const personNodes = credentials.map((credential) => ({
    id: `person-${credential.id}`,
    parentId: normalizeOrgUnitId(state, credential.divisionId),
    type: 'person',
    name: credential.displayName,
    path: credential.holderEmail,
    description: credential.personTypeLabel,
    initials: initialsFromName(credential.displayName || credential.holderEmail),
    status: credential.status,
    statusLabel: credential.statusLabel,
    roleLabels: credential.roleLabels,
    claimLabels: [],
    modalId: credential.detailModalId,
    credentialId: credential.id
  }));

  return [...divisionNodes, ...personNodes];
}

function buildOrgChartStats(state, orgChartNodes, credentials) {
  return {
    divisionCount: Math.max(0, orgChartNodes.length - 1),
    holderCount: credentials.length,
    roleCount: state.roles.length,
    inheritedClaimCount: state.claimDefinitions.length
  };
}

function buildOrgChartLevels(state) {
  const levels = [];
  for (const node of buildOrgChartNodes(state)) {
    if (!levels[node.depth]) {
      levels[node.depth] = [];
    }
    levels[node.depth].push(node);
  }
  return levels.map((nodes, index) => ({
    depth: index,
    nodes
  }));
}

function isDescendantOrgUnit(state, candidateId, ancestorId) {
  let current = state.orgUnits.find((unit) => unit.id === candidateId);
  while (current) {
    if (current.parentId === ancestorId) {
      return true;
    }
    current = state.orgUnits.find((unit) => unit.id === current.parentId);
  }
  return false;
}

function normalizeArray(value) {
  if (Array.isArray(value)) {
    return value;
  }
  return value ? [value] : [];
}

function normalizeBoolean(value) {
  return value === true || value === 'true' || value === 'yes' || value === 'on' || value === '1';
}

function normalizeEmail(value = '') {
  return String(value).trim().toLowerCase();
}

function normalizeText(value = '', max = 400) {
  return String(value || '').trim().slice(0, max);
}

function normalizeDataUrl(value = '') {
  const text = normalizeText(value, 1200000);
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(text) ? text : '';
}

function initialsFromName(value = '') {
  const words = normalizeText(value, 120)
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

function normalizeClaimKey(value = '') {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_]/g, '')
    .slice(0, 60);
}

function normalizeClaimSelection(claimDefinitions, value, fallback) {
  const requested = normalizeArray(value).filter((key) => claimDefinitions.some((claim) => claim.key === key));
  if (requested.length > 0) {
    return [...new Set(requested)];
  }
  if (Array.isArray(fallback)) {
    return fallback.filter((key) => claimDefinitions.some((claim) => claim.key === key));
  }
  return claimDefinitions.filter((claim) => claim.required).map((claim) => claim.key);
}

// The role an invitation gets when the issuer picked none: the one that
// matches the person type, if the organization still has it. Administrator
// deliberately maps to nothing — admin eligibility is granted, never assumed.
function defaultRoleIds(state, requested, personType) {
  const valid = requested.filter((roleId) => state.roles.some((role) => role.id === roleId));
  if (valid.length > 0 || personType === 'administrator') {
    return valid;
  }
  const match = state.roles.find((role) => role.id === `role-${personType}`)
    || state.roles.find((role) => role.name.toLowerCase() === personType);
  return match ? [match.id] : [];
}

// "jordan.smith@example.com" → "Jordan Smith". Good enough for a directory
// entry the holder can correct later; far better than a blank.
function displayNameFromEmail(email = '') {
  const local = String(email).split('@')[0] || '';
  return local
    .split(/[._\-+]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function normalizePersonType(value = '') {
  const normalized = String(value || '').trim();
  return PERSON_TYPES.some((personType) => personType.id === normalized) ? normalized : 'employee';
}

function personTypeLabel(value = '') {
  return PERSON_TYPES.find((personType) => personType.id === value)?.name || 'Employee';
}

function normalizeOrgUnitId(state, value = '') {
  const normalized = String(value || '').trim();
  return state.orgUnits.some((unit) => unit.id === normalized) ? normalized : 'unit-root';
}

function normalizeInviteTtlDays(value) {
  const parsed = Number.parseInt(value || String(DEFAULT_INVITE_TTL_DAYS), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_INVITE_TTL_DAYS;
  }
  return Math.min(parsed, MAX_INVITE_TTL_DAYS);
}

function normalizeLedgerRetentionDays(value) {
  const parsed = Number.parseInt(value || String(DEFAULT_LEDGER_RETENTION_DAYS), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_LEDGER_RETENTION_DAYS;
  }
  return Math.min(parsed, MAX_LEDGER_RETENTION_DAYS);
}

function normalizeAdminRevalidationMonths(value) {
  const parsed = Number.parseInt(value || String(DEFAULT_ADMIN_REVALIDATION_MONTHS), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_ADMIN_REVALIDATION_MONTHS;
  }
  return Math.min(parsed, MAX_ADMIN_REVALIDATION_MONTHS);
}

function addDays(value, days) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

function addMonths(value, months) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date;
}

function isInviteExpired(credential) {
  if (credential.status !== 'invited' || !credential.inviteExpiresAt) {
    return false;
  }
  return new Date(credential.inviteExpiresAt).getTime() < Date.now();
}

// A7 (configurable): when the issuer supplies an explicit level we honour it.
// Otherwise, in 'derive' mode the level is inferred from the credential's
// assurance claim and roles — hardware/YubiKey/passkey signals mean high, which
// is exactly what a Tier-1 self-service wallet recovery suspends.
function normalizeAssuranceLevel(value, context = {}) {
  if (['low', 'medium', 'high'].includes(value)) {
    return value;
  }

  const settings = config.assurance || {};
  if (settings.mode !== 'derive') {
    return settings.defaultLevel || 'medium';
  }

  const signals = (settings.highSignals || []).map((signal) => signal.toLowerCase());
  const claimValue = String(context.assuranceClaim || '').toLowerCase();
  if (claimValue && signals.some((signal) => claimValue.includes(signal))) {
    return 'high';
  }

  const rolePattern = String(settings.highRolePattern || '').trim();
  if (rolePattern) {
    const matcher = new RegExp(rolePattern, 'i');
    if ((context.roleNames || []).some((name) => matcher.test(String(name || '')))) {
      return 'high';
    }
  }

  return settings.defaultLevel || 'medium';
}

function bindingModeLabel(mode) {
  if (mode === 'wallet-id') {
    return 'Wallet ID bound';
  }
  if (mode === 'email') {
    return 'Email bound';
  }
  if (mode === 'phone') {
    return 'Phone bound';
  }
  return '';
}

function consentStatusLabel(status) {
  return (
    {
      requested: 'Consent requested',
      granted: 'Consent granted',
      revoked: 'Consent revoked'
    }[status] || 'Consent requested'
  );
}

function formatDate(value) {
  if (!value) {
    return 'Not set';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return 'Not set';
  }
  return date.toISOString().slice(0, 10);
}

function formatDateTime(value) {
  if (!value) {
    return 'Not set';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return 'Not set';
  }
  return date.toISOString().replace('T', ' ').slice(0, 16);
}

function normalizeColor(value = '', fallback = '#0f4fa8') {
  const color = String(value || '').trim();
  return /^#[0-9a-f]{6}$/i.test(color) ? color : fallback;
}

/**
 * 50-200% of the plate.
 *
 * Below half a logo is not a mark, it is a speck. Above 100 the plate crops
 * into the logo's own margin, which is what makes a mark with a lot of air
 * around it readable at 22px — the ceiling used to be 100 and a logo like
 * that stayed small whatever the slider said.
 */
function normalizeLogoScale(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isFinite(parsed)) {
    return Math.min(200, Math.max(50, parsed));
  }
  const previous = Number.parseInt(fallback, 10);
  return Number.isFinite(previous) ? Math.min(200, Math.max(50, previous)) : DEFAULT_LOGO_SCALE;
}

/** The three places a mark is drawn, each with its own trim. */
const LOGO_PLACES = Object.freeze(['panel', 'chip', 'switcher']);

function normalizeLogoScales(input = {}, previous = {}) {
  // Records written before the three existed carry one `logoScale`, which was
  // chosen against the panel; every place starts from it.
  const fallbackAll = Number.parseInt(previous.logoScale, 10);
  const stored = previous.logoScales || {};
  const scales = {};

  for (const place of LOGO_PLACES) {
    scales[place] = normalizeLogoScale(
      input[`logoScale_${place}`],
      stored[place] ?? (Number.isFinite(fallbackAll) ? fallbackAll : DEFAULT_LOGO_SCALE)
    );
  }
  return scales;
}

/**
 * Most marks are drawn with their own margin, so filling the plate edge to
 * edge is wrong more often than it is right.
 */
const DEFAULT_LOGO_SCALE = 82;

function normalizeLogoDataUrl(value = '') {
  const text = String(value || '').trim();
  if (!text) {
    return '';
  }
  return /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(text) && text.length < 900000 ? text : '';
}

// A favicon is tiny by nature; a PNG or ICO or SVG under 64 KB.
function normalizeFaviconDataUrl(value = '') {
  const text = String(value || '').trim();
  if (!text) {
    return '';
  }
  return /^data:image\/(png|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,/i.test(text) && text.length < 90000 ? text : '';
}

function booleanInput(value) {
  return ['1', 'true', 'on', 'yes'].includes(String(value || '').trim().toLowerCase());
}

function normalizeImageEvidence(value = '') {
  const text = String(value || '').trim();
  if (!text) {
    return '';
  }
  return /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(text) && text.length < 900000 ? text : '';
}

function hashEvidence(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function estimateLabFaceMatchScore(idImage, faceImage) {
  if (!idImage || !faceImage) {
    return 0;
  }
  const entropy = hashEvidence(`${idImage.slice(0, 80)}:${faceImage.slice(-80)}`);
  const decimal = Number.parseInt(entropy.slice(0, 2), 16) / 255;
  return Number((0.91 + decimal * 0.08).toFixed(2));
}

function normalizeDetectorScore(value) {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return Math.round(Math.min(0.99, Math.max(0, parsed)) * 100) / 100;
}

function combineLabFaceScores(matchScore, captureScore) {
  if (!captureScore) {
    return matchScore;
  }
  return Math.round((matchScore * 0.72 + captureScore * 0.28) * 100) / 100;
}

function statusLabel(status) {
  return (
    {
      invited: 'Invited',
      active: 'Accepted / Active',
      revoked: 'Revoked'
    }[status] || status
  );
}

function validationError(message) {
  const error = new Error(message);
  error.status = 422;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.status = 404;
  return error;
}


/**
 * How many credentials each workspace holds, keyed by workspace id.
 *
 * Counts every credential regardless of status: a revoked one still holds a
 * wallet binding and evidence, so it is capacity the plan is paying for.
 */
async function countCredentialsByWorkspace() {
  const states = await stateStore.read();
  const counts = new Map();

  for (const state of states) {
    normalizeState(state);
    counts.set(state.workspaceId, state.credentials.length);
  }

  return counts;
}

/**
 * How many credentials are bound to each Wallet ID, keyed by wallet.
 *
 * The wallet admin screen needs this to decide whether a wallet may be deleted
 * or must only be revoked, so it counts every credential a wallet holds
 * regardless of status — a revoked credential is still history.
 */
/**
 * Which registered wallets one organization has a stake in.
 *
 * A tenant administrator may withdraw a wallet that holds one of *their*
 * credentials, and no others — the deployment-wide register stays a platform
 * surface. Wallet IDs cover accepted credentials; holder addresses cover the
 * invited ones, which have no Wallet ID until the holder accepts.
 */
async function listWalletScopeForWorkspace(workspaceId) {
  const states = await stateStore.read();
  const state = states.find((record) => record.workspaceId === workspaceId);
  const walletCounts = new Map();
  const holderEmails = new Set();
  if (!state) {
    return { walletCounts, holderEmails };
  }

  normalizeState(state);
  for (const credential of state.credentials) {
    if (credential.walletId) {
      walletCounts.set(credential.walletId, (walletCounts.get(credential.walletId) || 0) + 1);
    }
    const email = normalizeEmail(credential.holderEmail);
    if (email) {
      holderEmails.add(email);
    }
  }

  return { walletCounts, holderEmails };
}

async function countCredentialsByWalletId() {
  const states = await stateStore.read();
  const counts = new Map();

  for (const state of states) {
    normalizeState(state);
    for (const credential of state.credentials) {
      const walletId = credential.walletId;
      if (!walletId) {
        continue;
      }
      counts.set(walletId, (counts.get(walletId) || 0) + 1);
    }
  }

  return counts;
}

module.exports = {
  acceptCoAdminChallenge,
  backfillAdminMemberships,
  getOrCreateState,
  holdsAdminRole,
  ORG_ADMIN_ROLE_ID,
  syncAdminMembership,
  displayNameFromEmail,
  PERSON_TYPES,
  countCredentialsByWalletId,
  countCredentialsByWorkspace,
  listBrandingByWorkspace,
  readLogoScale,
  listWalletScopeForWorkspace,
  assertOrgPrivilege,
  createClaimDefinition,
  createOrgUnit,
  createRole,
  deleteClaimDefinition,
  deleteOrgUnit,
  deleteRole,
  grantCredentialConsent,
  getCredentialInvitationView,
  hasCredentialMembershipForEmail,
  isWorkspaceAdmin,
  listCredentialMembershipsForEmail,
  getOrgAdminView,
  getViewerAccessForEmail,
  getOrganizationBranding,
  getOrganizationProfile,
  acceptCredentialInvitation,
  buildCredentialInvitation,
  listCredentialHoldersForOrganization,
  ensureOwnerCredential,
  getCredentialInvitationStatus,
  issueCredential,
  markCredentialAccepted,
  reissueCredentialInvitation,
  resetAllProfileValidations,
  resetCredentialProfileValidation,
  requestCredentialConsent,
  requestCoAdmin,
  revokeCoAdmin,
  revokeCredential,
  submitAdminIdentityVerification,
  updateBranding,
  updateClaimDefinition,
  updateCredentialProfile,
  updateOrgUnit,
  updateWorkspacePolicy,
  updateRole
};
