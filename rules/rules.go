// Package rules loads, validates, manages, and runs saved jrep queries and
// rules from .jrep.yaml files.
package rules

import (
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/K1erans/Jrep/walk"
)

// DefaultFilenames are searched in order when discovering a repo's rule file.
var DefaultFilenames = []string{".jrep.yaml", ".jrep.yml", "jrep.yaml", "jrep.yml"}

// ErrNotFound means no rule file was found while searching upward.
var ErrNotFound = errors.New("no .jrep.yaml rule file found")

// Severity ranks how a rule match should be reported and whether it fails check.
type Severity string

const (
	SeverityInfo    Severity = "info"
	SeverityWarning Severity = "warning"
	SeverityError   Severity = "error"
)

// ParseSeverity parses "info", "warning" (or "warn"), or "error".
func ParseSeverity(s string) (Severity, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "info":
		return SeverityInfo, nil
	case "warn", "warning":
		return SeverityWarning, nil
	case "err", "error":
		return SeverityError, nil
	default:
		return "", fmt.Errorf("invalid severity %q (want error, warning, or info)", s)
	}
}

func (s Severity) rank() int {
	switch s {
	case SeverityInfo:
		return 1
	case SeverityWarning:
		return 2
	case SeverityError:
		return 3
	default:
		return 0
	}
}

// AtLeast reports whether s is at least as severe as min.
func (s Severity) AtLeast(min Severity) bool {
	return s.rank() >= min.rank()
}

// Defaults sets repository-wide defaults inherited by every rule unless
// overridden on the rule itself or by CLI flags.
type Defaults struct {
	Threshold     *float64 `yaml:"threshold,omitempty"`
	Top           *int     `yaml:"top,omitempty"`
	Model         string   `yaml:"model,omitempty"`
	StripComments *bool    `yaml:"strip_comments,omitempty"`
	Tests         *bool    `yaml:"tests,omitempty"`
	Docs          *bool    `yaml:"docs,omitempty"`
	NoIgnore      *bool    `yaml:"no_ignore,omitempty"`
	Include       []string `yaml:"include,omitempty"`
	Exclude       []string `yaml:"exclude,omitempty"`
}

// Rule is one named saved search or behavioral code rule.
type Rule struct {
	ID            string   `yaml:"id"`
	Question      string   `yaml:"question"`
	Description   string   `yaml:"description,omitempty"`
	Paths         []string `yaml:"paths,omitempty"`
	Exclude       []string `yaml:"exclude,omitempty"`
	Threshold     *float64 `yaml:"threshold,omitempty"`
	Top           *int     `yaml:"top,omitempty"`
	Severity      Severity `yaml:"severity,omitempty"`
	Tags          []string `yaml:"tags,omitempty"`
	StripComments *bool    `yaml:"strip_comments,omitempty"`
	Tests         *bool    `yaml:"tests,omitempty"`
	Docs          *bool    `yaml:"docs,omitempty"`
	NoIgnore      *bool    `yaml:"no_ignore,omitempty"`
	Disabled      bool     `yaml:"disabled,omitempty"`
}

// EffectiveSeverity returns r.Severity, defaulting to SeverityError.
func (r Rule) EffectiveSeverity() Severity {
	if r.Severity == "" {
		return SeverityError
	}
	return r.Severity
}

// Config is the contents of a .jrep.yaml file.
type Config struct {
	Defaults Defaults `yaml:"defaults,omitempty"`
	Rules    []Rule   `yaml:"rules"`
}

