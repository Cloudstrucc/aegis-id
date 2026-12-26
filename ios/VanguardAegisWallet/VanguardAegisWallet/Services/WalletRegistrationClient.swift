import Foundation

// Product-path client for wallet identity, contact changes, recovery, and
// organization/credential acceptance.
//
// Everything here talks to the Aegis web app directly. Unlike LabAgentClient it
// never depends on ACA-Py, so these flows work against any deployment where the
// Aries lab is not running.
struct WalletRegistrationClient {
    var webAppURL = AegisWalletEnvironment.webAppURL
    /// Requests time out so a screen can never hang indefinitely.
    var timeout: TimeInterval = 20

    struct RegistrationResult: Decodable {
        let walletId: String
        let email: String
        let phone: String?
    }

    struct RecoveryCodesResult: Decodable {
        let walletId: String
        let codes: [String]
    }

    struct RecoveryOptions: Decodable {
        let walletId: String
        let canUseCodes: Bool
        let remainingCodes: Int
        let canUseOrgAttestation: Bool
        let connectedOrgIds: [String]
        let hardStop: Bool
    }

    struct RecoveryRequest: Decodable {
        let id: String
        let walletId: String
        let tier: String?
        let status: String
        let otpVerified: Bool
    }

    struct RecoveryStart: Decodable {
        let request: RecoveryRequest
        /// Present only outside production, where there is no SMS/email sender.
        let otp: String?
    }

    struct RecoveryCompletion: Decodable {
        let walletId: String
        let restoreScope: String
        let suspendsHighAssurance: Bool
        let coolingOffUntil: String?
        let contactFrozenUntil: String?
    }

    struct ContactChallenge: Decodable {
        let id: String
        let field: String
        let status: String
    }

    // MARK: - Registration

    func register(email: String, phone: String?, devicePublicKey: String, displayName: String?) async throws -> RegistrationResult {
        try await post(path: "api/wallet/register", body: [
            "email": email,
            "phone": phone ?? "",
            "devicePublicKey": devicePublicKey,
            "displayName": displayName ?? ""
        ])
    }

    /// Fetch the wallet profile. Throws `.notFound` when the server has no such
    /// wallet, which the app uses to detect a stale local identity.
    func fetchProfile(walletId: String) async throws -> RegistrationResult {
        try await get(path: "api/wallet/\(walletId)/profile")
    }

    func generateRecoveryCodes(walletId: String) async throws -> RecoveryCodesResult {
        try await post(path: "api/wallet/\(walletId)/recovery-codes/regenerate", body: [:])
    }

    // MARK: - Organization and credential acceptance

    /// What the server issued alongside the organization connection.
    ///
    /// Connecting the founding administrator's wallet also issues them their own
    /// credential in that organization, and `credential` names it so this device
    /// can finish accepting it in the same flow. Nothing else would ever send
    /// that invitation: there is no second QR and no list endpoint, so a
    /// credential the wallet ignored here would sit as "invited" forever.
    ///
    /// `credential` is null whenever none was issued — this is not the owner's
    /// wallet, one already exists, or the plan's credential limit is reached —
    /// and `credentialOutcome` says which of those it was.
    struct OrganizationAcceptance: Decodable {
        struct Credential: Decodable {
            let id: String
            let organizationId: String
        }

        let organizationId: String?
        let organizationName: String?
        let credential: Credential?
        let credentialOutcome: String?
        let credentialReason: String?
    }

    @discardableResult
    func acceptOrganizationInvitation(
        invitationId: String,
        walletId: String,
        sourceWebAppURL: String? = nil
    ) async throws -> OrganizationAcceptance {
        try await post(
            path: "api/wallet/organization-invitations/\(invitationId)/accept",
            body: ["walletId": walletId, "source": "ios-wallet"],
            baseURL: portalURL(sourceWebAppURL)
        )
    }

