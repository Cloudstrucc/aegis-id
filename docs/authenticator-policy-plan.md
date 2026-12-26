# Restricting which authenticators an organization accepts

> Companion to [`wallet-passkey-provider.md`](wallet-passkey-provider.md) and
> [`ios-passkey-provider-plan.md`](ios-passkey-provider-plan.md). Those cover the
> wallet *being* a passkey provider. This covers an organization requiring that
> its people use it — a separate question with a separate answer.

## The ask

An organization wants its holders to use the Aegis wallet as their passkey, and
not a competing provider, for signing in to that organization's estate.

## What is and is not possible

**Where Aegis is the relying party — possible, and the right place for it.** For
signing in to Aegis itself, and to every connected app federating through Aegis
OIDC, Aegis decides what it accepts. Restricting once at Aegis covers everything
behind it. Architecture invariant 1.

**Where somebody else is the relying party — not possible, by anyone.** A holder
registering a passkey at their bank is in an exchange between the bank and the
authenticator; Aegis has no standing in it and cannot acquire one. An
organization wanting to force a provider on third-party sites needs MDM
restricting which credential providers a managed device enables. That is device
management, not a platform feature, and it should not be promised as one.

## The AAGUID route is closed

The obvious mechanism — allow-list the approved authenticators by AAGUID — was
offered as an adapter field, enforced nowhere, and removed in `c4b54a1` rather
than wired up. Three reasons, each sufficient:

1. **No AAGUID is returned.** All three registration paths ask for
   `attestationType: 'none'`. There is nothing to check a list against.
2. **It would block our own wallet.** Both Aegis wallets, as FIDO2 credential
   providers, correctly report sixteen zero bytes. An allow-list "of approved
   models" cannot contain the product's own wallet, so the control would exclude
   precisely the thing an organization is trying to mandate.
3. **There is no organization in scope at enrolment.** Passwordless enrolment
   registers a credential *before* any account or membership exists, so
   `tenant-access-service` has nothing to resolve a per-organization policy from.

Turning attestation on fixes only the first. `entra-wallet-integration-plan.md`
had already settled this as its open question 3: with attestation off, an AAGUID
list is a policy guide, not a security control.

## The route that stays open

Do not identify the *authenticator model*; identify the *enrolment path*. A
passkey registered through an Aegis flow that also binds a Wallet ID is known to
be the wallet, on the platform's own evidence, with no reliance on what the
authenticator says about itself. The pieces already exist — wallet binding,
Wallet IDs, `assertBinding`, the evidence chain.

Open questions before this is a plan:

- **What satisfies the policy** — a bound Wallet ID, a confirmed root wallet, or
  a credential in the organization? These are different bars.
- **Reason 3 still applies.** A policy evaluated at enrolment has no organization
  to read; one evaluated at sign-in does. That probably makes this a sign-in
  method policy rather than a registration restriction, which is a different
  screen and a different service.
- **Lock-out.** Passkeys are same-device and do not sync. An organization that
  mandates the wallet and nothing else has made a lost phone a total lock-out for
  every holder, not only administrators — and the existing root-wallet and
  approver-recovery paths cover administrators. A holder story is a prerequisite,
  not a follow-up.

## Where it sits against iOS Phase 1

Independent. This does not need a device, and iOS Phase 1 does not need this.
The wallet failing to register a passkey at all is upstream of whether an
organization can insist on it, so Phase 1 is the earlier question — but neither
blocks the other, and this one can be designed while the cable is unavailable.