// Validate checks cfg for duplicate IDs, empty questions, invalid severities,
// out-of-range thresholds, and malformed path globs.
func (c *Config) Validate() error {
	if c == nil {
		return errors.New("nil config")
	}
	if err := validateThreshold(c.Defaults.Threshold, "defaults.threshold"); err != nil {
		return err
	}
	if err := validateTop(c.Defaults.Top, "defaults.top"); err != nil {
		return err
	}
	if err := validateGlobs(c.Defaults.Include, "defaults.include"); err != nil {
		return err
	}
	if err := validateGlobs(c.Defaults.Exclude, "defaults.exclude"); err != nil {
		return err
	}
	seen := make(map[string]bool, len(c.Rules))
	for i, r := range c.Rules {
		label := fmt.Sprintf("rules[%d]", i)
		id := strings.TrimSpace(r.ID)
		if id == "" {
			return fmt.Errorf("%s: missing id", label)
		}
		if strings.ContainsAny(id, " \t\r\n") {
			return fmt.Errorf("%s (%q): id cannot contain whitespace", label, id)
		}
		if seen[id] {
			return fmt.Errorf("duplicate rule id %q", id)
		}
		seen[id] = true
		label = fmt.Sprintf("rule %q", id)

		if strings.TrimSpace(r.Question) == "" {
			return fmt.Errorf("%s: missing question", label)
		}
		if r.Severity != "" {
			if _, err := ParseSeverity(string(r.Severity)); err != nil {
				return fmt.Errorf("%s: %w", label, err)
			}
		}
		if err := validateThreshold(r.Threshold, label+".threshold"); err != nil {
			return err
		}
		if err := validateTop(r.Top, label+".top"); err != nil {
			return err
		}
		if err := validateGlobs(r.Paths, label+".paths"); err != nil {
			return err
		}
		if err := validateGlobs(r.Exclude, label+".exclude"); err != nil {
			return err
		}
	}
	return nil
}

func validateThreshold(v *float64, field string) error {
	if v != nil && (*v < 0 || *v > 1) {
		return fmt.Errorf("%s must be between 0 and 1, got %v", field, *v)
	}
	return nil
}

func validateTop(v *int, field string) error {
	if v != nil && *v < 0 {
		return fmt.Errorf("%s must be 0 or more, got %d", field, *v)
	}
	return nil
}

func validateGlobs(patterns []string, field string) error {
	for _, p := range patterns {
		if _, err := walk.MatchGlob(p, "a"); err != nil {
			return fmt.Errorf("%s: %w", field, err)
		}
	}
	return nil
}

// FilterOptions selects a subset of rules from a Config.
type FilterOptions struct {
	IDs             []string // run only these rule IDs (errors if any ID is unknown)
	Tags            []string // run rules having at least one of these tags
	MinSeverity     Severity // run rules with severity >= MinSeverity
	IncludeDisabled bool     // include disabled rules even when not named in IDs
}

// Filter returns the rules matching opts in config order.
func (c *Config) Filter(opts FilterOptions) ([]Rule, error) {
	idSet := make(map[string]bool, len(opts.IDs))
	for _, id := range opts.IDs {
		idSet[id] = true
	}
	foundIDs := make(map[string]bool, len(opts.IDs))
	tagSet := make(map[string]bool, len(opts.Tags))
	for _, t := range opts.Tags {
		tagSet[strings.ToLower(t)] = true
	}

	var out []Rule
	for _, r := range c.Rules {
		if len(idSet) > 0 {
			if !idSet[r.ID] {
				continue
			}
			foundIDs[r.ID] = true
		} else if r.Disabled && !opts.IncludeDisabled {
			continue
		}
		if len(tagSet) > 0 {
			hasTag := false
			for _, t := range r.Tags {
				if tagSet[strings.ToLower(t)] {
					hasTag = true
					break
				}
			}
			if !hasTag {
				continue
			}
		}
		if opts.MinSeverity != "" && !r.EffectiveSeverity().AtLeast(opts.MinSeverity) {
			continue
		}
		out = append(out, r)
	}
	for _, id := range opts.IDs {
		if !foundIDs[id] {
			return nil, fmt.Errorf("unknown rule %q", id)
		}
	}
	return out, nil
}

// Add appends r to c.Rules after checking for duplicate IDs and validating.
func (c *Config) Add(r Rule) error {
	if r.Severity != "" {
		sev, err := ParseSeverity(string(r.Severity))
		if err != nil {
			return err
		}
		r.Severity = sev
	}
	for _, existing := range c.Rules {
		if existing.ID == r.ID {
			return fmt.Errorf("rule %q already exists", r.ID)
		}
	}
	prev := c.Rules
	c.Rules = append(c.Rules, r)
	if err := c.Validate(); err != nil {
		c.Rules = prev
		return err
	}
	return nil
}

