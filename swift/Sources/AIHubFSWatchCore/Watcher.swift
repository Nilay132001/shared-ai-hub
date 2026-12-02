// Watcher.swift — FSEvents streams per worktree feeding Coalescers, a 0.5 s flush timer, a 10 s heartbeat, and the
// command loop. Every callback and timer runs on one serial queue, so the Coalescers need no locks. Output goes through
// a caller-supplied sink (stdout in the executable, an array in tests).
import CoreServices
import Darwin
import Foundation

public final class Watcher: @unchecked Sendable {
    public static let helperVersion = "0.7.0"
    public let queue = DispatchQueue(label: "aihub-fswatch")
    private let emit: @Sendable ([UInt8]) -> Void
    private let now: @Sendable () -> Int
    private var streams: [String: (stream: FSEventStreamRef, box: Box)] = [:]
    private var coalescers: [String: Coalescer] = [:]
    private var timers: [DispatchSourceTimer] = []
    private var stopped = false
    private let flushMs: Int
    private let heartbeatMs: Int
    private let latency: CFTimeInterval
    private let maxFlushPaths: Int

    final class Box { weak var watcher: Watcher?; let worktree: String; let since: UInt64?; init(_ w: Watcher, _ wt: String, _ s: UInt64?) { watcher = w; worktree = wt; since = s } }

    public init(flushMs: Int = 500, heartbeatMs: Int = 10_000, latency: Double = 0.3, maxFlushPaths: Int = FSWatchLimits.maxFlushPaths,
                now: @escaping @Sendable () -> Int = { Int(Date().timeIntervalSince1970 * 1000) },
                emit: @escaping @Sendable ([UInt8]) -> Void) {
        self.flushMs = flushMs; self.heartbeatMs = heartbeatMs; self.latency = latency; self.maxFlushPaths = maxFlushPaths
        self.now = now; self.emit = emit
    }

    public func start() {
        queue.sync {
            send(.hello(helperVersion: Watcher.helperVersion, pid: Int(getpid())))
            timers.append(repeating(ms: flushMs) { [unowned self] in self.flushAll() })
            timers.append(repeating(ms: heartbeatMs) { [unowned self] in self.send(.heartbeat(at: self.now())) })
        }
    }

