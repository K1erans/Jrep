package chunk

import (
	"go/scanner"
	"go/token"
	"strings"

	"github.com/K1erans/Jrep/parse"
)

// StripComments returns src with comment bytes replaced by spaces while
// preserving newline bytes (\n and \r) and the exact byte length of src.
// Preserving length and newlines keeps chunk offsets and line numbers
// identical to the original file.
//
// Go files are scanned with go/scanner; other languages with a tree-sitter
// grammar use parse via opts. Files without a grammar or with syntax errors
// are returned unchanged so string literals are never mis-stripped.
func StripComments(filename string, src []byte, opts Options) []byte {
	if len(src) == 0 {
		return src
	}
	if isGo(filename) {
		return stripGoComments(src)
	}
	t, ok := opts.parseFile(filename, src)
	if !ok {
		return src
	}
	defer t.Release()
	return stripTreeComments(t.Root(), src)
}

func stripGoComments(src []byte) []byte {
	fset := token.NewFileSet()
	file := fset.AddFile("", fset.Base(), len(src))
	var s scanner.Scanner
	var errCount int
	s.Init(file, src, func(token.Position, string) { errCount++ }, scanner.ScanComments)

	var out []byte
	for {
		pos, tok, lit := s.Scan()
		if tok == token.EOF {
			break
		}
		if tok != token.COMMENT {
			continue
		}
		off := file.Offset(pos)
		end := off + len(lit)
		if off < 0 || end > len(src) {
			continue
		}
		if out == nil {
			out = append([]byte(nil), src...)
		}
		blankSpan(out, off, end)
	}
	if errCount > 0 || out == nil {
		return src
	}
	return out
}

func stripTreeComments(root parse.Node, src []byte) []byte {
	var out []byte
	stack := make([]parse.Node, 0, 64)
	stack = append(stack, root)
	for len(stack) > 0 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if n.IsNull() {
			continue
		}
		if isCommentNode(n.Type()) {
			lo := int(n.StartByte())
			hi := int(n.EndByte())
			if lo >= 0 && hi <= len(src) && lo < hi {
				if out == nil {
					out = append([]byte(nil), src...)
				}
				blankSpan(out, lo, hi)
			}
			continue
		}
		for i := n.ChildCount() - 1; i >= 0; i-- {
			stack = append(stack, n.Child(i))
		}
	}
	if out == nil {
		return src
	}
	return out
}

func isCommentNode(typ string) bool {
	return typ == "comment" || strings.HasSuffix(typ, "_comment") || strings.HasPrefix(typ, "comment_")
}

// blankSpan replaces non-newline bytes in b[lo:hi] with ASCII spaces.
func blankSpan(b []byte, lo, hi int) {
	for i := lo; i < hi; i++ {
		if b[i] != '\n' && b[i] != '\r' {
			b[i] = ' '
		}
	}
}

// TrimBlankedLines removes trailing spaces and tabs from every line in code,
// cleaning up padding left behind after StripComments without changing line
// count or indentation of remaining code.
func TrimBlankedLines(code string) string {
	var b strings.Builder
	b.Grow(len(code))
	for len(code) > 0 {
		line, rest, hasNL := strings.Cut(code, "\n")
		cr := strings.HasSuffix(line, "\r")
		if cr {
			line = line[:len(line)-1]
		}
		line = strings.TrimRight(line, " \t")
		b.WriteString(line)
		if cr {
			b.WriteByte('\r')
		}
		if hasNL {
			b.WriteByte('\n')
		}
		code = rest
	}
	return b.String()
}