    func acceptCredentialInvitation(
        credentialId: String,
        organizationId: String,
        walletId: String,
        sourceWebAppURL: String? = nil
    ) async throws {
        let _: EmptyResponse = try await post(
            path: "api/wallet/credential-invitations/\(credentialId)/accept",
            body: ["organizationId": organizationId, "walletId": walletId, "source": "ios-wallet"],
            baseURL: portalURL(sourceWebAppURL)
        )
    }

    // MARK: - Root wallets and break glass

    struct RootWalletConfirmation: Decodable {
        let confirmed: Bool
        let walletId: String
        let message: String?
    }

    struct BreakGlassAuthorisation: Decodable {
        let authorised: Bool
        let walletId: String?
        let message: String?
    }

    /// Confirm this device's nomination as a root wallet.
    ///
    /// Both values come from the link: the organization nominated a specific
    /// Wallet ID, and the token bound to it is the whole authorization — which
    /// is why nominating alone grants nothing.
    func confirmRootWallet(
        walletId: String,
        token: String,
        sourceWebAppURL: String? = nil
    ) async throws -> RootWalletConfirmation {
        try await get(
            path: "api/root-wallets/confirm",
            query: ["wallet_id": walletId, "token": token],
            baseURL: portalURL(sourceWebAppURL)
        )
    }

    /// Authorise a break-glass code as a root wallet of the organization.
    ///
    /// The Wallet ID is **this device's own**, never one carried in the link.
    /// Any of the organization's confirmed root wallets may authorise, so the
    /// link cannot name one; supplying our own is what makes the authorisation
    /// evidence that a root wallet agreed rather than that somebody had a URL.
    func authoriseBreakGlass(
        walletId: String,
        token: String,
        sourceWebAppURL: String? = nil
    ) async throws -> BreakGlassAuthorisation {
        try await get(
            path: "api/break-glass/authorise",
            query: ["wallet_id": walletId, "token": token],
            baseURL: portalURL(sourceWebAppURL)
        )
    }

    struct SignInRequestView: Decodable {
        let challengeId: String
        let status: String
        let appName: String
        let clientId: String
        let requestedOrganizationId: String?
        let expiresAt: String
    }

    struct SignInAnswer: Decodable {
        let status: String
        let appName: String?
        let walletId: String?
    }

    /// What a sign-in request is, before the holder decides.
    func describeSignIn(challengeId: String, sourceWebAppURL: String? = nil) async throws -> SignInRequestView {
        try await get(
            path: "api/wallet-signin/\(challengeId)",
            baseURL: portalURL(sourceWebAppURL)
        )
    }

    /// Answer a sign-in request. **This device's own** Wallet ID is what
    /// authenticates the answer; the link named nobody.
    func answerSignIn(challengeId: String, walletId: String, approve: Bool, sourceWebAppURL: String? = nil) async throws -> SignInAnswer {
        try await post(
            path: "api/wallet-signin/\(challengeId)/\(approve ? "approve" : "decline")",
            body: ["walletId": walletId],
            baseURL: portalURL(sourceWebAppURL)
        )
    }

    struct RecoveryApproval: Decodable {
        let approved: Bool
        let approvalCount: Int
        let approvalsRequired: Int
        let isApproved: Bool
        let message: String?
    }

    /// Approve an administrator's recovery as a root wallet.
    ///
    /// Same shape as break-glass: the token says which request, and **this
    /// device's own** Wallet ID says who approved. The token was minted for
    /// this wallet alone, so two approvals genuinely mean two devices.
    func approveAccountRecovery(
        walletId: String,
        requestId: String,
        token: String,
        sourceWebAppURL: String? = nil
    ) async throws -> RecoveryApproval {
        try await get(
            path: "api/account-recovery/approve",
            query: ["wallet_id": walletId, "request_id": requestId, "token": token],
            baseURL: portalURL(sourceWebAppURL)
        )
    }

    // MARK: - Contact changes (challenge gated)

    func startContactChange(walletId: String, field: String, value: String) async throws -> ContactChallenge {
        try await post(path: "api/wallet/\(walletId)/contact/challenge", body: ["field": field, "value": value])
    }

