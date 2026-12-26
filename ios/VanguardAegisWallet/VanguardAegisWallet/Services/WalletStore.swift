import AuthenticationServices
import Foundation
import UIKit

enum WalletPasskeyCredentialPreference: String, CaseIterable, Identifiable {
    case securityKey
    case platform

    var id: String { rawValue }

    var title: String {
        switch self {
        case .securityKey:
            return "YubiKey / security key"
        case .platform:
            return "Apple Passwords"
        }
    }
}

@MainActor
final class WalletStore: ObservableObject {
    @Published private(set) var connections: [WalletConnection] = []
    @Published private(set) var transactions: [WalletTransaction] = []
    @Published var lastImportMessage: String?
    @Published var lastImportError: String?
    @Published var lastLabMessage: String?
    @Published var lastLabError: String?
    @Published var challengeBanner: WalletChallengeBanner?
    // A sign-in request waiting for an answer (see WalletStore+SignIn.swift).
    @Published var pendingSignIn: PendingSignIn?
    @Published private(set) var organizationProfiles: [String: OrganizationProfile] = [:]
    @Published private(set) var walletPasskeyStatus: WalletPasskeyStatus?
    // Defaults to empty: the holder supplies their address during first-run setup
    // instead of inheriting a shared placeholder.
    @Published var walletPasskeySubject: String = ""
    @Published var requirePasskeyForAllWalletChallenges = false

    // Wallet identity (see WalletStore+Identity.swift)
    @Published var identity: WalletIdentityRecord?
    @Published var isWalletRegistered = false
    // The app lock (see WalletLock). `isLocked` gates the tabs; it starts true
    // when a lock is configured so a cold launch always asks.
    @Published var isLocked = false
    @Published private(set) var lockMethod: WalletLockMethod = .none
    @Published var pendingRecoveryCodes: [String] = []
    @Published var pendingContactChallengeId: String?
    // The staged new value, remembered so an approved change can be reflected
    // locally — the server never echoes a pending value back.
    var pendingContactField: String?
    var pendingContactValue: String?
    @Published var recoveryRequestId: String?
    @Published var recoveryWalletId: String?
    @Published var recoveryOptions: WalletRegistrationClient.RecoveryOptions?
    /// Populated only outside production, where the server echoes the OTP.
    @Published var devDeliveredOtp: String?
    /// Set when the server no longer recognises this device's wallet, so setup
    /// can explain why the holder is being asked to register again.
    @Published var walletServerMismatch = false

    let registrationClient = WalletRegistrationClient()

    private let storageKey = "vanguard.aegis.wallet.connections"
    private let transactionsStorageKey = "vanguard.aegis.wallet.transactions"
    private let organizationProfilesStorageKey = "vanguard.aegis.wallet.organization-profiles"
    private let walletPasskeySubjectStorageKey = "vanguard.aegis.wallet.passkey-subject"
    private let requirePasskeyForAllChallengesStorageKey = "vanguard.aegis.wallet.require-passkey-for-all-challenges"
    // Set once per install. Its absence means the app container was wiped — a
    // fresh download — while the Keychain (which outlives deletion) may still
    // hold an old identity.
    private let installInitialisedKey = "vanguard.aegis.wallet.install-initialised"
    private let labClient = LabAgentClient()
    private let passkeyCoordinator = WalletPasskeyCoordinator()
    private var isAutoRefreshingChallenges = false

    init() {
        // A reinstall wipes the app container but not the Keychain, so an old
        // wallet would otherwise reappear without the holder choosing to
        // recover it. On the first launch of a fresh install, clear the
        // Keychain-held identity and device key so the app starts at setup;
        // recovery is one tap away from the welcome screen.
        if !UserDefaults.standard.bool(forKey: installInitialisedKey) {
            clearInstallKeychain()
            WalletLock.clear()
            UserDefaults.standard.set(true, forKey: installInitialisedKey)
        }
        walletPasskeySubject = UserDefaults.standard.string(forKey: walletPasskeySubjectStorageKey) ?? walletPasskeySubject
        requirePasskeyForAllWalletChallenges = UserDefaults.standard.bool(forKey: requirePasskeyForAllChallengesStorageKey)
        load()
        loadTransactions()
        loadOrganizationProfiles()

        // Installs that predate the Wallet ID have data but no identity, so they
        // are routed through first-run setup on next launch.
        identity = loadIdentity()
        isWalletRegistered = identity != nil
        if let email = identity?.email, !email.isEmpty {
            walletPasskeySubject = email
        }
        lockMethod = WalletLock.method
        // A registered wallet with a lock configured comes up locked.
        isLocked = isWalletRegistered && lockMethod != .none
    }

    // MARK: - App lock (see WalletLock)

    /// Set during onboarding, or changed later from Settings.
    func setWalletPin(_ pin: String) {
        WalletLock.setPin(pin)
        lockMethod = .pin
        isLocked = false
    }

    func setWalletBiometricLock() {
        WalletLock.setBiometric()
        lockMethod = .biometric
        isLocked = false
    }

    func disableWalletLock() {
        WalletLock.clear()
        lockMethod = .none
        isLocked = false
    }

    /// Called when the app returns to the foreground: a configured lock
    /// re-engages so the wallet is not left open on an unattended phone.
    func lockIfConfigured() {
        if lockMethod != .none {
            isLocked = true
        }
    }

    func unlockWithPin(_ pin: String) -> Bool {
        guard WalletLock.verifyPin(pin) else { return false }
        isLocked = false
        return true
    }

    func unlockWithBiometric() async -> Bool {
        do {
            try await WalletLock.evaluateBiometric(reason: "Unlock your Aegis ID wallet")
            isLocked = false
            return true
        } catch {
            return false
        }
    }

