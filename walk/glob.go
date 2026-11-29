package walk

import (
	"fmt"
	"path"
	"strings"
)

// globPattern is a compiled path glob supporting *, ?, [...] and ** across
// slash-separated path segments.
type globPattern struct {
	raw      string
	segs     []string
	baseOnly bool // pattern has no '/', so match either full rel or basename
}

// compileGlob compiles pattern and returns an error if any segment has bad
// path.Match syntax (such as an unclosed '[').
func compileGlob(pattern string) (globPattern, error) {
	p := strings.TrimSpace(pattern)
	if p == "" {
		return globPattern{}, fmt.Errorf("empty glob pattern")
	}
	p = strings.ReplaceAll(p, "\\", "/")
	for strings.HasPrefix(p, "./") {
		p = strings.TrimPrefix(p, "./")
	}
	p = strings.TrimPrefix(p, "/")
	if strings.HasSuffix(p, "/") {
		p += "**"
	}
	baseOnly := !strings.Contains(p, "/")
	segs := strings.Split(p, "/")
	for _, seg := range segs {
		if seg == "**" {
			continue
		}
		if _, err := path.Match(seg, ""); err != nil {
			return globPattern{}, fmt.Errorf("invalid glob %q: %w", pattern, err)
		}
	}
	return globPattern{raw: pattern, segs: segs, baseOnly: baseOnly}, nil
}

// MatchGlob reports whether rel (a slash-separated path) matches pattern.
// Patterns support path.Match syntax (*, ?, [...]) plus ** for zero or more
// path segments. A pattern with no '/' matches any path whose basename matches.
// A trailing '/' is treated as '/**'.
func MatchGlob(pattern, rel string) (bool, error) {
	g, err := compileGlob(pattern)
	if err != nil {
		return false, err
	}
	return g.match(rel), nil
}

func (g globPattern) match(rel string) bool {
	rel = strings.TrimPrefix(strings.ReplaceAll(rel, "\\", "/"), "./")
	rel = strings.TrimPrefix(rel, "/")
	if g.baseOnly {
		ok, _ := path.Match(g.segs[0], path.Base(rel))
		return ok
	}
	return matchSegments(g.segs, strings.Split(rel, "/"))
}

func matchSegments(pat, name []string) bool {
	for len(pat) > 0 {
		if pat[0] == "**" {
			// Collapse consecutive ** segments.
			for len(pat) > 1 && pat[1] == "**" {
				pat = pat[1:]
			}
			if len(pat) == 1 {
				return true
			}
			for i := 0; i <= len(name); i++ {
				if matchSegments(pat[1:], name[i:]) {
					return true
				}
			}
			return false
		}
		if len(name) == 0 {
			return false
		}
		ok, _ := path.Match(pat[0], name[0])
		if !ok {
			return false
		}
		pat = pat[1:]
		name = name[1:]
	}
	return len(name) == 0
}

// pathFilter checks repo-relative slash paths against Include and Exclude globs.
type pathFilter struct {
	include []globPattern
	exclude []globPattern
}

func compilePathFilter(include, exclude []string) (*pathFilter, error) {
	if len(include) == 0 && len(exclude) == 0 {
		return nil, nil
	}
	f := &pathFilter{}
	for _, p := range include {
		g, err := compileGlob(p)
		if err != nil {
			return nil, fmt.Errorf("include: %w", err)
		}
		f.include = append(f.include, g)
	}
	for _, p := range exclude {
		g, err := compileGlob(p)
		if err != nil {
			return nil, fmt.Errorf("exclude: %w", err)
		}
		f.exclude = append(f.exclude, g)
	}
	return f, nil
}

func (f *pathFilter) keep(rel string) bool {
	if f == nil {
		return true
	}
	if len(f.include) > 0 {
		matched := false
		for _, g := range f.include {
			if g.match(rel) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	for _, g := range f.exclude {
		if g.match(rel) {
			return false
		}
	}
	return true
}
