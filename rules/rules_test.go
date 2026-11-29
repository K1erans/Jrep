package rules

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	jrep "github.com/K1erans/Jrep"
	"github.com/K1erans/Jrep/cache"
	"github.com/K1erans/Jrep/jev/jevtest"
)

func ptr[T any](v T) *T { return &v }

func TestParseValidateAndSaveRoundTrip(t *testing.T) {
	raw := `
defaults:
  threshold: 0.65
  strip_comments: true
  exclude:
    - vendor/**

rules:
  - id: payments-only-in-billing
    question: "calls payment API"
    description: "Route payment calls through src/billing"
    paths: [src/**]
    exclude: [src/billing/**]
    threshold: 0.75
    severity: error
    tags: [architecture, billing]

  - id: sends-email
    question: "sends an email"
    severity: warning
    tags: [comms]
`
	cfg, err := Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Rules) != 2 {
		t.Fatalf("got %d rules, want 2", len(cfg.Rules))
	}

	dir := t.TempDir()
	path := filepath.Join(dir, ".jrep.yaml")
	if err := Save(path, cfg); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Rules) != 2 || loaded.Rules[0].ID != "payments-only-in-billing" {
		t.Fatalf("round-trip mismatch: %+v", loaded.Rules)
	}

	// Add and Remove
	if err := loaded.Add(Rule{ID: "new-rule", Question: "logs secrets", Severity: SeverityInfo}); err != nil {
		t.Fatal(err)
	}
	if err := loaded.Add(Rule{ID: "new-rule", Question: "dup"}); err == nil {
		t.Fatal("expected duplicate ID error")
	}
	if err := loaded.Remove("new-rule"); err != nil {
		t.Fatal(err)
	}
	if err := loaded.Remove("missing"); err == nil {
		t.Fatal("expected error removing missing rule")
	}
}

func TestParseRejectsUnknownFieldsAndBadGlobs(t *testing.T) {
	if _, err := Parse([]byte("rules:\n  - id: a\n    question: q\n    threshhold: 0.5\n")); err == nil {
		t.Fatal("expected error for unknown YAML field")
	}
	if _, err := Parse([]byte("rules:\n  - id: a\n    question: q\n    paths: ['[bad']\n")); err == nil {
		t.Fatal("expected error for bad glob")
	}
	if _, err := Parse([]byte("rules:\n  - id: a\n    question: q\n    severity: critical\n")); err == nil {
		t.Fatal("expected error for bad severity")
	}
}

func TestRunBatchesSharedScopesAndRespectsPerRuleOptions(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, body string) {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("src/billing/pay.go", "package billing\n\nfunc Charge(id string) {\n\tstripe(id)\n}\n")
	write("src/orders/checkout.go", "package orders\n\n// comment mentions smtp only\nfunc Checkout(id string) {\n\tstripe(id)\n\trawsql(id)\n}\n")
	write("src/mail/send.go", "package mail\n\nfunc Notify(to string) {\n\tsmtp(to)\n}\n")
	t.Chdir(dir)

	cfg := &Config{
		Defaults: Defaults{
			Threshold:     ptr(0.5),
			StripComments: ptr(true),
		},
		Rules: []Rule{
			{
				ID:       "payments-only-in-billing",
				Question: "calls stripe",
				Paths:    []string{"src/**"},
				Exclude:  []string{"src/billing/**"},
				Severity: SeverityError,
				Tags:     []string{"arch"},
			},
			{
				ID:       "raw-sql",
				Question: "runs raw sql",
				Paths:    []string{"src/**"},
				Severity: SeverityError,
				Tags:     []string{"security"},
			},
			{
				ID:       "sends-email",
				Question: "sends smtp email",
				Paths:    []string{"src/**"},
				Severity: SeverityWarning,
				Tags:     []string{"comms"},
			},
		},
	}

	fake := &jevtest.Fake{Score: jevtest.Contains(map[string]string{
		"calls stripe":     "stripe",
		"runs raw sql":     "rawsql",
		"sends smtp email": "smtp",
	})}
	engine := &jrep.Engine{
		Client: fake,
		OpenCache: func(string, string) (cache.Cache, func() error, error) {
			return cache.NewMemory(), func() error { return nil }, nil
		},
	}

	rep, err := Run(context.Background(), engine, cfg, RunOptions{})
	if err != nil {
		t.Fatal(err)
	}
	// raw-sql and sends-email share the exact same scope -> 2 batches total (not 3).
	if rep.Batches != 2 {
		t.Fatalf("ran %d batches, want 2 (raw-sql and sends-email should batch together)", rep.Batches)
	}
	// Rule 0 (payments-only-in-billing): billing excluded, so only checkout.go matches.
	if len(rep.Results[0].Matches) != 1 || !strings.HasSuffix(rep.Results[0].Matches[0].Path, "checkout.go") {
		t.Fatalf("rule 0 matches = %+v, want only checkout.go", rep.Results[0].Matches)
	}
	// Rule 1 (raw-sql): matches checkout.go.
	if len(rep.Results[1].Matches) != 1 || !strings.HasSuffix(rep.Results[1].Matches[0].Path, "checkout.go") {
		t.Fatalf("rule 1 matches = %+v, want only checkout.go", rep.Results[1].Matches)
	}
	// Rule 2 (sends-email): comments stripped, so checkout.go's "// comment mentions smtp" does NOT match; only send.go matches.
	if len(rep.Results[2].Matches) != 1 || !strings.HasSuffix(rep.Results[2].Matches[0].Path, "send.go") {
		t.Fatalf("rule 2 matches = %+v, want only send.go (comment in checkout.go must be stripped)", rep.Results[2].Matches)
	}

	errs, warns, infos := rep.CountBySeverity()
	if errs != 2 || warns != 1 || infos != 0 {
		t.Fatalf("counts = (%d, %d, %d), want (2, 1, 0)", errs, warns, infos)
	}
	if !rep.Failed(SeverityError) {
		t.Fatal("expected Failed(SeverityError) = true")
	}

	// Filtering by tag runs only matching rules.
	tagRep, err := Run(context.Background(), engine, cfg, RunOptions{
		Filter: FilterOptions{Tags: []string{"comms"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(tagRep.Results) != 1 || tagRep.Results[0].Rule.ID != "sends-email" {
		t.Fatalf("tag filter got %+v", tagRep.Results)
	}
	if tagRep.Failed(SeverityError) {
		t.Fatal("warning-only rule should not fail at SeverityError")
	}
	if !tagRep.Failed(SeverityWarning) {
		t.Fatal("warning-only rule should fail at SeverityWarning")
	}
}