    func importInvitation(from rawText: String) {
        lastImportMessage = nil
        lastImportError = nil
        lastLabMessage = nil
        lastLabError = nil

        do {
            // An application asking the holder to approve a sign-in. First,
            // because it is the one link a holder meets every day, and because
            // left to the last parser it read as a malformed Aries invitation.
            if AegisSignInLinkParser.canParse(rawText) {
                let request = try AegisSignInLinkParser.parse(rawText)
                Task { await loadSignIn(request) }
                return
            }

            // Product-path organization invite: accepted directly, with no ACA-Py
            // round trip, so it works against any deployment.
            if AegisOrganizationInviteParser.canParse(rawText) {
                let orgInvite = try AegisOrganizationInviteParser.parse(rawText)
                Task { await acceptOrganizationInvite(orgInvite) }
                return
            }

            // Root wallet confirmation and break-glass authorisation. Checked
            // before the credential parsers because both are plain aegisid://
            // links and only the host tells them apart.
            if AegisRootWalletLinkParser.canParseConfirmation(rawText) {
                let confirmation = try AegisRootWalletLinkParser.parseConfirmation(rawText)
                Task { await confirmRootWalletNomination(confirmation) }
                return
            }

            if AegisRootWalletLinkParser.canParseBreakGlass(rawText) {
                let authorisation = try AegisRootWalletLinkParser.parseBreakGlass(rawText)
                Task { await authoriseBreakGlassCode(authorisation) }
                return
            }

            if AegisRootWalletLinkParser.canParseRecoveryApproval(rawText) {
                let approval = try AegisRootWalletLinkParser.parseRecoveryApproval(rawText)
                Task { await approveAccountRecovery(approval) }
                return
            }

            if AegisCredentialInviteParser.canParse(rawText) {
                let credentialInvite = try AegisCredentialInviteParser.parse(rawText)
                // Fail fast and explain when the invite belongs to another wallet.
                try assertInvitationMatchesWallet(inviteWalletId: credentialInvite.walletId)
                importCredentialInvite(credentialInvite)
                return
            }

            if OpenIDVCPresentationRequestParser.canParse(rawText) {
                let presentationRequest = try OpenIDVCPresentationRequestParser.parse(rawText)
                importOpenIDVCPresentationRequest(presentationRequest)
                return
            }

            let invitation = try OOBInvitationParser.parse(rawText)
            if connections.contains(where: { $0.invitation.id == invitation.id }) {
                lastImportMessage = "Invitation already saved."
                return
            }

            connections.insert(WalletConnection(invitation: invitation), at: 0)
            if let connection = connections.first {
                transactions.insert(
                    WalletTransaction(
                        connectionId: connection.id,
                        type: .invitation,
                        status: .received,
                        title: "Invitation imported",
                        detail: invitation.label
                    ),
                    at: 0
                )
                saveTransactions()
            }
            save()
            lastImportMessage = "Invitation saved. Accept it in the lab to enable wallet challenges."
        } catch {
            lastImportError = error.localizedDescription
        }
    }

    private func importCredentialInvite(_ invite: AegisCredentialInvite) {
        if transactions.contains(where: { $0.type == .credential && $0.remoteId == invite.credentialId }) {
            lastImportMessage = "Credential invite already saved."
            return
        }

        let connectionId: UUID
        if let existing = connections.first(where: { organizationKey(for: $0) == invite.organizationId }) {
            connectionId = existing.id
            update(existing) { item in
                item.state = .credentialOffered
            }
        } else {
            var connection = WalletConnection(
                invitation: AriesInvitation(
                    id: "credential-\(invite.credentialId)",
                    label: invite.organizationName,
                    rawURL: invite.rawURL,
                    endpoint: AegisWalletEnvironment.webAppURL.absoluteString,
                    organizationId: invite.organizationId,
                    organizationName: invite.organizationName,
                    subscriptionId: nil,
                    sourceWebAppURL: invite.sourceWebAppURL,
                    handshakeProtocols: [],
                    services: [],
                    receivedAt: Date()
                )
            )
            connection.state = .credentialOffered
            connection.holderConnectionId = "aegis-credential-invite:\(invite.credentialId)"
            connections.insert(connection, at: 0)
            connectionId = connection.id
            save()
        }

        transactions.insert(
            WalletTransaction(
                connectionId: connectionId,
                type: .credential,
                status: .pendingAcceptance,
                title: "Credential invite received",
                detail: "\(invite.organizationName) invited \(invite.holderEmail.isEmpty ? "this wallet" : invite.holderEmail) to accept an organization credential.",
                remoteId: invite.credentialId,
                appName: "Aegis ID",
                action: "accept-credential",
                resourceType: "credential-invitation",
                resourceId: invite.credentialId,
                payloadFields: [
                    WalletChallengePayloadField(key: "organizationId", value: invite.organizationId),
                    WalletChallengePayloadField(key: "organizationName", value: invite.organizationName),
                    WalletChallengePayloadField(key: "credentialId", value: invite.credentialId),
                    WalletChallengePayloadField(key: "holderEmail", value: invite.holderEmail),
                    WalletChallengePayloadField(key: "expiresAt", value: invite.expiresAt ?? "Not provided")
                ]
            ),
            at: 0
        )
        saveTransactions()
        Task { await refreshOrganizationProfile(organizationId: invite.organizationId) }
        lastImportMessage = "Credential invite saved. Open Ledger to accept it."
    }

