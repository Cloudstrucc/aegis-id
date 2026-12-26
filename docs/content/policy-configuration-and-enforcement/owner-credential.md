---
title: The administrator's own credential
summary: Connecting the founding administrator's wallet issues them their own credential in the organization. What it carries, what it costs against the plan, and why it is never an administrator credential.
order: 20
---

# The administrator's own credential

The person who registers an organization becomes its first administrator. Until
their wallet connects, they hold **no credential in it** — their row in People is
a profile assembled from the subscription, not something a wallet holds, which
is why a freshly registered organization reports nothing issued.

**Connecting their wallet during setup issues them their own credential.** That
is the moment it happens, and the moment is the point: a credential exists to be
held in a wallet, and until one has connected there is nothing to bind to.

## What happens, in order

1. The administrator registers the organization at `/organizations/<subscription-id>`.
   Nothing is issued here.
2. Wallet setup opens, with the organization invitation QR. The page states, before
   they connect, that connecting will issue them a credential and that it uses one
   of the plan's.
3. They scan it in the Aegis wallet and accept. Three things follow from that one
   acceptance:
   - the organization is connected
   - that wallet becomes the organization's **first root wallet**, if it has none
   - the administrator is issued **their own credential**, bound to that Wallet ID,
     and the wallet accepts it in the same flow

The wallet accepts it immediately rather than leaving it pending, because that is
the only moment it can: there is no second QR for this credential and no endpoint
that lists pending invitations, so one left unaccepted would never reach the
device at all. The holder is the same person who just connected the wallet, in
their own organization, so there is no second party whose consent is missing.

## It carries holder roles, never an administrator role

The credential is issued with the ordinary holder role for its person type —
**Employee** — and the issuing code filters the roles against `adminRole`, so a
renamed or operator-added role cannot smuggle an administrative one in.

This is deliberate and worth understanding before changing it. A credential can
be revoked, and revoking one withdraws the administration its roles conferred
(see [One role system](/developer/docs/rbac/authorization-rbac)). An
auto-issued administrator credential would therefore make "revoke" a way to
demote the owner of their own organization. **The owner's administration comes
from owning the organization**, not from a credential anybody can revoke.

Identity verification is a separate thing and stays separate. The profile check
under **Verify** establishes the person; this credential establishes what their
wallet holds. The People screen shows both on one row.

## It counts against the plan

It is a credential like any other and is enforced at the same single point, so:

- on **Trial** it uses one of the five credentials included per organization
- on a **metered** plan it is billed rather than capped
- when the organization is already at its limit, **no credential is issued** —
  setup still completes, the wallet still becomes the first root wallet, and the
  reason is stated on the page and in the wallet rather than left as a count that
  did not move

A limit is reported, never thrown. By the time the credential is attempted the
wallet has already connected and been recorded, so failing the request would
report an error for something that succeeded.

## Reading the outcome

Every attempt is on the audit trail as `organization.ownerCredential.<outcome>`,
where the outcome is one of:

| Outcome | Meaning |
|---|---|
| `issued` | The credential was created and bound to the connecting wallet. |
| `existing` | A credential for this address already exists; nothing was issued. A second wallet connecting to the same organization does not produce a second credential. |
| `limit` | The plan's credential limit for this organization is reached. |
| `no-email` | The subscription carries no email address, so there is no holder to issue to. |
| `error` | Anything else; the reason is recorded with it. |

The same outcome is carried on the organization invitation record, which is what
the onboarding page and the wallet read to say what happened.

## What an administrator sees afterwards

- **People** shows one row for them, their profile row, now carrying either
  *Holds a credential* or *Credential awaiting wallet*. It is deliberately one
  row: two under the same address read as two accounts.
- **Active holders** on the dashboard counts it, which is the count that used to
  read zero for an organization whose owner had finished setup.
- The **wallet** lists it under the organization, as *Your own credential*.
