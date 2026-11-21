// Shell.swift — Task 2.3: a small POSIX-shell tokenizer for guard decisions. It splits a command line into simple commands
// (at `;` `&&` `||` `|` `&` newlines and parentheses), removes quoting, expands only the variables it is given (HOME),
// records redirections, and returns the text of `$(…)`, backtick and `<(…)` substitutions so the guard can parse them too.
// It is a classifier, not a shell: anything it cannot see (aliases, functions, scripts, variables it does not know,
// heredoc bodies) is a known miss and is listed as `expected-miss` in testdata/guard-corpus.json.
// Fix round 1 (security review I5): ANSI-C `$'…'` escapes are decoded; `${NAME…}` operands and `$(( … ))` arithmetic
// are scanned for substitutions; `${NAME:-word}` expands to the known value or the word; pipes are marked on the command.

public struct Redirect: Equatable, Sendable {
    public let op: String       // ">", ">>", "<", "<>", ">|", "<<<"
    public let target: String
}

public struct ShellCommand: Equatable, Sendable {
    public var words: [String] = []
    public var redirects: [Redirect] = []
    public var pipedFrom = false          // stdin comes from the previous command through `|` or `|&`
}

public struct ShellParse: Equatable, Sendable {
    public var commands: [ShellCommand] = []
    public var nested: [String] = []      // substitution sources, parsed separately by the guard
}

public enum Shell {
    public static func parse(_ source: String, vars: [String: String] = [:]) -> ShellParse {
        var p = Parser(c: Array(source.unicodeScalars), vars: vars)
        p.run()
        return p.out
    }
}

private struct Parser {
    let c: [Unicode.Scalar]
    let vars: [String: String]
    var i = 0
    var out = ShellParse()
    var cur = ShellCommand()
    var word = ""
    var inWord = false
    var pendingRedirect: String?
    var heredocs: [(delim: String, strip: Bool)] = []

    init(c: [Unicode.Scalar], vars: [String: String]) { self.c = c; self.vars = vars }

    func at(_ k: Int) -> Unicode.Scalar? { k < c.count ? c[k] : nil }

    /// The command substitutions inside a fragment (an arithmetic expression or a `${…}` operand).
    static func substitutions(in text: String, vars: [String: String]) -> [String] {
        var sub = Parser(c: Array(text.unicodeScalars), vars: vars)
        sub.run()
        return sub.out.nested
    }

    static func isNameStart(_ s: Unicode.Scalar) -> Bool { s == "_" || (s.value < 128 && s.properties.isAlphabetic) }
    static func isNameChar(_ s: Unicode.Scalar) -> Bool { isNameStart(s) || (s >= "0" && s <= "9") }

    mutating func endWord() {
        guard inWord else { return }
        if let op = pendingRedirect {
            if op == "<<" || op == "<<-" { heredocs.append((word, op == "<<-")) } else { cur.redirects.append(Redirect(op: op, target: word)) }
            pendingRedirect = nil
        } else {
            cur.words.append(word)
        }
        word = ""
        inWord = false
    }

    mutating func endCommand() {
        endWord()
        if !cur.words.isEmpty || !cur.redirects.isEmpty { out.commands.append(cur) }
        cur = ShellCommand()
    }

    /// Text inside balanced parentheses starting after the opening "(" at `start`; returns the index after ")".
    func captureParens(_ start: Int) -> (String, Int) {
        var depth = 1, k = start, s = ""
        var quote: Unicode.Scalar? = nil
        while k < c.count {
            let ch = c[k]
            if let q = quote {
                if ch == "\\" && q == "\"" && k + 1 < c.count { s.unicodeScalars.append(ch); s.unicodeScalars.append(c[k + 1]); k += 2; continue }
                if ch == q { quote = nil }
            } else if ch == "'" || ch == "\"" {
                quote = ch
            } else if ch == "\\" && k + 1 < c.count {
                s.unicodeScalars.append(ch); s.unicodeScalars.append(c[k + 1]); k += 2; continue
            } else if ch == "(" {
                depth += 1
            } else if ch == ")" {
                depth -= 1
                if depth == 0 { return (s, k + 1) }
            }
            s.unicodeScalars.append(ch)
            k += 1
        }
        return (s, k)
    }