    private func importOpenIDVCPresentationRequest(_ request: OpenIDVCPresentationRequest) {
        let remoteId = request.state ?? request.nonce ?? request.requestURI
        if transactions.contains(where: { $0.resourceType == "openid-vc-presentation-request" && $0.remoteId == remoteId }) {
            lastImportMessage = "OpenID VC presentation request already saved."
            return
        }

        let connectionId: UUID
        if let existing = connections.first(where: { $0.invitation.organizationId == "openid-vc-external" }) {
            connectionId = existing.id
            update(existing) { item in
                item.state = .challengeReceived
            }
        } else {
            var connection = WalletConnection(
                invitation: AriesInvitation(
                    id: "openid-vc-external",
                    label: "OpenID VC presentation",
                    rawURL: request.rawURL,
                    endpoint: URL(string: request.requestURI)?.host() ?? request.requestURI,
                    organizationId: "openid-vc-external",
                    organizationName: "External Verified ID request",
                    subscriptionId: nil,
                    sourceWebAppURL: nil,
                    handshakeProtocols: ["openid4vp"],
                    services: [request.requestURI],
                    receivedAt: Date()
                )
            )
            connection.state = .challengeReceived
            connections.insert(connection, at: 0)
            connectionId = connection.id
            save()
        }

        transactions.insert(
            WalletTransaction(
                connectionId: connectionId,
                type: .challenge,
                status: .pendingAcceptance,
                title: "OpenID VC presentation request",
                detail: "A verifier requested a verifiable presentation. Full OpenID4VP signing requires verifiable credential key storage in this wallet.",
                remoteId: remoteId,
                appName: "OpenID4VP verifier",
                action: "present-verifiable-credential",
                resourceType: "openid-vc-presentation-request",
                resourceId: request.requestURI,
                payloadFields: [
                    WalletChallengePayloadField(key: "request_uri", value: request.requestURI),
                    WalletChallengePayloadField(key: "state", value: request.state ?? "Not provided"),
                    WalletChallengePayloadField(key: "client_id", value: request.clientId ?? "Not provided"),
                    WalletChallengePayloadField(key: "nonce", value: request.nonce ?? "Not provided"),
                    WalletChallengePayloadField(key: "implementationStatus", value: "Imported for tracking; cryptographic VP signing is not enabled yet.")
                ]
            ),
            at: 0
        )
        saveTransactions()
        lastImportMessage = "OpenID VC presentation request saved. Open Ledger to review it."
    }

    func connection(id: UUID) -> WalletConnection? {
        connections.first(where: { $0.id == id })
    }

    func transaction(id: UUID) -> WalletTransaction? {
        transactions.first(where: { $0.id == id })
    }

    func transactions(for connection: WalletConnection) -> [WalletTransaction] {
        transactions.filter { $0.connectionId == connection.id }
    }

    func transactions(forOrganizationId organizationId: String) -> [WalletTransaction] {
        let connectionIds = Set(connections.filter { organizationKey(for: $0) == organizationId }.map(\.id))
        return transactions.filter { connectionIds.contains($0.connectionId) }
    }

    /// The organization a connection belongs to.
    ///
    /// Organizations are a grouping over connections rather than a stored
    /// entity, so this is the one place the key is derived for callers outside
    /// the store.
    func organizationId(for connection: WalletConnection) -> String {
        organizationKey(for: connection)
    }

    func organizationProfile(for organizationId: String) -> OrganizationProfile? {
        organizationProfiles[organizationId]
    }

    var latestPendingInvitation: WalletConnection? {
        // Product-path connections have no holder id either, but they are already
        // connected and cannot be accepted through the lab.
        connections.first {
            $0.state != .connected && $0.holderConnectionId == nil && $0.invitation.isLabInvitation
        }
    }

    var pendingTransactionCount: Int {
        transactions.filter { $0.status == .pendingAcceptance || $0.status == .received }.count
    }

    var pendingChallengeCount: Int {
        transactions.filter { $0.type == .challenge && $0.status == .pendingAcceptance }.count
    }

    var credentialOrganizations: [CredentialOrganization] {
        let grouped = Dictionary(grouping: connections, by: organizationKey)
        return grouped.map { key, items in
            let itemIds = Set(items.map(\.id))
            let orgTransactions = transactions.filter { itemIds.contains($0.connectionId) }
            let latestConnection = items.max { $0.updatedAt < $1.updatedAt }
            let profile = organizationProfiles[key]
            let profileCredentialCount = profile?.credentials.count ?? 0
            let profileDisabled = profileCredentialCount > 0 && (profile?.credentials.allSatisfy { $0.status == "revoked" } == true)
            return CredentialOrganization(
                id: key,
                name: profile?.organizationName ?? organizationName(for: items.first),
                connectionCount: items.count,
                credentialCount: profileCredentialCount > 0 ? profileCredentialCount : orgTransactions.filter { $0.type == .credential }.count,
                challengeCount: orgTransactions.filter { $0.type == .challenge }.count,
                latestState: profileDisabled ? .disabled : latestConnection?.state ?? .invitationReceived,
                latestUpdatedAt: latestConnection?.updatedAt ?? Date.distantPast
            )
        }
        .sorted { $0.latestUpdatedAt > $1.latestUpdatedAt }
    }

    /// Record an organization connected through the product path. These have no
    /// DIDComm identifiers, so challenge polling falls back to the organization id.
    func registerProductOrganizationConnection(_ invite: AegisOrganizationInvite) {
        guard !connections.contains(where: { $0.invitation.organizationId == invite.organizationId }) else {
            return
        }

        let invitation = AriesInvitation(
            id: invite.invitationId,
            label: invite.organizationName,
            rawURL: invite.rawURL,
            endpoint: nil,
            organizationId: invite.organizationId,
            organizationName: invite.organizationName,
            subscriptionId: nil,
            sourceWebAppURL: invite.sourceWebAppURL,
            handshakeProtocols: [],
            services: [],
            receivedAt: Date()
        )
        var connection = WalletConnection(invitation: invitation)
        connection.state = .connected
        connections.insert(connection, at: 0)
        save()
    }

