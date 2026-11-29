import Foundation
import Observation
import NikCore
import NikMacIdentity

public protocol CutoverBackend: Sendable {
    func command(_ action: String, arguments: JSONValue) async throws -> JSONValue
    func cancel() async
}
public extension CutoverBackend { func cancel() async {} }
@MainActor public protocol CutoverService: AnyObject {
    func registerForCutover() async throws
    func preflightForCutover() async throws
    func start() async throws
    func stop() async throws
    func unregisterAfterHandback() async throws
    func cancelCutoverRegistration() async throws
    /// Stop the engine and return only once launchd reports no engine process.
    func stopAndWaitForExit() async throws
}
public extension CutoverService {
    func cancelCutoverRegistration() async throws {}
    func stopAndWaitForExit() async throws { try await stop() }
}

/// A button-driven native orchestration layer. Constructing it has no effects.
/// Durable ownership and recovery live in the bundled coordinator, not a sheet.
@MainActor @Observable public final class MacCutoverCoordinator {
    public private(set) var review: JSONValue = .null
    public private(set) var working = false
    public private(set) var stage = "review"
    public private(set) var problem: String?
    public private(set) var problemDiagnostics: [String: String] = [:]
    public private(set) var recoveryProblem: String?
    /// Set when a Move stopped part-way and NikUI returned every chat to VS Code
    /// on its own. The user has nothing to restore by hand.
    public private(set) var returnedAfterFailure: String?
    /// A stop/unregister failure after everything was already back in VS Code.
    /// Reported on its own; it is never "recovery required".
    public private(set) var serviceCleanupProblem: String?
    public var returnMessage: String? {
        returnedAfterFailure.map { "Move didn't finish — everything is back in VS Code. (\($0))" }
    }
    public let installed: Bool
    @ObservationIgnored private let backend: any CutoverBackend
    @ObservationIgnored private let service: any CutoverService
    @ObservationIgnored private let disconnect: @MainActor () async -> Void
    public init(backend: any CutoverBackend, service: any CutoverService, installed: Bool,
                disconnect: @escaping @MainActor () async -> Void = {}) {
        self.backend = backend; self.service = service; self.installed = installed
        self.disconnect = disconnect
    }
    public var blockers: [String] {
        (installed ? [] : ["INSTALL_IN_APPLICATIONS_REQUIRED"]) + review["blockers"].arrayValue.compactMap(\.stringValue)
    }
    public var mayMove: Bool { !working && installed && review["ready"].boolValue == true && blockers.isEmpty }
    public func cancelOperation() async { await backend.cancel() }
    public func retryCustody() async {
        guard !working, let profile = review["profile"].stringValue else { return }
        working = true; defer { working = false }
        do {
            try requireSuccess(try await backend.command("repair-custody", arguments: .object(["profile": .string(profile)])))
            review = try await backend.command("review", arguments: .object(["profile": .string(profile)]))
            try requireSuccess(review); problem = nil
        } catch { problem = Self.code(error) }
    }
    public func recordPhoneRoute(sourceID: String) async {
        guard !working, let profile = review["profile"].stringValue else { return }
        working = true; defer { working = false }
        do {
            try requireSuccess(try await backend.command("record-phone-route", arguments: .object([
                "profile": .string(profile), "sourceID": .string(sourceID)])))
            review = try await backend.command("review", arguments: .object(["profile": .string(profile)]))
            try requireSuccess(review); problem = nil
        } catch { problem = Self.code(error) }
    }
    public func forgetReturn(_ saved: JSONValue) async {
        guard !working, let profile = review["profile"].stringValue else { return }
        working = true; defer { working = false }
        do {
            var arguments = saved.objectValue
            arguments["profile"] = .string(profile); arguments["confirmed"] = .bool(true)
            try requireSuccess(try await backend.command("forget-return", arguments: .object(arguments)))
            review = try await backend.command("review", arguments: .object(["profile": .string(profile)]))
            try requireSuccess(review); problem = nil; recoveryProblem = nil
        } catch { problem = Self.code(error) }
    }
    public func refresh(profile: String? = nil, rollback: Bool = false) async {
        guard !working else { return }; working = true; defer { working = false }
        do {
            review = try await backend.command(rollback ? "handback-review" : "review", arguments: .object(profile.map { ["profile": .string($0)] } ?? [:]))
            try requireSuccess(review); problem = nil; recoveryProblem = nil
        } catch { problem = Self.code(error) }
    }
    public func move(enroll: () async throws -> Void) async {
        guard mayMove, let profile = review["profile"].stringValue, let token = review["token"].stringValue else { return }
        working = true; defer { working = false }
        recoveryProblem = nil; problemDiagnostics = [:]; returnedAfterFailure = nil; serviceCleanupProblem = nil
        var committed = false, registering = false, transferring = false, engineHealthy = false
        do {
            // First step: the windows export read-only and the engine's own
            // startup validation runs on that state. Nothing is released yet.
            stage = "checking your chats"
            try requireSuccess(try await backend.command("check-move", arguments: .object(["profile": .string(profile), "token": .string(token)])))
            registering = true
            stage = "registering"; try await service.registerForCutover()
            stage = "checking engine"; try await service.preflightForCutover()
            stage = "transferring"; transferring = true
            try requireSuccess(try await backend.command("move", arguments: .object(["profile": .string(profile), "token": .string(token)])))
            committed = true; stage = "starting"; try await service.start()
            engineHealthy = true
            // The engine is up and owns everything. An app enrollment failure
            // is shown, never a reason to tear a healthy engine down.
            stage = "enrolling"
            var enrollFailure: String?
            do { try await enroll() } catch {
                enrollFailure = Self.code(error); problemDiagnostics = (error as? IdentityFailure)?.diagnostics ?? [:]
            }
            stage = "connecting editors"; try requireSuccess(try await backend.command("finish", arguments: .object([:])))
            recoveryProblem = nil
            if let enrollFailure { stage = "engine running"; problem = enrollFailure } else { stage = "ready"; problem = nil }
        } catch {
            let failure = Self.code(error)
            problemDiagnostics = (error as? IdentityFailure)?.diagnostics ?? [:]
            if committed && !engineHealthy && failure == "SERVICE_REQUIRES_APPROVAL",
               await windowsHeldSafely() {
                // Login Items approval is a user step, not a failure. The
                // windows keep every chat and hold their runs meanwhile.
                stage = "approval required"; problem = failure
            } else if committed {
                // The engine owns the import but did not come up (or the app
                // could not reach it). Return everything to VS Code now rather
                // than leaving sealed windows until the user presses Restore.
                await returnAfterCommittedFailure(failure, engineHealthy: engineHealthy)
            } else if !registering || failure == "SERVICE_REQUIRES_APPROVAL" { stage = "review"; problem = failure }
            else {
                do {
                    let cancellation = try await backend.command("cancel", arguments: .object([:]))
                    guard cancellation["legacy"].boolValue == true else { throw IdentityFailure("CUTOVER_RECOVERY_REQUIRED") }
                    try await service.cancelCutoverRegistration(); stage = "review"; problem = failure
                    if transferring { returnedAfterFailure = failure }
                } catch { stage = "recovery required"; problem = failure; recoveryProblem = recoveryProblem ?? Self.code(error) }
            }
        }
    }
    /// After Login Items approval: start the committed engine again.
    public func retryStartAfterApproval(enroll: () async throws -> Void) async {
        guard !working, stage == "approval required" else { return }
        working = true; defer { working = false }
        var engineHealthy = false
        do {
            stage = "starting"; try await service.start(); engineHealthy = true
            stage = "enrolling"
            var enrollFailure: String?
            do { try await enroll() } catch { enrollFailure = Self.code(error) }
            stage = "connecting editors"; try requireSuccess(try await backend.command("finish", arguments: .object([:])))
            if let enrollFailure { stage = "engine running"; problem = enrollFailure } else { stage = "ready"; problem = nil }
        } catch {
            let failure = Self.code(error)
            if !engineHealthy && failure == "SERVICE_REQUIRES_APPROVAL", await windowsHeldSafely() { stage = "approval required"; problem = failure }
            else { await returnAfterCommittedFailure(failure, engineHealthy: engineHealthy) }
        }
    }
    /// The coordinator's proof that every window is borrowed with its runs held.
    private func windowsHeldSafely() async -> Bool {
        guard let held = try? await backend.command("held-state", arguments: .object([:])) else { return false }
        return held["ok"].boolValue == true && held["safe"].boolValue == true
    }
    /// Never return while the engine may still be starting or running: a
    /// failed start is stopped and its process proved gone first. Once the
    /// coordinator's `restore` succeeds everything is back in VS Code; a later
    /// stop/unregister failure is reported separately.
    private func returnAfterCommittedFailure(_ failure: String, engineHealthy: Bool) async {
        do {
            if !engineHealthy { stage = "stopping"; try await service.stopAndWaitForExit() }
            stage = "returning current state"
            try requireSuccess(try await backend.command("restore", arguments: .object([:])))
        } catch {
            stage = "recovery required"; problem = failure; recoveryProblem = recoveryProblem ?? Self.code(error)
            return
        }
        returnedAfterFailure = failure; problem = failure; recoveryProblem = nil
        do {
            await disconnect()
            try await service.stop()
            try await service.unregisterAfterHandback()
        } catch { serviceCleanupProblem = Self.code(error) }
        stage = "legacy restored"
    }
    public func handBack() async {
        guard !working else { return }; working = true; defer { working = false }
        do { try await handbackEffects(); stage = "legacy restored"; problem = nil; recoveryProblem = nil }
        catch { stage = "recovery required"; problem = Self.code(error) }
    }
    public func restoreVSCode() async {
        guard !working else { return }; working = true; defer { working = false }
        do { try await handbackEffects(action: "restore"); stage = "legacy restored"; problem = nil; recoveryProblem = nil }
        catch { stage = "recovery required"; problem = Self.code(error) }
    }
    private func handbackEffects(action: String = "handback") async throws {
        stage = "returning current state"
        try requireSuccess(try await backend.command(action, arguments: .object([:])))
        await disconnect()
        stage = "stopping"; try await service.stop()
        stage = "unregistering"; try await service.unregisterAfterHandback()
    }
    private func requireSuccess(_ value: JSONValue) throws {
        guard value["ok"].boolValue == true else {
            recoveryProblem = value["diagnostics"]["recovery"]["code"].stringValue
            throw IdentityFailure(value["code"].stringValue ?? "CUTOVER_UNAVAILABLE")
        }
    }
    private static func code(_ error: any Error) -> String { (error as? IdentityFailure)?.code ?? MacAppSession.code(error) }
}