    /// `$…` at index i (c[i] == "$"). Appends the expansion (or the literal text) to `word`.
    mutating func dollar() {
        guard let n = at(i + 1) else { word.append("$"); i += 1; return }
        if n == "(" {
            if at(i + 2) == "(" {   // $(( arithmetic )): only substitutions inside can run commands
                let (inner, end) = captureParens(i + 3)
                out.nested.append(contentsOf: Self.substitutions(in: inner, vars: vars))
                i = end
                if at(i) == ")" { i += 1 }
                return
            }
            let (inner, end) = captureParens(i + 2)
            out.nested.append(inner)
            i = end
            return
        }
        if n == "{" {
            // ${NAME}, ${NAME:-word}, ${NAME-word}, ${NAME:=word}, ${NAME=word}, ${NAME:+word}, … up to the matching "}".
            var k = i + 2, depth = 1, body = ""
            while k < c.count {
                if c[k] == "{" { depth += 1 } else if c[k] == "}" { depth -= 1; if depth == 0 { break } }
                body.unicodeScalars.append(c[k]); k += 1
            }
            i = min(k + 1, c.count)
            let b = Array(body.unicodeScalars)
            var e = 0
            while e < b.count && Self.isNameChar(b[e]) { e += 1 }
            let name = String(String.UnicodeScalarView(b[0..<e]))
            var rest = Array(b[e...])
            if rest.first == ":" { rest.removeFirst() }
            let op = rest.first
            let operand = rest.isEmpty ? "" : String(String.UnicodeScalarView(rest.dropFirst()))
            // commands inside the operand run whether or not it is used: always analyse them
            if !operand.isEmpty { out.nested.append(contentsOf: Self.substitutions(in: operand, vars: vars)) }
            if let v = vars[name], op != "+" { word.append(v); return }
            if op == "-" || op == "=" {
                var sub = Parser(c: Array(operand.unicodeScalars), vars: vars)
                sub.run()
                word.append(sub.out.commands.first?.words.joined(separator: " ") ?? "")
                return
            }
            word.append("${\(body)}")
            return
        }
        if n == "'" {   // ANSI-C quoting, decoded like bash: \n \t \\ \' \" \a \b \e \f \r \v \xHH \NNN \uHHHH \UHHHHHHHH \cX
            var k = i + 2
            func hex(_ s: Unicode.Scalar) -> UInt32? { s.isASCII ? UInt32(String(s), radix: 16) : nil }
            while k < c.count && c[k] != "'" {
                if c[k] == "\\", let e = at(k + 1) {
                    k += 2
                    switch e {
                    case "n": word.append("\n")
                    case "t": word.append("\t")
                    case "a": word.append("\u{07}")
                    case "b": word.append("\u{08}")
                    case "e", "E": word.append("\u{1B}")
                    case "f": word.append("\u{0C}")
                    case "r": word.append("\r")
                    case "v": word.append("\u{0B}")
                    case "\\", "'", "\"", "?": word.unicodeScalars.append(e)
                    case "x", "u", "U":
                        let maxDigits = e == "x" ? 2 : e == "u" ? 4 : 8
                        var v: UInt32 = 0, d = 0
                        while d < maxDigits, let ch = at(k), let h = hex(ch) { v = v * 16 + h; k += 1; d += 1 }
                        if d == 0 { word.unicodeScalars.append("\\"); word.unicodeScalars.append(e) } else if let s = Unicode.Scalar(v) { word.unicodeScalars.append(s) }
                    case "0"..."7":
                        var v = e.value - 48, d = 1
                        while d < 3, let ch = at(k), ("0"..."7").contains(ch) { v = v * 8 + (ch.value - 48); k += 1; d += 1 }
                        if let s = Unicode.Scalar(v) { word.unicodeScalars.append(s) }
                    case "c":
                        if let ch = at(k) { k += 1; if let s = Unicode.Scalar(ch.value & 0x1F) { word.unicodeScalars.append(s) } }
                    default: word.unicodeScalars.append("\\"); word.unicodeScalars.append(e)
                    }
                } else { word.unicodeScalars.append(c[k]); k += 1 }
            }
            i = min(k + 1, c.count)
            return
        }
        if Self.isNameStart(n) {
            var k = i + 1, name = ""
            while k < c.count && Self.isNameChar(c[k]) { name.unicodeScalars.append(c[k]); k += 1 }
            word.append(vars[name] ?? "$\(name)")
            i = k
            return
        }
        word.append("$")
        i += 1
    }