    /// Record the administrator's own credential, accepted during organization
    /// setup, against that organization's connection.
    ///
    /// Without this the credential is accepted on the server and invisible on
    /// the device — the wallet lists what it holds from its transactions, so a
    /// credential with none reads as no credential at all. Recorded as
    /// `.accepted` rather than `.pendingAcceptance` because it has already been
    /// accepted by the time this is called.
    func recordAcceptedOwnCredential(organizationId: String, credentialId: String, organizationName: String) {
        guard let connection = connections.first(where: { $0.invitation.organizationId == organizationId }) else {
            return
        }
        // A rescan re-runs the accept, which is idempotent on the server; this
        // keeps it idempotent on the device too.
        guard !transactions.contains(where: { $0.remoteId == credentialId && $0.type == .credential }) else {
            return
        }

        insertTransaction(
            WalletTransaction(
                connectionId: connection.id,
                type: .credential,
                status: .accepted,
                title: "Your own credential",
                detail: "\(organizationName) issued this wallet the credential for its administrator when the wallet connected.",
                remoteId: credentialId,
                appName: "Aegis ID",
                action: "accept-credential",
                resourceType: "credential-invitation",
                resourceId: credentialId
            )
        )
    }

    func dismissChallengeBanner() {
        challengeBanner = nil
    }

    func acceptLatestInvitationInLab() async {
        guard let connection = latestPendingInvitation else {
            clearLabMessages()
            lastLabMessage = "No pending invitations to accept."
            return
        }

        await acceptInLab(connection)
    }

    func acceptInLab(_ connection: WalletConnection) async {
        clearLabMessages()

        do {
            let acceptance = try await labClient.acceptInvitation(
                rawURL: connection.invitation.rawURL,
                sourceWebAppURL: connection.invitation.sourceWebAppURL
            )
            update(connection) { item in
                item.holderConnectionId = acceptance.holderConnectionId
                item.issuerConnectionId = acceptance.issuerConnectionId
                item.state = .connected
            }
            addTransaction(
                connectionId: connection.id,
                type: .invitation,
                status: .accepted,
                title: "Invitation accepted",
                detail: acceptedInvitationDetail(for: connection, acceptance: acceptance),
                remoteId: acceptance.invitationMessageId
            )
            let registeredOrganization = await registerIssuerOrganizationIfNeeded(connection, acceptance: acceptance)
            if connection.invitation.organizationId != nil {
                await refreshOrganizationProfiles()
            }
            lastLabMessage = registeredOrganization.map {
                "Invitation accepted and registered for \($0)."
            } ?? "Invitation accepted through the local holder."
        } catch {
            markFailed(connection)
            lastLabError = error.localizedDescription
        }
    }

    func issueMockCredential(_ connection: WalletConnection) async {
        clearLabMessages()

        guard let issuerConnectionId = current(connection)?.issuerConnectionId else {
            lastLabError = "Accept the invitation before issuing a mock credential."
            return
        }

        do {
            try await labClient.issueMockCredential(
                issuerConnectionId: issuerConnectionId,
                subjectEmail: "identity@vanguardcs.ca",
                sourceWebAppURL: connection.invitation.sourceWebAppURL
            )
            update(connection) { item in
                item.state = .credentialOffered
            }
            addTransaction(
                connectionId: connection.id,
                type: .credential,
                status: .pendingAcceptance,
                title: "Mock credential offered",
                detail: "VanguardEmployeeCredential for identity@vanguardcs.ca"
            )
            lastLabMessage = "Mock credential offer delivered to the wallet."
        } catch {
            lastLabError = error.localizedDescription
        }
    }

    func sendWalletChallenge(_ connection: WalletConnection) async {
        clearLabMessages()

        guard let issuerConnectionId = current(connection)?.issuerConnectionId else {
            lastLabError = "Accept the invitation before sending a challenge."
            return
        }

        do {
            let threadId = try await labClient.sendChallenge(
                issuerConnectionId: issuerConnectionId,
                sourceWebAppURL: connection.invitation.sourceWebAppURL
            )
            update(connection) { item in
                item.state = .challengeReceived
            }
            addTransaction(
                connectionId: connection.id,
                type: .challenge,
                status: .pendingAcceptance,
                title: "Wallet challenge received",
                detail: "Aegis ID DIDComm trust ping and basic message challenge.",
                remoteId: threadId
            )
            lastLabMessage = "Wallet challenge received."
        } catch {
            lastLabError = error.localizedDescription
        }
    }

    func refreshOIDCWalletChallenges(_ connection: WalletConnection) async {
        clearLabMessages()

        // A product-path connection has no DIDComm id and polls by organization,
        // so requiring one here blocked exactly the wallets that need polling.
        guard current(connection)?.issuerConnectionId != nil
            || connection.invitation.organizationId != nil else {
            lastLabError = "Accept the invitation before checking web app challenges."
            return
        }

        do {
            let added = try await importOIDCWalletChallenges(for: connection)
            if !added.isEmpty {
                showChallengeBanner(for: added)
                lastLabMessage = "\(added.count) web app challenge\(added.count == 1 ? "" : "s") received."
            } else {
                lastLabMessage = "No pending web app challenges."
            }
        } catch {
            lastLabError = error.localizedDescription
        }
    }

    func autoRefreshOIDCWalletChallenges() async {
        guard !isAutoRefreshingChallenges else {
            return
        }

        let refreshableConnections = connections.filter {
            $0.issuerConnectionId != nil || $0.invitation.organizationId != nil
        }
        guard !refreshableConnections.isEmpty else {
            return
        }

        isAutoRefreshingChallenges = true
        defer { isAutoRefreshingChallenges = false }

        var addedTransactions: [WalletTransaction] = []
        for connection in refreshableConnections {
            if Task.isCancelled {
                return
            }

            do {
                addedTransactions.append(contentsOf: try await importOIDCWalletChallenges(for: connection))
            } catch is CancellationError {
                return
            } catch {
                continue
            }
        }

        if !addedTransactions.isEmpty {
            showChallengeBanner(for: addedTransactions)
            lastLabMessage = "\(addedTransactions.count) new wallet challenge\(addedTransactions.count == 1 ? "" : "s") received."
        }
    }

    func refreshOrganizationProfiles() async {
        for organization in credentialOrganizations {
            await refreshOrganizationProfile(organizationId: organization.id)
        }
    }

