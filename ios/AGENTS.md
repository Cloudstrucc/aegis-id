# Aegis ID iOS Guidance

Use this guidance for work under `/ios`.

## Priorities

- keep wallet challenge flows explicit and trustworthy
- preserve approval and decline behavior
- keep passkey, WebAuthn, and YubiKey flows understandable
- preserve parity with the web platform where expected

## Passkey provider

`AegisPasskeyProvider` is a second target — an `ASCredentialProviderExtension`
that lets the wallet hold FIDO2 passkeys for **any** site, not just Aegis. See
[`docs/wallet-passkey-provider.md`](../docs/wallet-passkey-provider.md).

**It is not embedded in 1.0.** Registration still fails on a device, so the app
ships with no autofill entitlement, no `.appex` and the Passkeys screen hidden
behind `AegisWalletEnvironment.providesPasskeysForOtherServices`. The target and
every line of the implementation are still here; turning it back on is that
flag, the app entitlement, and two `project.pbxproj` entries — the embed build
file and the target dependency. The notes below apply the moment it is.

Two things that break it silently:

- **The extension is a different process.** It reads the App Group container and
  the shared keychain group, never the app's own sandbox. Every `.entitlements`
  file — all four app ones and the extension's — must carry both
  `group.ca.vanguardcs.aegisid.wallet` and the
  `…wallet.passkeys` keychain group. Drop one and the wallet lists passkeys it
  cannot use.
- **`ProvidesPasskeys` in the extension Info.plist.** Without it iOS treats the
  extension as a password provider and never sends it a passkey request.
- **`com.apple.developer.authentication-services.autofill-credential-provider`
  on the app *and* the extension.** Nothing local complains without it — the
  archive builds and signs, and App Store Connect rejects the upload with 90729.

Same-device only. Scanning a desktop passkey QR is the hybrid transport, which
is OS-owned with no third-party API — the interface says so rather than
appearing broken.

## Wallet identity and organization acceptance

Registration, recovery, contact changes and organization acceptance live in
`WalletStore+Identity.swift` as extensions on `WalletStore`, talking to the
product API through `WalletRegistrationClient` — never through ACA-Py, so they
work on deployments with no Aries lab.

**Accepting an organization invitation can return a credential to accept.**
`acceptOrganizationInvitation` is no longer fire-and-forget: its response
carries the founding administrator's own credential, issued by the server when
that wallet connected, and `acceptOwnCredential` accepts it in the same flow.
This is the only moment it can be accepted — there is no second QR for it and no
endpoint that lists pending invitations — so discarding the response body (it
used to decode `EmptyResponse`) would leave that credential unreachable from the
device forever. It is also recorded through
`recordAcceptedOwnCredential` as an accepted `.credential` transaction, because
the wallet lists what it holds from its transactions and one with no entry reads
as no credential at all. A `credentialOutcome` of `limit` means the customer's
plan is full, which is worth passing on; every other null outcome is not. See
[`docs/content/policy-configuration-and-enforcement/owner-credential.md`](../docs/content/policy-configuration-and-enforcement/owner-credential.md).

## Rules

- Do not fake security-sensitive flows.
- Be explicit about what is mock, lab, pilot, or production-ready.
- Preserve immutable decision history and organization context.
- Keep branding aligned with the product.
- Do not run tests unless explicitly asked.