    mutating func doubleQuoted() {
        i += 1
        while i < c.count && c[i] != "\"" {
            let ch = c[i]
            if ch == "\\", let e = at(i + 1), e == "\"" || e == "\\" || e == "$" || e == "`" || e == "\n" {
                if e != "\n" { word.unicodeScalars.append(e) }
                i += 2
            } else if ch == "$" {
                dollar()
            } else if ch == "`" {
                backtick()
            } else {
                word.unicodeScalars.append(ch)
                i += 1
            }
        }
        i += 1
    }

    mutating func backtick() {
        var k = i + 1, s = ""
        while k < c.count && c[k] != "`" {
            if c[k] == "\\", let e = at(k + 1) { s.unicodeScalars.append(e); k += 2; continue }
            s.unicodeScalars.append(c[k]); k += 1
        }
        out.nested.append(s)
        i = min(k + 1, c.count)
    }

    mutating func skipHeredocBodies() {
        for h in heredocs {
            while i < c.count {
                var line = ""
                while i < c.count && c[i] != "\n" { line.unicodeScalars.append(c[i]); i += 1 }
                i += 1
                var l = Substring(line)
                if h.strip { while l.first == "\t" { l = l.dropFirst() } }
                if l == Substring(h.delim) { break }
            }
        }
        heredocs = []
    }

    mutating func redirect() {
        // a word made only of digits right before the operator is a file descriptor (2>, 1>>), not an argument
        if inWord && !word.isEmpty && word.unicodeScalars.allSatisfy({ $0 >= "0" && $0 <= "9" }) { word = ""; inWord = false }
        endWord()
        let ch = c[i], n = at(i + 1), n2 = at(i + 2)
        if (ch == "<" || ch == ">") && n == "(" {   // process substitution
            let (inner, end) = captureParens(i + 2)
            out.nested.append(inner)
            i = end
            return
        }
        var op: String
        if ch == ">" {
            if n == ">" { op = ">>"; i += 2 } else if n == "|" { op = ">|"; i += 2 } else if n == "&" {
                i += 2
                // >&2, >&-  : descriptor duplication, no file
                if let d = at(i), (d >= "0" && d <= "9") || d == "-" { while let d2 = at(i), (d2 >= "0" && d2 <= "9") || d2 == "-" { i += 1 }; return }
                op = ">"
            } else { op = ">"; i += 1 }
        } else {
            if n == "<" && n2 == "<" { op = "<<<"; i += 3 } else if n == "<" && n2 == "-" { op = "<<-"; i += 3 } else if n == "<" { op = "<<"; i += 2 } else if n == ">" { op = "<>"; i += 2 } else if n == "&" {
                i += 2
                while let d = at(i), (d >= "0" && d <= "9") || d == "-" { i += 1 }
                return
            } else { op = "<"; i += 1 }
        }
        pendingRedirect = op
    }

    mutating func run() {
        while i < c.count {
            let ch = c[i]
            switch ch {
            case " ", "\t":
                endWord(); i += 1
            case "\n":
                endCommand(); i += 1
                if !heredocs.isEmpty { skipHeredocBodies() }
            case "#" where !inWord:
                while i < c.count && c[i] != "\n" { i += 1 }
            case "\\":
                if at(i + 1) == "\n" { i += 2 } else if let e = at(i + 1) { word.unicodeScalars.append(e); inWord = true; i += 2 } else { i += 1 }
            case "'":
                inWord = true
                var k = i + 1
                while k < c.count && c[k] != "'" { word.unicodeScalars.append(c[k]); k += 1 }
                i = min(k + 1, c.count)
            case "\"":
                inWord = true
                doubleQuoted()
            case "$":
                inWord = true
                dollar()
            case "`":
                inWord = true
                backtick()
            case "<", ">":
                redirect()
            case "&":
                if at(i + 1) == "&" { endCommand(); i += 2 } else if at(i + 1) == ">" {
                    endWord()
                    if at(i + 2) == ">" { pendingRedirect = ">>"; i += 3 } else { pendingRedirect = ">"; i += 2 }
                } else { endCommand(); i += 1 }
            case "|":
                endCommand()
                if at(i + 1) == "|" { i += 2 } else { cur.pipedFrom = true; i += at(i + 1) == "&" ? 2 : 1 }
            case ";":
                endCommand()
                i += at(i + 1) == ";" ? 2 : 1
            case "(", ")":
                endCommand(); i += 1
            default:
                word.unicodeScalars.append(ch); inWord = true; i += 1
            }
        }
        endCommand()
    }
}