    func refreshOrganizationProfile(organizationId: String) async {
        do {
            let profile = try await labClient.fetchOrganizationProfile(
                organizationId: organizationId,
                sourceWebAppURL: sourceWebAppURL(forOrganizationId: organizationId)
            )
            organizationProfiles[organizationId] = profile
            saveOrganizationProfiles()
        } catch {
            lastLabError = "Organization profile refresh failed: \(error.localizedDescription)"
        }
    }

    func updateWalletPasskeySubject(_ subject: String) {
        walletPasskeySubject = subject.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        UserDefaults.standard.set(walletPasskeySubject, forKey: walletPasskeySubjectStorageKey)
    }

    func updateRequirePasskeyForAllWalletChallenges(_ enabled: Bool) {
        requirePasskeyForAllWalletChallenges = enabled
        UserDefaults.standard.set(enabled, forKey: requirePasskeyForAllChallengesStorageKey)
    }

    func requiresPasskeyApproval(for transaction: WalletTransaction) -> Bool {
        transaction.requiresPasskey == true || (transaction.type == .challenge && requirePasskeyForAllWalletChallenges)
    }

    func refreshWalletPasskeyStatus() async {
        do {
            walletPasskeyStatus = try await labClient.fetchWalletPasskeyStatus(subject: walletPasskeySubject)
        } catch {
            lastLabError = "Passkey status refresh failed: \(error.localizedDescription)"
        }
    }

    @discardableResult
    func registerWalletPasskey(preference: WalletPasskeyCredentialPreference) async -> Bool {
        clearLabMessages()

        do {
            let registration = try await labClient.startWalletPasskeyRegistration(
                subject: walletPasskeySubject,
                displayName: walletPasskeySubject
            )
            let response = try await passkeyCoordinator.register(
                options: registration.options,
                preference: preference
            )
            let verification = try await labClient.finishWalletPasskeyRegistration(
                subject: walletPasskeySubject,
                response: response
            )
            walletPasskeyStatus = verification.status
            lastLabMessage = "Wallet passkey registered for \(walletPasskeySubject)."
            return true
        } catch {
            lastLabError = "Wallet passkey registration failed: \(error.localizedDescription)"
            return false
        }
    }

    func acceptTransaction(_ transaction: WalletTransaction, for connection: WalletConnection) async {
        clearLabMessages()

        do {
            var passkeyResponse: WalletPasskeyCeremonyResponse?
            let shouldVerifyPasskey = requiresPasskeyApproval(for: transaction)
            if shouldVerifyPasskey {
                let auth = try await labClient.startWalletPasskeyAuthentication(
                    subject: walletPasskeySubject,
                    challengeId: transaction.webSessionId ?? transaction.remoteId,
                    sourceWebAppURL: connection.invitation.sourceWebAppURL
                )
                passkeyResponse = try await passkeyCoordinator.authenticate(
                    options: auth.options,
                    relyingPartyId: auth.rpId ?? auth.options.rp?.id ?? passkeyRelyingPartyId(
                        sourceWebAppURL: connection.invitation.sourceWebAppURL
                    )
                )
            }

            if transaction.type == .challenge,
               let holderConnectionId = current(connection)?.holderConnectionId {
                try await labClient.sendHolderMessage(
                    holderConnectionId: holderConnectionId,
                    content: "Aegis ID Wallet simulator accepted challenge \(transaction.remoteId ?? transaction.id.uuidString).",
                    sourceWebAppURL: connection.invitation.sourceWebAppURL
                )
            }
            if transaction.type == .credential,
               transaction.resourceType == "credential-invitation",
               let credentialId = transaction.remoteId ?? transaction.resourceId,
               let organizationId = connection.invitation.organizationId ?? payloadValue("organizationId", in: transaction) {
                try await labClient.acceptCredentialInvitation(
                    credentialId: credentialId,
                    organizationId: organizationId,
                    holderEmail: payloadValue("holderEmail", in: transaction),
                    walletId: identity?.walletId,
                    sourceWebAppURL: connection.invitation.sourceWebAppURL
                )
            } else if let webAcceptPath = transaction.webAcceptPath {
                if let passkeyResponse {
                    try await labClient.acceptWalletChallenge(
                        acceptPath: transaction.passkeyAcceptPath ?? webAcceptPath,
                        subject: walletPasskeySubject,
                        challengeId: transaction.webSessionId ?? transaction.remoteId,
                        passkeyResponse: passkeyResponse,
                        sourceWebAppURL: connection.invitation.sourceWebAppURL
                    )
                } else {
                    try await labClient.acceptWalletChallenge(
                        acceptPath: webAcceptPath,
                        sourceWebAppURL: connection.invitation.sourceWebAppURL
                    )
                }
            } else if let webSessionId = transaction.webSessionId {
                try await labClient.acceptOIDCWalletChallenge(
                    sessionId: webSessionId,
                    sourceWebAppURL: connection.invitation.sourceWebAppURL
                )
            }

            updateTransaction(transaction) { item in
                item.status = .accepted
                if passkeyResponse != nil {
                    item.passkeyEvidenceLabel = "Passkey verified for \(walletPasskeySubject)"
                }
            }

            if transaction.type == .credential {
                update(connection) { item in
                    item.state = .connected
                }
            }
            if transaction.type == .challenge {
                update(connection) { item in
                    item.state = .connected
                }
            }

            lastLabMessage = transaction.type == .credential ? "Credential accepted." : "Challenge accepted and response sent."
        } catch {
            updateTransaction(transaction) { item in
                item.status = .failed
            }
            lastLabError = error.localizedDescription
        }
    }

