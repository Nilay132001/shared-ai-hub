// FlagMap.swift — FSEvents flag bits (CoreServices FSEvents.h) to the contract vocabulary.
public enum FSEventBits {
    public static let mustScanSubDirs: UInt32 = 0x0000_0001
    public static let userDropped: UInt32 = 0x0000_0002
    public static let kernelDropped: UInt32 = 0x0000_0004
    public static let eventIdsWrapped: UInt32 = 0x0000_0008
    public static let historyDone: UInt32 = 0x0000_0010
    public static let rootChanged: UInt32 = 0x0000_0020
    public static let itemCreated: UInt32 = 0x0000_0100
    public static let itemRemoved: UInt32 = 0x0000_0200
    public static let itemInodeMetaMod: UInt32 = 0x0000_0400
    public static let itemRenamed: UInt32 = 0x0000_0800
    public static let itemModified: UInt32 = 0x0000_1000
    public static let itemFinderInfoMod: UInt32 = 0x0000_2000
    public static let itemChangeOwner: UInt32 = 0x0000_4000
    public static let itemXattrMod: UInt32 = 0x0000_8000
    public static let itemIsFile: UInt32 = 0x0001_0000
    public static let itemIsDir: UInt32 = 0x0002_0000
    public static let itemIsSymlink: UInt32 = 0x0004_0000
}

public enum FlagMap {
    /// Item flags of one event. Finder-info changes count as xattr changes.
    public static func flags(_ raw: UInt32) -> Set<FSFlag> {
        var s = Set<FSFlag>()
        let B = FSEventBits.self
        if raw & B.itemCreated != 0 { s.insert(.created) }
        if raw & B.itemRemoved != 0 { s.insert(.removed) }
        if raw & B.itemRenamed != 0 { s.insert(.renamed) }
        if raw & B.itemModified != 0 { s.insert(.modified) }
        if raw & B.itemInodeMetaMod != 0 { s.insert(.inodeMeta) }
        if raw & (B.itemXattrMod | B.itemFinderInfoMod) != 0 { s.insert(.xattr) }
        if raw & B.itemChangeOwner != 0 { s.insert(.owner) }
        if raw & B.itemIsDir != 0 { s.insert(.isDir) }
        if raw & B.itemIsFile != 0 { s.insert(.isFile) }
        if raw & B.itemIsSymlink != 0 { s.insert(.isSymlink) }
        return s
    }

    /// The stream-level condition an event signals, if any (checked before item flags).
    public static func rescan(_ raw: UInt32) -> RescanReason? {
        let B = FSEventBits.self
        if raw & B.rootChanged != 0 { return .rootChanged }
        if raw & B.eventIdsWrapped != 0 { return .eventIdWrapped }
        if raw & B.kernelDropped != 0 { return .kernelDropped }
        if raw & B.userDropped != 0 { return .userDropped }
        if raw & B.mustScanSubDirs != 0 { return .mustScanSubdirs }
        return nil
    }
}