    func resolveContactChange(challengeId: String, approve: Bool) async throws -> ContactChallenge {
        try await post(
            path: "api/wallet/contact/challenges/\(challengeId)/resolve",
            body: ["decision": approve ? "approve" : "decline"]
        )
    }

    // MARK: - Recovery

    func recoveryOptions(walletId: String) async throws -> RecoveryOptions {
        try await get(path: "api/wallet/\(walletId)/recovery-options")
    }

    func startRecovery(walletId: String?, email: String?) async throws -> RecoveryStart {
        try await post(path: "api/wallet/recovery/start", body: [
            "walletId": walletId ?? "",
            "email": email ?? ""
        ])
    }

    func verifyRecoveryOtp(requestId: String, otp: String) async throws -> RecoveryRequest {
        try await post(path: "api/wallet/recovery/\(requestId)/verify-otp", body: ["otp": otp])
    }

    func redeemRecoveryCode(requestId: String, code: String) async throws -> RecoveryRequest {
        try await post(path: "api/wallet/recovery/\(requestId)/redeem-code", body: ["code": code])
    }

    func requestOrgAttestation(requestId: String, organizationId: String) async throws -> RecoveryRequest {
        try await post(
            path: "api/wallet/recovery/\(requestId)/request-attestation",
            body: ["organizationId": organizationId]
        )
    }

    func recoveryStatus(requestId: String) async throws -> RecoveryRequest {
        try await get(path: "api/wallet/recovery/\(requestId)/status")
    }

    func completeRecovery(requestId: String, devicePublicKey: String) async throws -> RecoveryCompletion {
        try await post(
            path: "api/wallet/recovery/\(requestId)/complete",
            body: ["devicePublicKey": devicePublicKey]
        )
    }

    func cancelRecovery(requestId: String) async throws -> RecoveryRequest {
        try await post(path: "api/wallet/recovery/\(requestId)/cancel", body: [:])
    }

    // MARK: - Transport

    private struct EmptyResponse: Decodable {}

    private struct ServerError: Decodable {
        let error: ServerErrorBody?
        struct ServerErrorBody: Decodable {
            let message: String?
        }
    }

    private func portalURL(_ sourceWebAppURL: String?) -> URL {
        guard let sourceWebAppURL, let url = URL(string: sourceWebAppURL), url.host() != nil else {
            return webAppURL
        }
        return url
    }

    private func get<T: Decodable>(
        path: String,
        query: [String: String] = [:],
        baseURL: URL? = nil
    ) async throws -> T {
        var url = (baseURL ?? webAppURL).appending(path: path)
        if !query.isEmpty {
            url.append(queryItems: query.map(URLQueryItem.init))
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = timeout
        // These endpoints answer a browser with a page and a wallet with JSON.
        // Without this header the app would be parsing HTML for a yes or no.
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return try await send(request)
    }

    private func post<T: Decodable>(path: String, body: [String: String], baseURL: URL? = nil) async throws -> T {
        var request = URLRequest(url: (baseURL ?? webAppURL).appending(path: path))
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONSerialization.data(withJSONObject: body.filter { !$0.value.isEmpty })
        return try await send(request)
    }

    private func send<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw WalletRegistrationError.transport("No response from the Aegis service.")
        }
        guard (200..<300).contains(http.statusCode) else {
            let message = (try? JSONDecoder().decode(ServerError.self, from: data))?.error?.message
            // 404 means the server genuinely does not know this resource, which
            // callers treat differently from a transport or server failure.
            if http.statusCode == 404 {
                throw WalletRegistrationError.notFound(message ?? "Not found.")
            }
            throw WalletRegistrationError.server(message ?? "Request failed (\(http.statusCode)).")
        }
        if T.self == EmptyResponse.self {
            return EmptyResponse() as! T
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

enum WalletRegistrationError: LocalizedError {
    case transport(String)
    case server(String)
    case notFound(String)
    case walletMismatch

    var errorDescription: String? {
        switch self {
        case .transport(let message), .server(let message), .notFound(let message):
            return message
        case .walletMismatch:
            return "This invitation is for a different wallet."
        }
    }
}
