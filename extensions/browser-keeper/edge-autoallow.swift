// edge-autoallow — presses "Allow" on Edge's "Allow remote debugging?" dialog, but ONLY when every client
// connected to Edge's DevTools port is pi-browser-harness's daemon. Started on demand by pi-browser-keeper via
// `launchctl kickstart gui/$UID/com.pi.edge-autoallow`; scans for up to --timeout seconds, then exits.
//
// Needs Accessibility permission (System Settings > Privacy & Security > Accessibility) for THIS binary.
//
// Usage: edge-autoallow [--timeout 300] [--dry-run] [--check]

import AppKit
import ApplicationServices
import Foundation

let home = FileManager.default.homeDirectoryForCurrentUser.path
let logPath = "\(home)/Library/Logs/pi-browser/autoallow.log"
let daemonMarker = ProcessInfo.processInfo.environment["PI_BROWSER_DAEMON_MAIN"] ?? "\(home)/.pi/agent/npm/node_modules/pi-browser-harness/src/daemon/main.ts"
let browsers: [(bundle: String, portFile: String)] = [
  ("com.microsoft.edgemac", "\(home)/Library/Application Support/Microsoft Edge/DevToolsActivePort"),
  ("com.microsoft.edgemac.Beta", "\(home)/Library/Application Support/Microsoft Edge Beta/DevToolsActivePort"),
  ("com.microsoft.edgemac.Dev", "\(home)/Library/Application Support/Microsoft Edge Dev/DevToolsActivePort"),
  ("com.google.Chrome", "\(home)/Library/Application Support/Google/Chrome/DevToolsActivePort"),
]
let alertTitles = ["allow remote debugging", "remote debugging", "gỡ lỗi từ xa"]
let allowLabels = ["Allow", "Cho phép"]

var args = CommandLine.arguments.dropFirst()
var timeout: Double = 300
var dryRun = false
var checkOnly = false
while let a = args.popFirst() {
  switch a {
  case "--timeout": timeout = Double(args.popFirst() ?? "300") ?? 300
  case "--dry-run": dryRun = true
  case "--check": checkOnly = true
  default: break
  }
}

