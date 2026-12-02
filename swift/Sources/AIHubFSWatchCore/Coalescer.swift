// Coalescer.swift — per-worktree accumulation of raw FSEvents between flushes, and the flush into contract messages
// (one entry per path, flags merged; > maxFlushPaths or a too-long path -> one must-rescan 'overflow'; parts of
// <= maxBatchChanges). Owns the per-worktree seq counter. Not thread-safe: the helper drives it from one queue.
import AIHubHookCore

public final class Coalescer {
    public let worktree: String
    public let root: String
    private var pending: [String: Set<FSFlag>] = [:]
    private var raw = 0
    private var overflowed = false
    private var fromId: UInt64? = nil
    private var toId: UInt64 = 0
    private var rescans: [(path: String, reason: RescanReason)] = []
    public private(set) var seq = 0
    public private(set) var dropped = 0

    private let maxFlushPaths: Int
    /// `startSeq`: the last seq already sent for this worktree (a re-watch continues it; review M5).
    public init(worktree: String, root: String, maxFlushPaths: Int = FSWatchLimits.maxFlushPaths, startSeq: Int = 0) {
        self.worktree = worktree; self.root = root; self.maxFlushPaths = maxFlushPaths; self.seq = startSeq
    }

    public var isEmpty: Bool { pending.isEmpty && rescans.isEmpty && !overflowed }

    /// Feed one raw FSEvents event.
    public func add(path: String, rawFlags: UInt32, eventId: UInt64) {
        if fromId == nil { fromId = eventId }
        toId = max(toId, eventId)
        raw += 1
        if rawFlags & FSEventBits.historyDone != 0 && rawFlags & ~FSEventBits.historyDone == 0 { return }   // marker only
        if let reason = FlagMap.rescan(rawFlags) {
            var rel = ""
            if case let .path(p, _) = PathRules.classify(root: root, absolute: path) { rel = p }
            rescans.append((reason == .mustScanSubdirs ? rel : "", reason))
            return
        }
        switch PathRules.classify(root: root, absolute: path) {
        case let .path(rel, gitMeta):
            if overflowed { return }
            var f = FlagMap.flags(rawFlags)
            if gitMeta { f.insert(.gitMeta) }
            if f.isEmpty { f.insert(.modified) }   // an item event with no item bits still means "something changed"
            pending[rel, default: []].formUnion(f)
            if pending.count > maxFlushPaths { overflowed = true; pending.removeAll() }
        case .tooLong:
            overflowed = true; pending.removeAll()
        case .drop, .outside:
            dropped += 1
        }
    }

    /// Record a gap reported outside of an event (e.g. HistoryDone with a sinceEventId older than the journal).
    public func addRescan(path: String, reason: RescanReason) { rescans.append((path, reason)) }

    /// Messages for everything collected since the last flush; resets the accumulator.
    public func flush(nowMs: Int) -> [FSMessage] {
        var out: [FSMessage] = []
        let to = fromId == nil ? nil : Optional(toId)
        for r in rescans { seq += 1; out.append(.mustRescan(worktree: worktree, seq: seq, path: r.path, reason: r.reason, eventIdTo: to)) }
        if overflowed {
            seq += 1
            out.append(.mustRescan(worktree: worktree, seq: seq, path: "", reason: .overflow, eventIdTo: to))
        } else if !pending.isEmpty {
            let changes = pending.map { FSChange(path: $0.key, flags: Array($0.value)) }
                .sorted { Array($0.path.utf8).lexicographicallyPrecedes(Array($1.path.utf8)) }
            let chunks = Coalescer.chunk(changes)
            for (i, c) in chunks.enumerated() {
                seq += 1
                out.append(.batch(worktree: worktree, seq: seq, eventIdFrom: fromId ?? toId, eventIdTo: toId, at: nowMs,
                                  changes: c, coalesced: i == 0 ? raw : 0, part: i + 1, parts: chunks.count))
            }
        }
        pending.removeAll(); rescans.removeAll(); overflowed = false; raw = 0; fromId = nil
        return out
    }

    /// Split into parts of <= maxBatchChanges changes whose encoded size stays under maxPartBytes (a path is at most
    /// 1 024 bytes, JSON-escaped at most 6x for control bytes; flags at most ~120 bytes), so no line exceeds 1 MiB.
    static let maxPartBytes = 900_000
    static func chunk(_ changes: [FSChange]) -> [[FSChange]] {
        var out: [[FSChange]] = [], cur: [FSChange] = [], bytes = 0
        for c in changes {
            let size = JSONWriter.write(.string(c.path)).count + 32 + c.flags.reduce(0) { $0 + $1.rawValue.utf8.count + 3 }
            if !cur.isEmpty && (cur.count == FSWatchLimits.maxBatchChanges || bytes + size > maxPartBytes) { out.append(cur); cur = []; bytes = 0 }
            cur.append(c); bytes += size
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    /// The last event id seen (for the daemon's resume point; also carried in every batch).
    public var lastEventId: UInt64 { toId }
}
