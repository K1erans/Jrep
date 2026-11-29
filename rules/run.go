package rules

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"

	jrep "github.com/K1erans/Jrep"
	"github.com/K1erans/Jrep/search"
	"github.com/K1erans/Jrep/walk"
)

// DefaultThreshold is used when neither a rule, defaults, nor RunOptions sets one.
const DefaultThreshold = 0.6

// RunOptions controls how a set of rules is evaluated.
type RunOptions struct {
	Paths []string // files/folders to check; default ["."]

	Filter FilterOptions

	// Optional CLI overrides applied on top of config defaults and rules.
	Include       []string // intersected with rule/default include globs
	Exclude       []string // added to rule/default exclude globs
	Threshold     *float64
	Top           *int
	Model         string
	StripComments *bool
	Tests         *bool
	Docs          *bool
	NoIgnore      *bool
	MaxFileSize   int64
	NoCache       bool

	// Diff restricts evaluation to changed files and chunks in git.
	Diff     bool
	DiffBase string

	// Callbacks forwarded to Engine.Search for each batched scan.
	OnCacheError func(error)
	OnFiles      func(jrep.Report)
	OnAsk        func(chunks int)
}

// RuleResult holds one rule's matches after evaluation.
type RuleResult struct {
	Rule      Rule
	Severity  Severity
	Threshold float64
	Matches   []search.Match
	Best      *search.Match
	Chunks    int
}

// Report is the aggregated result of running rules.
type Report struct {
	Results []RuleResult // in config order
	Batches int          // number of Engine.Search calls executed
}

// CountBySeverity returns counts of matches grouped by error, warning, info.
func (r Report) CountBySeverity() (errs, warns, infos int) {
	for _, res := range r.Results {
		n := len(res.Matches)
		switch res.Severity {
		case SeverityError:
			errs += n
		case SeverityWarning:
			warns += n
		case SeverityInfo:
			infos += n
		}
	}
	return errs, warns, infos
}

// TotalMatches returns the total number of matches across all rules.
func (r Report) TotalMatches() int {
	total := 0
	for _, res := range r.Results {
		total += len(res.Matches)
	}
	return total
}

// Failed reports whether any rule with severity >= failOn had a match.
func (r Report) Failed(failOn Severity) bool {
	for _, res := range r.Results {
		if len(res.Matches) > 0 && res.Severity.AtLeast(failOn) {
			return true
		}
	}
	return false
}

// resolvedRule is one selected rule with its effective scan parameters.
type resolvedRule struct {
	index         int
	rule          Rule
	threshold     float64
	top           int
	model         string
	stripComments bool
	tests         bool
	docs          bool
	noIgnore      bool
	include       []string
	exclude       []string
}

type batchKey struct {
	model         string
	stripComments bool
	tests         bool
	docs          bool
	noIgnore      bool
	include       string
	exclude       string
}

func makeBatchKey(r resolvedRule) batchKey {
	inc, _ := json.Marshal(r.include)
	exc, _ := json.Marshal(r.exclude)
	return batchKey{
		model:         r.model,
		stripComments: r.stripComments,
		tests:         r.tests,
		docs:          r.docs,
		noIgnore:      r.noIgnore,
		include:       string(inc),
		exclude:       string(exc),
	}
}

