import AppKit
import SwiftUI

struct Status: Decodable, Sendable {
    var address: String?
    var version: String?
    var fingerprint: String?
    var compatible: Bool?
    var note: String?
    var build: String?
    var canPrepare: Bool?
    var error: String?
}

enum Setup {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let root = home.appendingPathComponent("Applications/T3 Studio/Studio")
    static let frontend = root.appendingPathComponent("Frontend")
    static let resources = Bundle.main.resourceURL!
    static var installed: Bool { FileManager.default.fileExists(atPath: root.path) }

    static func command(_ executable: String, _ args: [String]) throws -> Data {
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = args
        process.standardOutput = output
        process.standardError = FileHandle.standardError
        process.environment = ["HOME": home.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": NSTemporaryDirectory()]
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        if process.terminationStatus != 0 && data.isEmpty {
            throw CocoaError(.executableLoad)
        }
        return data
    }

    static func run(_ action: String, build: String?) -> Status {
        do {
            let files = FileManager.default
            if action == "install" && !installed {
                let parent = root.deletingLastPathComponent()
                try files.createDirectory(at: parent, withIntermediateDirectories: true)
                let stage = parent.appendingPathComponent(".setup-" + UUID().uuidString)
                try files.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                defer { try? files.removeItem(at: stage) }
                _ = try command("/usr/bin/tar", ["-xzf", resources.appendingPathComponent("Studio.tgz").path, "-C", stage.path])
                try files.moveItem(at: stage, to: root)
            }
            guard files.fileExists(atPath: root.appendingPathComponent("companion-release.json").path) else {
                return Status(error: "This folder contains an older installation. Move it to a backup before installing the managed version.")
            }
            let data = try command(root.appendingPathComponent("runtime/node").path, [
                resources.appendingPathComponent("control.mjs").path,
                action == "install" ? "start" : action, build ?? ""
            ])
            return try JSONDecoder().decode(Status.self, from: data)
        } catch {
            return Status(error: error.localizedDescription)
        }
    }
}

struct SetupWindow: View {
    @State private var status = Status()
    @State private var busy: String?
    @State private var copied = ""
    @State private var confirm = false
    @State private var recovery = false
    @State private var installed = Setup.installed
    @State private var started = false
    private let accent = Color.indigo
    private var ready: Bool { status.compatible == true && status.address != nil && busy == nil }
    private var title: String {
        if let busy { return busy }
        if !installed { return "Set up on this Mac" }
        if status.error != nil { return "Setup needs attention" }
        return ready ? "Ready to connect" : "Check compatibility"
    }
    private func run(_ action: String) {
        guard busy == nil else { return }
        let build = status.build
        busy = ["install":"Installing tools…", "start":"Starting services…", "check":"Checking releases…",
                "prepare":"Preparing update…", "apply":"Installing update…", "repair":"Restarting frontend…"][action]
        copied = ""
        Task {
            let result = await Task.detached { Setup.run(action, build: build) }.value
            status = result
            installed = Setup.installed
            busy = nil
            if result.error != nil { recovery = true }
        }
    }
    private func copy(_ value: String, kind: String) {
        NSPasteboard.general.clearContents()
        if NSPasteboard.general.setString(value, forType: .string) { copied = kind }
    }
    private func step(_ number: Int, _ message: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(String(number)).font(.system(size: 12, weight: .semibold, design: .rounded))
                .foregroundStyle(accent).frame(width: 23, height: 23).background(accent.opacity(0.12), in: Circle())
            Text(message).fixedSize(horizontal: false, vertical: true)
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 19) {
            HStack(spacing: 13) {
                Image(nsImage: NSApplication.shared.applicationIconImage).resizable().frame(width: 58, height: 58)
                VStack(alignment: .leading, spacing: 4) {
                    Text("T3 Extensions").font(.system(size: 23, weight: .semibold))
                    HStack(spacing: 7) {
                        if busy != nil { ProgressView().controlSize(.small) }
                        else { Circle().fill(ready ? Color.green : installed ? Color.orange : accent).frame(width: 8, height: 8) }
                        Text(title).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if installed {
                    Button("Open T3 Code") {
                        NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications/T3 Code (Nightly).app"))
                    }
                }
            }
            if !installed {
                Text("Install Studio and Clips for T3 Code Nightly. The local frontend and media service start at login. They keep running when you close this window.")
                Text("New projects go in Movies → T3 Studio.").foregroundStyle(.secondary)
                Button("Install and start") { run("install") }.buttonStyle(.borderedProminent).controlSize(.large)
            } else {
                if let error = status.error {
                    Text(error).foregroundStyle(.orange).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                VStack(alignment: .leading, spacing: 11) {
                    Text("Frontend URL").fontWeight(.semibold)
                    Text(status.address ?? "Waiting for verification…")
                        .font(.system(size: 16, design: .monospaced)).textSelection(.enabled)
                        .foregroundStyle(ready ? Color.primary : Color.secondary)
                    Button {
                        if let url = status.address { copy(url, kind: "url") }
                    } label: {
                        Label(copied == "url" ? "Copied" : "Copy frontend URL",
                              systemImage: copied == "url" ? "checkmark" : "doc.on.doc").frame(maxWidth: .infinity)
                    }.buttonStyle(.borderedProminent).controlSize(.large).disabled(!ready)
                }.padding(18).background(.background, in: RoundedRectangle(cornerRadius: 14))
                VStack(alignment: .leading, spacing: 9) {
                    step(1, "In T3 Code, open **View → Use Custom Frontend…**")
                    step(2, "Paste the URL and choose **Trust and Use**.")
                    if let fingerprint = status.fingerprint {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("If T3 asks, check that this fingerprint matches.").foregroundStyle(.secondary)
                            Text(fingerprint).font(.system(size: 13, weight: .medium, design: .monospaced)).textSelection(.enabled)
                        }.padding(.leading, 35)
                    }
                    step(3, "Choose **Tools** in the sidebar to open Studio or Clips.")
                }
                Divider()
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        if let version = status.version { Text("T3 Code " + version).fontWeight(.medium) }
                        Text(status.note ?? "Checking your local installation.").font(.callout).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer()
                    if status.build != nil { Button("Install and restart") { confirm = true } }
                    else if status.canPrepare == true { Button("Prepare update") { run("prepare") } }
                    else { Button("Check for updates") { run("check") } }
                }
                DisclosureGroup("Recovery", isExpanded: $recovery) {
                    VStack(alignment: .leading, spacing: 9) {
                        Text("If T3 cannot connect, choose View → Restore Bundled Frontend. Restart the local frontend or paste the folder path instead.").foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        HStack {
                            Button("Restart frontend") { run("repair") }
                            Button(copied == "path" ? "Path copied" : "Copy folder path") { copy(Setup.frontend.path, kind: "path") }
                            Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([Setup.frontend]) }
                        }
                    }.padding(.top, 8)
                }
            }
        }
        .padding(26).frame(width: 512, alignment: .leading).fixedSize(horizontal: false, vertical: true)
        .tint(accent).disabled(busy != nil)
        .onAppear { if installed && !started { started = true; run("start") } }
        .alert("Install this update?", isPresented: $confirm) {
            Button("Cancel", role: .cancel) {}
            Button("Install and restart") { run("apply") }
        } message: { Text("Save your work first. T3 may reload all windows and clear undo history.") }
    }
}

class Delegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
@main struct ExtensionsSetup: App {
    @NSApplicationDelegateAdaptor(Delegate.self) var delegate
    var body: some Scene {
        Window("T3 Extensions", id: "setup") { SetupWindow() }
            .windowResizability(.contentSize)
            .windowStyle(.hiddenTitleBar)
    }
}