// Remove deletes the rule with id from c.Rules.
func (c *Config) Remove(id string) error {
	idx := slices.IndexFunc(c.Rules, func(r Rule) bool { return r.ID == id })
	if idx < 0 {
		return fmt.Errorf("rule %q not found", id)
	}
	c.Rules = slices.Delete(c.Rules, idx, idx+1)
	return nil
}

// Find looks for a default rule file starting at startDir and walking upward
// until the repository root (or filesystem root).
func Find(startDir string) (string, error) {
	if startDir == "" {
		startDir = "."
	}
	abs, err := filepath.Abs(startDir)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		abs = filepath.Dir(abs)
	}
	stopAt := ""
	if repo, err := walk.Repo(abs); err == nil {
		stopAt = filepath.Clean(repo)
	}
	dir := filepath.Clean(abs)
	for {
		for _, name := range DefaultFilenames {
			cand := filepath.Join(dir, name)
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				return cand, nil
			}
		}
		if stopAt != "" && dir == stopAt {
			break
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return "", ErrNotFound
}

// Load reads and validates a YAML rule file from path.
func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	cfg, err := Parse(data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return cfg, nil
}

// Parse decodes and validates YAML rule config bytes.
func Parse(data []byte) (*Config, error) {
	var cfg Config
	if len(bytes.TrimSpace(data)) > 0 {
		dec := yaml.NewDecoder(bytes.NewReader(data))
		dec.KnownFields(true)
		if err := dec.Decode(&cfg); err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
	}
	for i := range cfg.Rules {
		if cfg.Rules[i].Severity != "" {
			if sev, err := ParseSeverity(string(cfg.Rules[i].Severity)); err == nil {
				cfg.Rules[i].Severity = sev
			}
		}
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// Save validates and writes cfg to path as formatted YAML.
func Save(path string, cfg *Config) error {
	if err := cfg.Validate(); err != nil {
		return err
	}
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(cfg); err != nil {
		return err
	}
	if err := enc.Close(); err != nil {
		return err
	}
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	return os.WriteFile(path, buf.Bytes(), 0o644)
}

const starterTemplate = `# jrep saved searches and behavioral code rules
# Run all rules:           jrep check
# Run changed code only:   jrep check --diff-base main
# Manage rules from CLI:   jrep rules list | add | rm | validate

defaults:
  threshold: 0.6
  # strip_comments: true   # hide source comments from Jev (prevents comment steering)
  # exclude:
  #   - "**/generated/**"

rules:
  - id: raw-sql-concat
    question: "builds SQL queries by string concatenation or formatting"
    description: "Use parameterized queries instead of interpolating SQL strings."
    severity: error
    threshold: 0.7
    tags: [security]

  # - id: payments-only-in-billing
  #   question: "calls the payment provider API directly"
  #   description: "Route all payment provider calls through src/billing."
  #   paths: [src/**]
  #   exclude: [src/billing/**]
  #   severity: error
  #   tags: [architecture]
`

// Init writes a starter .jrep.yaml file at path. It fails if path already
// exists unless force is true.
func Init(path string, force bool) error {
	if !force {
		if _, err := os.Stat(path); err == nil {
			return fmt.Errorf("%s already exists (use --force to overwrite)", path)
		}
	}
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	return os.WriteFile(path, []byte(starterTemplate), 0o644)
}

func resolveThreshold(override *float64, ruleVal, defVal *float64, fallback float64) float64 {
	if override != nil {
		return *override
	}
	if ruleVal != nil {
		return *ruleVal
	}
	if defVal != nil {
		return *defVal
	}
	return fallback
}

func resolveTop(override *int, ruleVal, defVal *int) int {
	if override != nil {
		return *override
	}
	if ruleVal != nil {
		return *ruleVal
	}
	if defVal != nil {
		return *defVal
	}
	return 0
}

func resolveBool(override *bool, ruleVal, defVal *bool) bool {
	if override != nil {
		return *override
	}
	if ruleVal != nil {
		return *ruleVal
	}
	if defVal != nil {
		return *defVal
	}
	return false
}

func resolveModel(override, defVal, fallback string) string {
	return cmp.Or(override, defVal, fallback)
}