    private func repeating(ms: Int, _ f: @escaping () -> Void) -> DispatchSourceTimer {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + .milliseconds(ms), repeating: .milliseconds(ms))
        t.setEventHandler(handler: f)
        t.resume()
        return t
    }

    private func send(_ m: FSMessage) { if !stopped || m == .bye { emit(m.line) } }

    /// Handle one framed command line. Returns false after `shutdown`.
    @discardableResult
    public func handle(line: [UInt8]) -> Bool {
        queue.sync { () -> Bool in
            switch FSCommand.parse(line: line) {
            case let .failure(e):
                let why: String
                switch e { case let .frame(r): why = "frame: \(r)"; case let .shape(r): why = r }
                send(.error(worktree: nil, code: "bad-command", message: why))
                return true
            case let .success(.watch(w, root, since)):
                watch(worktree: w, root: root, since: since)
                return true
            case let .success(.unwatch(w)):
                unwatch(w, flush: true)
                return true
            case .success(.shutdown):
                shutdownLocked()
                return false
            }
        }
    }

    /// Flush, stop every stream, send `bye`. Idempotent.
    public func shutdown() { queue.sync { shutdownLocked() } }

    private func shutdownLocked() {
        if stopped { return }
        for w in Array(streams.keys) { unwatch(w, flush: true) }
        timers.forEach { $0.cancel() }; timers.removeAll()
        stopped = true
        send(.bye)
    }

    private func watch(worktree: String, root: String, since: UInt64?) {
        let canonical = root.withCString { p -> String? in
            guard let r = realpath(p, nil) else { return nil }
            defer { free(r) }
            return String(cString: r)
        }
        guard let canonical else { send(.error(worktree: worktree, code: "root-missing", message: "root does not exist")); return }
        guard canonical == root, worktreeIdOf(canonicalRoot: canonical) == worktree else {
            send(.error(worktree: worktree, code: "bad-command", message: "root is not canonical or does not match the worktree id")); return
        }
        // Review M5: a re-watch flushes the old stream (its seq continues) and the new coalescer carries that seq on,
        // so the daemon, which keeps its seq for a re-watch, sees no false gap.
        let old = coalescers[worktree]
        unwatch(worktree, flush: true)
        let c = Coalescer(worktree: worktree, root: canonical, maxFlushPaths: maxFlushPaths, startSeq: old?.seq ?? 0)
        coalescers[worktree] = c
        // FSEvents owns the box through retain/release callbacks, so a callback already queued on `queue` after
        // unwatch still finds a live box (it then sees no coalescer and returns).
        let box = Box(self, worktree, since)
        var ctx = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(box).toOpaque(),
                                       retain: { info in _ = Unmanaged<Watcher.Box>.fromOpaque(info!).retain(); return info },
                                       release: { info in Unmanaged<Watcher.Box>.fromOpaque(info!).release() },
                                       copyDescription: nil)
        let flags = UInt32(kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer | kFSEventStreamCreateFlagWatchRoot)
        let cb: FSEventStreamCallback = { _, info, n, paths, flagsPtr, ids in
            guard let info else { return }
            let box = Unmanaged<Watcher.Box>.fromOpaque(info).takeUnretainedValue()
            guard let w = box.watcher, let c = w.coalescers[box.worktree] else { return }
            let cpaths = paths.assumingMemoryBound(to: UnsafePointer<CChar>.self)
            for i in 0..<n {
                if let s = box.since, ids[i] <= s { continue }   // review M5: never re-deliver the resume boundary
                c.add(path: String(cString: cpaths[i]), rawFlags: flagsPtr[i], eventId: ids[i])
            }
        }
        guard let stream = FSEventStreamCreate(nil, cb, &ctx, [canonical] as CFArray,
                                               since ?? FSEventStreamEventId(kFSEventStreamEventIdSinceNow), latency, flags) else {
            coalescers[worktree] = nil
            send(.error(worktree: worktree, code: "stream-failed", message: "FSEventStreamCreate failed")); return
        }
        FSEventStreamSetDispatchQueue(stream, queue)
        guard FSEventStreamStart(stream) else {
            FSEventStreamInvalidate(stream); FSEventStreamRelease(stream); coalescers[worktree] = nil
            send(.error(worktree: worktree, code: "stream-failed", message: "FSEventStreamStart failed")); return
        }
        streams[worktree] = (stream, box)
        // Resume check: the FSEvents journal is per volume. The daemon compares the device UUID with the one it stored
        // for this worktree; an event id newer than the volume's current id means the journal was reset.
        let current = FSEventsGetCurrentEventId()
        if let since, since > current { c.addRescan(path: "", reason: .historyDoneGap) }
        send(.watching(worktree: worktree, deviceUuid: Watcher.deviceUuid(of: canonical), currentEventId: current))
    }

    /// FSEvents' UUID of the volume holding `path` (changes when the volume's event database is reset).
    static func deviceUuid(of path: String) -> String? {
        var st = stat()
        guard stat(path, &st) == 0, let u = FSEventsCopyUUIDForDevice(st.st_dev) else { return nil }
        return CFUUIDCreateString(nil, u) as String?
    }

    private func unwatch(_ worktree: String, flush: Bool) {
        if let s = streams.removeValue(forKey: worktree) {
            // No FSEventStreamFlushSync here: it waits for callbacks on `queue`, the queue we are running on (deadlock).
            // Events not yet delivered are replayed after a restart through `sinceEventId` = the last `eventIdTo`.
            FSEventStreamStop(s.stream); FSEventStreamInvalidate(s.stream); FSEventStreamRelease(s.stream)
        }
        if flush, let c = coalescers[worktree] { c.flush(nowMs: now()).forEach(send) }
        coalescers[worktree] = nil
    }

    private func flushAll() {
        for (_, c) in coalescers where !c.isEmpty { c.flush(nowMs: now()).forEach(send) }
    }
}