    func declineTransaction(_ transaction: WalletTransaction, for connection: WalletConnection) async {
        clearLabMessages()

        do {
            if transaction.type == .challenge,
               let holderConnectionId = current(connection)?.holderConnectionId {
                try await labClient.sendHolderMessage(
                    holderConnectionId: holderConnectionId,
                    content: "Aegis ID Wallet simulator declined challenge \(transaction.remoteId ?? transaction.id.uuidString).",
                    sourceWebAppURL: connection.invitation.sourceWebAppURL
                )
            }

            if let webDeclinePath = transaction.webDeclinePath {
                try await labClient.declineWalletChallenge(
                    declinePath: webDeclinePath,
                    sourceWebAppURL: connection.invitation.sourceWebAppURL
                )
            } else if let webSessionId = transaction.webSessionId {
                try await labClient.declineOIDCWalletChallenge(
                    sessionId: webSessionId,
                    sourceWebAppURL: connection.invitation.sourceWebAppURL
                )
            }

            updateTransaction(transaction) { item in
                item.status = .declined
            }

            if transaction.type == .challenge {
                update(connection) { item in
                    item.state = .connected
                }
            }

            lastLabMessage = "Challenge declined and response sent."
        } catch {
            updateTransaction(transaction) { item in
                item.status = .failed
            }
            lastLabError = error.localizedDescription
        }
    }

    func markReadyForDidExchange(_ connection: WalletConnection) {
        update(connection) { item in
            item.state = .readyForDidExchange
        }
    }

    func markConnected(_ connection: WalletConnection) {
        update(connection) { item in
            item.state = .connected
        }
    }

    func deleteConnections(at offsets: IndexSet) {
        let deletedIds = offsets.map { connections[$0].id }
        connections.remove(atOffsets: offsets)
        transactions.removeAll { deletedIds.contains($0.connectionId) }
        saveTransactions()
        save()
    }

    private func current(_ connection: WalletConnection) -> WalletConnection? {
        connections.first(where: { $0.id == connection.id })
    }

    private func markFailed(_ connection: WalletConnection) {
        update(connection) { item in
            item.state = .failed
        }
    }

    private func importOIDCWalletChallenges(for connection: WalletConnection) async throws -> [WalletTransaction] {
        // Product-path connections have no issuerConnectionId, so fall back to the
        // organization. Returning early here meant such wallets never polled at
        // all and no challenge ever reached them.
        let issuerConnectionId = current(connection)?.issuerConnectionId
        let organizationId = connection.invitation.organizationId
        guard issuerConnectionId != nil || organizationId != nil else {
            return []
        }

        let challenges = try await labClient.fetchOIDCWalletChallenges(
            issuerConnectionId: issuerConnectionId,
            organizationId: organizationId,
            sourceWebAppURL: connection.invitation.sourceWebAppURL
        )
        var addedTransactions: [WalletTransaction] = []

        for challenge in challenges where !transactions.contains(where: { $0.webSessionId == challenge.sessionId }) {
            let transaction = WalletTransaction(
                connectionId: connection.id,
                type: .challenge,
                status: .pendingAcceptance,
                title: challenge.title ?? "\(challenge.appName ?? "Connected app") wallet challenge",
                detail: challenge.detail ?? "\(challenge.organizationName) \(challenge.action ?? "sign-in") challenge for \(challenge.subject)",
                remoteId: challenge.nonce,
                webSessionId: challenge.sessionId,
                webAcceptPath: challenge.acceptPath,
                webDeclinePath: challenge.declinePath,
                appName: challenge.appName,
                action: challenge.action,
                resourceType: challenge.resourceType,
                resourceId: challenge.resourceId,
                requiresPasskey: challenge.requiresPasskey ?? false,
                requiredAssurance: challenge.requiredAssurance,
                passkeyAcceptPath: challenge.passkeyAcceptPath,
                payloadFields: challenge.payloadFields
            )
            transactions.insert(transaction, at: 0)
            addedTransactions.append(transaction)
        }

        if !addedTransactions.isEmpty {
            saveTransactions()
            update(connection) { item in
                item.state = .challengeReceived
            }
        }

        return addedTransactions
    }

    private func showChallengeBanner(for transactions: [WalletTransaction]) {
        guard let latest = transactions.first else {
            return
        }

        challengeBanner = WalletChallengeBanner(
            count: transactions.count,
            title: transactions.count == 1 ? latest.title : "\(transactions.count) wallet challenges received",
            detail: latest.detail
        )
    }

    /// Raise a challenge against this organization without a relying party.
    ///
    /// Every other challenge arrives from an application asking for a decision.
    /// This one exists so an organization can be exercised on its own — issuing
    /// a credential, checking the ledger, approving something — before a real
    /// application is pointed at it.
    ///
    /// Deliberately local: it is marked as a drill in its own detail, and it
    /// creates the same pending item a real challenge would, so approving it
    /// walks the same path rather than a special one.
    @discardableResult
    func createMockWalletChallenge(forOrganizationId organizationId: String) -> Bool {
        guard let connection = connections.first(where: { organizationKey(for: $0) == organizationId }) else {
            lastLabError = "Accept an invitation from this organization before raising a challenge."
            return false
        }

        clearLabMessages()
        addTransaction(
            connectionId: connection.id,
            type: .challenge,
            status: .pendingAcceptance,
            title: "Approval requested",
            detail: "Test challenge raised from the wallet. Approving or declining it is recorded exactly as a real decision is."
        )
        lastLabMessage = "Test challenge added to your ledger."
        return true
    }

    private func organizationKey(for connection: WalletConnection) -> String {
        connection.invitation.organizationId ?? connection.invitation.organizationName ?? connection.invitation.label
    }

    private func sourceWebAppURL(forOrganizationId organizationId: String) -> String? {
        connections.first(where: { organizationKey(for: $0) == organizationId })?.invitation.sourceWebAppURL
    }

    private func passkeyRelyingPartyId(sourceWebAppURL: String?) -> String? {
        if let sourceWebAppURL,
           let host = URL(string: sourceWebAppURL)?.host(),
           !host.isEmpty {
            return host
        }

        return AegisWalletEnvironment.webAppURL.host()
    }