// Run evaluates the selected rules in cfg against engine, automatically
// batching rules that share the same file scope and parser/comment settings
// into a single Engine.Search call so Jev answers them in shared requests.
func Run(ctx context.Context, engine *jrep.Engine, cfg *Config, opts RunOptions) (Report, error) {
	if err := cfg.Validate(); err != nil {
		return Report{}, err
	}
	selected, err := cfg.Filter(opts.Filter)
	if err != nil {
		return Report{}, err
	}
	if len(selected) == 0 {
		return Report{}, nil
	}

	paths := opts.Paths
	if len(paths) == 0 {
		paths = []string{"."}
	}

	var diffScope *walk.DiffScope
	if opts.Diff || opts.DiffBase != "" {
		diffScope, err = walk.Diff(paths[0], opts.DiffBase)
		if err != nil {
			return Report{}, err
		}
	}

	// Resolve effective parameters for each rule and group into batches.
	type batch struct {
		key   batchKey
		rules []resolvedRule
	}
	var batches []*batch
	byKey := map[batchKey]*batch{}

	for i, r := range selected {
		inc := combineIncludes(cfg.Defaults.Include, r.Paths, opts.Include)
		exc := combineExcludes(cfg.Defaults.Exclude, r.Exclude, opts.Exclude)
		rr := resolvedRule{
			index:         i,
			rule:          r,
			threshold:     resolveThreshold(opts.Threshold, r.Threshold, cfg.Defaults.Threshold, DefaultThreshold),
			top:           resolveTop(opts.Top, r.Top, cfg.Defaults.Top),
			model:         resolveModel(opts.Model, cfg.Defaults.Model, jrep.DefaultModel),
			stripComments: resolveBool(opts.StripComments, r.StripComments, cfg.Defaults.StripComments),
			tests:         resolveBool(opts.Tests, r.Tests, cfg.Defaults.Tests),
			docs:          resolveBool(opts.Docs, r.Docs, cfg.Defaults.Docs),
			noIgnore:      resolveBool(opts.NoIgnore, r.NoIgnore, cfg.Defaults.NoIgnore),
			include:       inc,
			exclude:       exc,
		}
		k := makeBatchKey(rr)
		b := byKey[k]
		if b == nil {
			b = &batch{key: k}
			byKey[k] = b
			batches = append(batches, b)
		}
		b.rules = append(b.rules, rr)
	}

	rep := Report{
		Results: make([]RuleResult, len(selected)),
		Batches: len(batches),
	}

	for _, b := range batches {
		first := b.rules[0]
		minThreshold := first.threshold
		questions := make([]string, 0, len(b.rules))
		seenQ := make(map[string]bool, len(b.rules))
		for _, rr := range b.rules {
			if rr.threshold < minThreshold {
				minThreshold = rr.threshold
			}
			if !seenQ[rr.rule.Question] {
				seenQ[rr.rule.Question] = true
				questions = append(questions, rr.rule.Question)
			}
		}

		sr, err := engine.Search(ctx, jrep.Query{
			Questions:     questions,
			Paths:         paths,
			Include:       first.include,
			Exclude:       first.exclude,
			DiffScope:     diffScope,
			Threshold:     minThreshold,
			Top:           0, // apply per-rule Top below
			NoIgnore:      first.noIgnore,
			Tests:         first.tests,
			Docs:          first.docs,
			MaxFileSize:   opts.MaxFileSize,
			Model:         first.model,
			NoCache:       opts.NoCache,
			StripComments: first.stripComments,
			OnCacheError:  opts.OnCacheError,
			OnFiles:       opts.OnFiles,
			OnAsk:         opts.OnAsk,
		})
		if err != nil {
			return Report{}, fmt.Errorf("running rules batch: %w", err)
		}

		resByQ := make(map[string]search.Result, len(sr.Results))
		for _, r := range sr.Results {
			resByQ[r.Question] = r
		}

		for _, rr := range b.rules {
			qres := resByQ[rr.rule.Question]
			var matches []search.Match
			for _, m := range qres.Matches {
				if m.Probability < rr.threshold {
					continue
				}
				matches = append(matches, m)
				if rr.top > 0 && len(matches) >= rr.top {
					break
				}
			}
			rep.Results[rr.index] = RuleResult{
				Rule:      rr.rule,
				Severity:  rr.rule.EffectiveSeverity(),
				Threshold: rr.threshold,
				Matches:   matches,
				Best:      qres.Best,
				Chunks:    sr.Chunks,
			}
		}
	}

	return rep, nil
}

// combineIncludes selects the effective include globs: CLI override wins if
// given, else rule paths if given, else defaults.
func combineIncludes(defInc, rulePaths, cliInc []string) []string {
	var src []string
	switch {
	case len(cliInc) > 0:
		src = cliInc
	case len(rulePaths) > 0:
		src = rulePaths
	case len(defInc) > 0:
		src = defInc
	default:
		return nil
	}
	out := slices.Clone(src)
	slices.Sort(out)
	return slices.Compact(out)
}

// combineExcludes unions default, rule, and CLI exclude globs.
func combineExcludes(defExc, ruleExc, cliExc []string) []string {
	total := len(defExc) + len(ruleExc) + len(cliExc)
	if total == 0 {
		return nil
	}
	out := make([]string, 0, total)
	out = append(out, defExc...)
	out = append(out, ruleExc...)
	out = append(out, cliExc...)
	slices.Sort(out)
	return slices.Compact(out)
}
