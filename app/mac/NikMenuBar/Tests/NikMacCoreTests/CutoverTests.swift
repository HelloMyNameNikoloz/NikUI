import Foundation
import Testing
import NikCore
import NikMacIdentity
@testable import NikMacCore

private actor CutoverTrace {
    var events: [String] = []
    func add(_ value: String) { events.append(value) }
    func values() -> [String] { events }
}
private actor TestCutoverBackend: CutoverBackend {
    let trace: CutoverTrace
    let responses: [String: JSONValue]
    init(_ trace: CutoverTrace, responses: [String: JSONValue] = [:]) { self.trace = trace; self.responses = responses }
    func command(_ action: String, arguments: JSONValue) async -> JSONValue {
        await trace.add(action)
        if let response = responses[action] { return response }
        if action == "review" { return .object(["ok": .bool(true), "ready": .bool(true), "blockers": .array([]),
            "profile": .string("chosen-profile"), "token": .string("review-hash")]) }
        return .object(["ok": .bool(true)])
    }
}
@MainActor private final class TestCutoverService: CutoverService {
    let trace: CutoverTrace
    var approval = false
    var preflightFailure = false
    var startFailure: String?
    var stopWaitFailure: String?
    var unregisterFailure: String?
    init(_ trace: CutoverTrace) { self.trace = trace }
    func stopAndWaitForExit() async throws { await trace.add("stop-wait"); if let stopWaitFailure { throw IdentityFailure(stopWaitFailure) } }
    func registerForCutover() async throws { await trace.add("register"); if approval { throw IdentityFailure("SERVICE_REQUIRES_APPROVAL") } }
    func preflightForCutover() async throws { await trace.add("preflight"); if preflightFailure { throw IdentityFailure("ENGINE_PREFLIGHT_FAILED", diagnostics: ["exitStatus": "42", "output": "preflight failure"]) } }
    func start() async throws { await trace.add("start"); if let startFailure { throw IdentityFailure(startFailure) } }
    func stop() async { await trace.add("stop") }
    func unregisterAfterHandback() async throws { await trace.add("unregister"); if let unregisterFailure { throw IdentityFailure(unregisterFailure) } }
}
@Suite("Attended Mac cutover actions") @MainActor struct CutoverTests {
    @Test func custodyRetryIsExplicitAndDoesNotRegisterTheEngine() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let backend = TestCutoverBackend(trace, responses: ["review": .object(["ok": .bool(true), "ready": .bool(false),
            "profile": .string("chosen-profile"), "blockers": .array([.string("KEEPER_RESCUE_SUPERVISION_PROGRAM_MISSING")])])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
        await coordinator.refresh(); await coordinator.refresh()
        #expect(await trace.values() == ["review", "review"])
        #expect(!coordinator.mayMove && coordinator.blockers == ["KEEPER_RESCUE_SUPERVISION_PROGRAM_MISSING"])
        await coordinator.retryCustody()
        #expect(await trace.values() == ["review", "review", "repair-custody", "review"])
        #expect(CutoverBlockerText.message(coordinator.blockers[0], review: .null).contains("Retry Custody"))
    }
    @Test func recordPhoneRouteUsesTheSelectedBridgeWithoutRegisteringAnEngine() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true)
        await coordinator.refresh(); await coordinator.recordPhoneRoute(sourceID: "source-window")
        #expect(await trace.values() == ["review", "record-phone-route", "review"])
        #expect(coordinator.problem == nil)
    }
    @Test func portBlockerDisablesMoveBeforeRegistration() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let backend = TestCutoverBackend(trace, responses: ["review": .object(["ok": .bool(true), "ready": .bool(false),
            "profile": .string("chosen-profile"), "token": .string("review-hash"), "blockers": .array([.string("PORT_IN_USE")])])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(!coordinator.mayMove && coordinator.blockers == ["PORT_IN_USE"])
        #expect(await trace.values() == ["review"])
    }
    @Test func moveAndRestoreFailuresBothRemainVisible() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let backend = TestCutoverBackend(trace, responses: [
            "move": .object(["ok": .bool(false), "code": .string("SOURCE_MANIFEST_INCOMPLETE"),
                "diagnostics": .object(["recovery": .object(["code": .string("SOURCE_RETURN_TARGET_REQUIRED")])])]),
            "cancel": .object(["ok": .bool(true), "legacy": .bool(false)])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(coordinator.stage == "recovery required")
        #expect(coordinator.problem == "SOURCE_MANIFEST_INCOMPLETE")
        #expect(coordinator.recoveryProblem == "SOURCE_RETURN_TARGET_REQUIRED")
    }
    @Test func moveRefusedByTheEngineStartupCheckNeverRegistersOrTransfers() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let backend = TestCutoverBackend(trace, responses: ["check-move": .object(["ok": .bool(false), "code": .string("CODEX_ACCOUNT_MISMATCH"),
            "diagnostics": .object(["paths": .array([.string("sources[0].files.codexAccount.home")])])])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move"])
        #expect(coordinator.stage == "review" && coordinator.problem == "CODEX_ACCOUNT_MISMATCH" && coordinator.returnMessage == nil)
        #expect(CutoverBlockerText.message("CODEX_ACCOUNT_MISMATCH", review: .null).contains("Nothing has moved"))
    }
    @Test func reviewAndClosingHaveNoRegistrationOrEnrollmentEffects() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true)
        #expect(await trace.values().isEmpty)
        await coordinator.refresh()
        #expect(await trace.values() == ["review"])
        #expect(coordinator.mayMove)
    }
    @Test func clickValidatesIdleEngineBeforeCommittingThenStartsEnrollsAndSwitches() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "enroll", "finish"])
        #expect(coordinator.stage == "ready" && coordinator.problem == nil)
        await coordinator.handBack()
        #expect(await trace.values().suffix(3) == ["handback", "stop", "unregister"])
    }
    @Test func approvalDoesNotFenceSourceAndBuildTreeCopyCannotRegister() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace); service.approval = true
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move", "register"])
        #expect(coordinator.problem == "SERVICE_REQUIRES_APPROVAL")
        let copy = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: false)
        await copy.refresh(); await copy.move { await trace.add("enroll") }
        #expect(!copy.mayMove && copy.blockers.contains("INSTALL_IN_APPLICATIONS_REQUIRED"))
        #expect(await trace.values() == ["review", "check-move", "register", "review"])
    }
    // R52: enrollment failing on a healthy engine shows the error and keeps
    // the engine; it never tears the Move down.
    @Test func failedEnrollmentOnAHealthyEngineKeepsTheEngine() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { throw IdentityFailure("KEYCHAIN_DENIED") }
        #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "finish"])
        #expect(coordinator.stage == "engine running" && coordinator.problem == "KEYCHAIN_DENIED")
        #expect(coordinator.returnMessage == nil && coordinator.recoveryProblem == nil)
    }
    @Test func committedReturnAfterAHealthyStartUsesTheLiveEngine() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let backend = TestCutoverBackend(trace, responses: ["finish": .object(["ok": .bool(false), "code": .string("SERVICE_UNAVAILABLE")])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "enroll", "finish", "restore", "stop", "unregister"])
        #expect(coordinator.stage == "legacy restored" && coordinator.returnMessage?.contains("SERVICE_UNAVAILABLE") == true)
    }
    // R52: a failed start may still be starting or restarting under launchd.
    // The engine is stopped and proved gone before any return.
    @Test func failedStartIsStoppedAndProvedGoneBeforeRestore() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        service.startFailure = "ENGINE_START_TIMEOUT"; service.stopWaitFailure = "ENGINE_STOP_TIMEOUT"
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "stop-wait"])
        #expect(coordinator.stage == "recovery required" && coordinator.recoveryProblem == "ENGINE_STOP_TIMEOUT" && coordinator.returnMessage == nil)
    }
    // R52: once restore succeeded everything is back; a later removal failure
    // is its own report, never "recovery required".
    @Test func removalFailureAfterASuccessfulReturnIsReportedSeparately() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        service.startFailure = "STORAGE_UNAVAILABLE"; service.unregisterFailure = "SERVICE_UNREGISTER_FAILED"
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values().suffix(4) == ["stop-wait", "restore", "stop", "unregister"])
        #expect(coordinator.stage == "legacy restored" && coordinator.recoveryProblem == nil)
        #expect(coordinator.returnMessage?.contains("STORAGE_UNAVAILABLE") == true)
        #expect(coordinator.serviceCleanupProblem == "SERVICE_UNREGISTER_FAILED")
    }
    // R52: Login Items approval after commit waits (windows sealed, runs held)
    // and can be retried; it returns only when waiting is not safe.
    @Test func approvalAfterCommitWaitsOnlyWhileTheWindowsAreHeld() async {
        for safe in [true, false] {
            let trace = CutoverTrace(), service = TestCutoverService(trace); service.startFailure = "SERVICE_REQUIRES_APPROVAL"
            let backend = TestCutoverBackend(trace, responses: ["held-state": .object(["ok": .bool(true), "safe": .bool(safe)])])
            let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
            await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
            if safe {
                #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "held-state"])
                #expect(coordinator.stage == "approval required" && coordinator.problem == "SERVICE_REQUIRES_APPROVAL" && coordinator.returnMessage == nil)
                service.startFailure = nil
                await coordinator.retryStartAfterApproval { await trace.add("enroll") }
                #expect(await trace.values().suffix(3) == ["start", "enroll", "finish"])
                #expect(coordinator.stage == "ready")
            } else {
                #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "held-state", "stop-wait", "restore", "stop", "unregister"])
                #expect(coordinator.stage == "legacy restored" && coordinator.returnMessage?.contains("SERVICE_REQUIRES_APPROVAL") == true)
            }
        }
    }
    // R51: the engine failed in composition after import. The user had to find
    // and press Restore VS Code. The app now returns everything by itself.
    @Test func engineStartFailureAfterImportReturnsAutomaticallyAndSaysSo() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace); service.startFailure = "STORAGE_UNAVAILABLE"
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true,
            disconnect: { await trace.add("disconnect") })
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "stop-wait", "restore", "disconnect", "stop", "unregister"])
        #expect(coordinator.stage == "legacy restored" && coordinator.recoveryProblem == nil)
        #expect(coordinator.returnMessage?.hasPrefix("Move didn't finish — everything is back in VS Code") == true)
        #expect(coordinator.returnMessage?.contains("STORAGE_UNAVAILABLE") == true)
        #expect(!CutoverBlockerText.message("STORAGE_UNAVAILABLE", review: .null).contains("retry Restore VS Code"))
    }
    @Test func automaticReturnThatFailsLeavesRestoreAvailable() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace); service.startFailure = "STORAGE_UNAVAILABLE"
        let backend = TestCutoverBackend(trace, responses: ["restore": .object(["ok": .bool(false), "code": .string("SOURCE_RETURN_TARGET_REQUIRED")])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move", "register", "preflight", "move", "start", "stop-wait", "restore"])
        #expect(coordinator.stage == "recovery required" && coordinator.problem == "STORAGE_UNAVAILABLE")
        #expect(coordinator.recoveryProblem == "SOURCE_RETURN_TARGET_REQUIRED" && coordinator.returnMessage == nil)
    }
    @Test func restoreIsAvailableAfterRelaunchWithoutAReviewOrConnectedEditor() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: false)
        #expect(!coordinator.mayMove)
        await coordinator.restoreVSCode()
        #expect(await trace.values() == ["restore", "stop", "unregister"])
        #expect(coordinator.stage == "legacy restored" && coordinator.problem == nil)
    }
    @Test func failedIdleEnginePreflightNeverCommitsOrEnrolls() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace); service.preflightFailure = true
        let backend = TestCutoverBackend(trace, responses: ["cancel": .object(["ok": .bool(true), "legacy": .bool(true)])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true)
        await coordinator.refresh(); await coordinator.move { await trace.add("enroll") }
        #expect(await trace.values() == ["review", "check-move", "register", "preflight", "cancel"])
        #expect(coordinator.problem == "ENGINE_PREFLIGHT_FAILED" && coordinator.stage == "review")
        #expect(coordinator.problemDiagnostics == ["exitStatus": "42", "output": "preflight failure"])
    }
    @Test func handbackAndRestoreDisconnectTheServiceClientBeforeRemovingTheEngine() async {
        for restore in [false, true] {
            let trace = CutoverTrace(), service = TestCutoverService(trace)
            let coordinator = MacCutoverCoordinator(backend: TestCutoverBackend(trace), service: service, installed: true,
                disconnect: { await trace.add("disconnect") })
            if restore { await coordinator.restoreVSCode() } else { await coordinator.handBack() }
            #expect(await trace.values() == [restore ? "restore" : "handback", "disconnect", "stop", "unregister"])
            #expect(coordinator.stage == "legacy restored" && coordinator.problem == nil)
        }
    }
    @Test func failedCurrentStateReturnKeepsTheAppClientAvailableForRecovery() async {
        let trace = CutoverTrace(), service = TestCutoverService(trace)
        let backend = TestCutoverBackend(trace, responses: ["handback": .object(["ok": .bool(false), "code": .string("CURRENT_STATE_EXPORT_REQUIRED")])])
        let coordinator = MacCutoverCoordinator(backend: backend, service: service, installed: true,
            disconnect: { await trace.add("disconnect") })
        await coordinator.handBack()
        #expect(await trace.values() == ["handback"])
        #expect(coordinator.stage == "recovery required" && coordinator.problem == "CURRENT_STATE_EXPORT_REQUIRED")
    }
}