    private func organizationName(for connection: WalletConnection?) -> String {
        connection?.invitation.organizationName ?? connection?.invitation.label ?? "Unassigned organization"
    }

    private func payloadValue(_ key: String, in transaction: WalletTransaction) -> String? {
        transaction.payloadFields?.first(where: { $0.key == key })?.value
    }

    private func update(_ connection: WalletConnection, mutate: (inout WalletConnection) -> Void) {
        guard let index = connections.firstIndex(where: { $0.id == connection.id }) else {
            return
        }

        mutate(&connections[index])
        connections[index].updatedAt = Date()
        save()
    }

    private func addTransaction(
        connectionId: UUID,
        type: WalletTransactionType,
        status: WalletTransactionStatus,
        title: String,
        detail: String,
        remoteId: String? = nil,
        webSessionId: String? = nil,
        webAcceptPath: String? = nil,
        appName: String? = nil,
        action: String? = nil,
        resourceType: String? = nil,
        resourceId: String? = nil,
        payloadFields: [WalletChallengePayloadField]? = nil
    ) {
        transactions.insert(
            WalletTransaction(
                connectionId: connectionId,
                type: type,
                status: status,
                title: title,
                detail: detail,
                remoteId: remoteId,
                webSessionId: webSessionId,
                webAcceptPath: webAcceptPath,
                appName: appName,
                action: action,
                resourceType: resourceType,
                resourceId: resourceId,
                payloadFields: payloadFields
            ),
            at: 0
        )
        saveTransactions()
    }

    private func acceptedInvitationDetail(for connection: WalletConnection, acceptance: LabAcceptance) -> String {
        var detail = "Holder \(acceptance.holderState), issuer \(acceptance.issuerState ?? "pending")"
        if let organizationName = connection.invitation.organizationName {
            detail += " for \(organizationName)"
        }
        return detail
    }

    private func registerIssuerOrganizationIfNeeded(_ connection: WalletConnection, acceptance: LabAcceptance) async -> String? {
        guard let organizationId = connection.invitation.organizationId,
              let organizationName = connection.invitation.organizationName else {
            return nil
        }

        do {
            try await labClient.registerIssuerOrganizationConnection(
                organizationId: organizationId,
                holderConnectionId: acceptance.holderConnectionId,
                issuerConnectionId: acceptance.issuerConnectionId,
                invitationId: acceptance.invitationMessageId,
                sourceWebAppURL: connection.invitation.sourceWebAppURL
            )
            return organizationName
        } catch {
            lastLabError = "Invitation accepted, but org registration failed: \(error.localizedDescription)"
            return nil
        }
    }

    private func updateTransaction(_ transaction: WalletTransaction, mutate: (inout WalletTransaction) -> Void) {
        guard let index = transactions.firstIndex(where: { $0.id == transaction.id }) else {
            return
        }

        mutate(&transactions[index])
        transactions[index].updatedAt = Date()
        saveTransactions()
    }

    private func clearLabMessages() {
        lastLabMessage = nil
        lastLabError = nil
    }

    private func load() {
        guard let data = UserDefaults.standard.data(forKey: storageKey) else {
            return
        }

        do {
            connections = try JSONDecoder.walletDecoder.decode([WalletConnection].self, from: data)
        } catch {
            connections = []
            lastImportError = "Stored wallet state could not be loaded."
        }
    }

    private func save() {
        do {
            let data = try JSONEncoder.walletEncoder.encode(connections)
            UserDefaults.standard.set(data, forKey: storageKey)
        } catch {
            lastImportError = "Wallet state could not be saved."
        }
    }

    private func loadTransactions() {
        guard let data = UserDefaults.standard.data(forKey: transactionsStorageKey) else {
            return
        }

        do {
            transactions = try JSONDecoder.walletDecoder.decode([WalletTransaction].self, from: data)
        } catch {
            transactions = []
            lastLabError = "Stored transaction state could not be loaded."
        }
    }

    /// Add a ledger entry and persist it. For extensions that record an
    /// answer given elsewhere than the challenge poller.
    func insertTransaction(_ transaction: WalletTransaction) {
        transactions.insert(transaction, at: 0)
        saveTransactions()
    }

    private func saveTransactions() {
        do {
            let data = try JSONEncoder.walletEncoder.encode(transactions)
            UserDefaults.standard.set(data, forKey: transactionsStorageKey)
        } catch {
            lastLabError = "Wallet transactions could not be saved."
        }
    }

    private func loadOrganizationProfiles() {
        guard let data = UserDefaults.standard.data(forKey: organizationProfilesStorageKey) else {
            return
        }

        do {
            organizationProfiles = try JSONDecoder.walletDecoder.decode([String: OrganizationProfile].self, from: data)
        } catch {
            organizationProfiles = [:]
            lastLabError = "Stored organization profiles could not be loaded."
        }
    }

    private func saveOrganizationProfiles() {
        do {
            let data = try JSONEncoder.walletEncoder.encode(organizationProfiles)
            UserDefaults.standard.set(data, forKey: organizationProfilesStorageKey)
        } catch {
            lastLabError = "Organization profiles could not be saved."
        }
    }
}

extension JSONDecoder {
    static var walletDecoder: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }
}

extension JSONEncoder {
    static var walletEncoder: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }
}