func log(_ s: String) {
  let line = "\(ISO8601DateFormatter().string(from: Date())) [\(getpid())] \(s)\n"
  try? FileManager.default.createDirectory(atPath: (logPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
  if let h = FileHandle(forWritingAtPath: logPath) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile() }
  else { FileManager.default.createFile(atPath: logPath, contents: line.data(using: .utf8)) }
  FileHandle.standardError.write(line.data(using: .utf8)!)
}

func run(_ path: String, _ argv: [String]) -> String {
  let p = Process(); p.executableURL = URL(fileURLWithPath: path); p.arguments = argv
  let pipe = Pipe(); p.standardOutput = pipe; p.standardError = FileHandle.nullDevice
  do { try p.run() } catch { return "" }
  let data = pipe.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
  return String(data: data, encoding: .utf8) ?? ""
}

// ---- Accessibility helpers ----
func attr(_ e: AXUIElement, _ a: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ a: String) -> String { (attr(e, a) as? String) ?? "" }
func children(_ e: AXUIElement) -> [AXUIElement] { (attr(e, "AXChildren") as? [AXUIElement]) ?? [] }

func findAlert(_ e: AXUIElement, depth: Int) -> AXUIElement? {
  if depth > 4 { return nil }
  let role = str(e, "AXRole")
  if role == "AXWebArea" || role == "AXToolbar" || role == "AXTabGroup" { return nil }
  if str(e, "AXSubrole") == "AXApplicationAlert" {
    let t = (str(e, "AXTitle") + " " + str(e, "AXDescription")).lowercased()
    if alertTitles.contains(where: { t.contains($0) }) { return e }
  }
  for k in children(e) { if let f = findAlert(k, depth: depth + 1) { return f } }
  return nil
}
func findButton(_ e: AXUIElement, depth: Int) -> AXUIElement? {
  if depth > 10 { return nil }
  if str(e, "AXRole") == "AXButton" && allowLabels.contains(str(e, "AXTitle")) { return e }
  for k in children(e) { if let f = findButton(k, depth: depth + 1) { return f } }
  return nil
}

// ---- Guard: who is connected to the DevTools port? ----
/// The DevTools port: from DevToolsActivePort when readable, else the browser's own loopback LISTEN sockets
/// (a launchd job is usually not allowed to read another app's Application Support folder).
func devtoolsPorts(_ file: String, browserPid: pid_t) -> [Int] {
  if let s = try? String(contentsOfFile: file, encoding: .utf8),
     let p = Int(s.split(separator: "\n").first?.trimmingCharacters(in: .whitespaces) ?? "") { return [p] }
  let out = run("/usr/sbin/lsof", ["-nP", "-a", "-p", String(browserPid), "-iTCP", "-sTCP:LISTEN", "-Fn"])
  var ports: [Int] = []
  for line in out.split(separator: "\n") where line.hasPrefix("n127.0.0.1:") || line.hasPrefix("n[::1]:") || line.hasPrefix("nlocalhost:") {
    if let p = Int(line.split(separator: ":").last ?? "") { ports.append(p) }
  }
  return ports
}

/// Client-side pids with a TCP connection to 127.0.0.1:<port> (the browser's own server side excluded).
func clientPids(port: Int, browserPid: pid_t) -> Set<Int32> {
  let out = run("/usr/sbin/lsof", ["-nP", "-iTCP:\(port)", "-sTCP:ESTABLISHED,SYN_SENT,SYN_RCVD", "-Fpn"])
  var pids = Set<Int32>()
  var cur: Int32 = -1
  for line in out.split(separator: "\n") {
    if line.hasPrefix("p") { cur = Int32(line.dropFirst()) ?? -1 }
    else if line.hasPrefix("n"), line.contains("->"), line.hasSuffix(":\(port)") { pids.insert(cur) }
  }
  pids.remove(browserPid)
  return pids
}

func commandLine(_ pid: Int32) -> String { run("/bin/ps", ["-o", "command=", "-p", String(pid)]).trimmingCharacters(in: .whitespacesAndNewlines) }

/// nil = safe to approve; otherwise the reason not to.
func guardReason(ports: [Int], browserPid: pid_t) -> String? {
  if ports.isEmpty { return "DevTools port unknown" }
  var pids = Set<Int32>()
  for port in ports { pids.formUnion(clientPids(port: port, browserPid: browserPid)) }
  if pids.isEmpty { return "no client connection to port(s) \(ports) found" }
  for p in pids {
    let cmd = commandLine(p)
    if !cmd.contains(daemonMarker) { return "foreign client pid=\(p) cmd=\(cmd.prefix(160))" }
  }
  return nil
}

// ---- main ----
// "NOT TRUSTED" and "scan start" are matched in autoallow.log by keeper.mjs (autoAllowStatus) and
// install-autoallow.sh; keep the wording in sync.
if !AXIsProcessTrusted() {
  log("NOT TRUSTED for Accessibility: grant it to \(CommandLine.arguments[0]) in System Settings > Privacy & Security > Accessibility")
  _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
  exit(2)
}
if checkOnly { print("trusted: true"); exit(0) }

log("scan start (timeout \(Int(timeout))s\(dryRun ? ", dry-run" : ""))")
let deadline = Date().addingTimeInterval(timeout)
var pressed = 0
var lastPressAt: Date? = nil
var lastRefusal = ""

while Date() < deadline {
  var found = false
  for b in browsers {
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: b.bundle) {
      let ax = AXUIElementCreateApplication(app.processIdentifier)
      AXUIElementSetMessagingTimeout(ax, 1.0)
      for w in (attr(ax, "AXWindows") as? [AXUIElement]) ?? [] {
        guard let alert = findAlert(w, depth: 0), let button = findButton(alert, depth: 0) else { continue }
        found = true
        let ports = devtoolsPorts(b.portFile, browserPid: app.processIdentifier)
        let port = ports.first ?? 0
        if let why = guardReason(ports: ports, browserPid: app.processIdentifier) {
          if why != lastRefusal { log("REFUSED to approve: \(why)"); lastRefusal = why }
          continue
        }
        if dryRun { log("dry-run: would press Allow (\(b.bundle), port \(port))"); exit(0) }
        let rc = AXUIElementPerformAction(button, kAXPressAction as CFString)
        log("pressed Allow on \(b.bundle) port \(port) rc=\(rc.rawValue)")
        if rc == .success { pressed += 1; lastPressAt = Date() }
      }
    }
  }
  // Done once a press went through and no further dialog shows up for 3s.
  if !found, let t = lastPressAt, Date().timeIntervalSince(t) > 3 { break }
  Thread.sleep(forTimeInterval: 0.4)
}
log("scan end, pressed=\(pressed)")
exit(0)