private final class WalletPasskeyCoordinator: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private var continuation: CheckedContinuation<WalletPasskeyCeremonyResponse, Error>?

    func register(
        options: WalletPasskeyOptions,
        preference: WalletPasskeyCredentialPreference
    ) async throws -> WalletPasskeyCeremonyResponse {
        guard let challenge = Data(base64URLEncoded: options.challenge),
              let userId = Data(base64URLEncoded: options.user?.id ?? ""),
              let relyingPartyId = options.rp?.id,
              !relyingPartyId.isEmpty
        else {
            throw WalletPasskeyError.invalidOptions
        }

        let name = options.user?.name ?? "identity@vanguardcs.ca"
        let displayName = options.user?.displayName ?? name
        let platformProvider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: relyingPartyId)
        let platformRequest = platformProvider.createCredentialRegistrationRequest(
            challenge: challenge,
            name: name,
            userID: userId
        )
        platformRequest.displayName = displayName

        let securityKeyProvider = ASAuthorizationSecurityKeyPublicKeyCredentialProvider(relyingPartyIdentifier: relyingPartyId)
        let securityKeyRequest = securityKeyProvider.createCredentialRegistrationRequest(
            challenge: challenge,
            displayName: displayName,
            name: name,
            userID: userId
        )
        securityKeyRequest.credentialParameters = [
            ASAuthorizationPublicKeyCredentialParameters(algorithm: ASCOSEAlgorithmIdentifier.ES256)
        ]

        switch preference {
        case .securityKey:
            return try await perform([securityKeyRequest])
        case .platform:
            return try await perform([platformRequest])
        }
    }

    func authenticate(options: WalletPasskeyOptions, relyingPartyId: String?) async throws -> WalletPasskeyCeremonyResponse {
        guard let challenge = Data(base64URLEncoded: options.challenge),
              let relyingPartyId,
              !relyingPartyId.isEmpty
        else {
            throw WalletPasskeyError.invalidOptions
        }

        let securityKeyProvider = ASAuthorizationSecurityKeyPublicKeyCredentialProvider(relyingPartyIdentifier: relyingPartyId)
        let platformProvider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: relyingPartyId)
        let securityKeyRequest = securityKeyProvider.createCredentialAssertionRequest(challenge: challenge)
        let platformRequest = platformProvider.createCredentialAssertionRequest(challenge: challenge)
        return try await perform([securityKeyRequest, platformRequest])
    }

    private func perform(_ requests: [ASAuthorizationRequest]) async throws -> WalletPasskeyCeremonyResponse {
        try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            let controller = ASAuthorizationController(authorizationRequests: requests)
            controller.delegate = self
            controller.presentationContextProvider = self
            controller.performRequests()
        }
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        defer { continuation = nil }

        if let credential = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration {
            continuation?.resume(
                returning: WalletPasskeyCeremonyResponse(
                    id: credential.credentialID.base64URLEncodedString(),
                    rawId: credential.credentialID.base64URLEncodedString(),
                    type: "public-key",
                    authenticatorAttachment: "platform",
                    response: WalletPasskeyAuthenticatorResponse(
                        clientDataJSON: credential.rawClientDataJSON.base64URLEncodedString(),
                        attestationObject: credential.rawAttestationObject?.base64URLEncodedString(),
                        authenticatorData: nil,
                        signature: nil,
                        userHandle: nil,
                        transports: ["internal"]
                    )
                )
            )
            return
        }

        if let credential = authorization.credential as? ASAuthorizationSecurityKeyPublicKeyCredentialRegistration {
            continuation?.resume(
                returning: WalletPasskeyCeremonyResponse(
                    id: credential.credentialID.base64URLEncodedString(),
                    rawId: credential.credentialID.base64URLEncodedString(),
                    type: "public-key",
                    authenticatorAttachment: "cross-platform",
                    response: WalletPasskeyAuthenticatorResponse(
                        clientDataJSON: credential.rawClientDataJSON.base64URLEncodedString(),
                        attestationObject: credential.rawAttestationObject?.base64URLEncodedString(),
                        authenticatorData: nil,
                        signature: nil,
                        userHandle: nil,
                        transports: ["usb", "nfc", "ble"]
                    )
                )
            )
            return
        }

        if let credential = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
            continuation?.resume(
                returning: WalletPasskeyCeremonyResponse(
                    id: credential.credentialID.base64URLEncodedString(),
                    rawId: credential.credentialID.base64URLEncodedString(),
                    type: "public-key",
                    authenticatorAttachment: "platform",
                    response: WalletPasskeyAuthenticatorResponse(
                        clientDataJSON: credential.rawClientDataJSON.base64URLEncodedString(),
                        attestationObject: nil,
                        authenticatorData: credential.rawAuthenticatorData.base64URLEncodedString(),
                        signature: credential.signature.base64URLEncodedString(),
                        userHandle: credential.userID?.base64URLEncodedString(),
                        transports: nil
                    )
                )
            )
            return
        }

        if let credential = authorization.credential as? ASAuthorizationSecurityKeyPublicKeyCredentialAssertion {
            continuation?.resume(
                returning: WalletPasskeyCeremonyResponse(
                    id: credential.credentialID.base64URLEncodedString(),
                    rawId: credential.credentialID.base64URLEncodedString(),
                    type: "public-key",
                    authenticatorAttachment: "cross-platform",
                    response: WalletPasskeyAuthenticatorResponse(
                        clientDataJSON: credential.rawClientDataJSON.base64URLEncodedString(),
                        attestationObject: nil,
                        authenticatorData: credential.rawAuthenticatorData.base64URLEncodedString(),
                        signature: credential.signature.base64URLEncodedString(),
                        userHandle: credential.userID?.base64URLEncodedString(),
                        transports: nil
                    )
                )
            )
            return
        }

        continuation?.resume(throwing: WalletPasskeyError.unsupportedCredential)
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        continuation?.resume(throwing: error)
        continuation = nil
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first { $0.isKeyWindow } ?? ASPresentationAnchor()
    }
}

private enum WalletPasskeyError: LocalizedError {
    case invalidOptions
    case unsupportedCredential

    var errorDescription: String? {
        switch self {
        case .invalidOptions:
            return "Aegis ID did not return usable passkey options for this wallet."
        case .unsupportedCredential:
            return "The platform returned a passkey credential type this wallet does not support yet."
        }
    }
}

// base64url lives in PasskeyAuthenticator.swift, which both this target and the
// credential provider extension compile. Two copies is a redeclaration.
