package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	jrep "github.com/K1erans/Jrep"
	"github.com/K1erans/Jrep/cache"
	"github.com/K1erans/Jrep/internal/output"
	"github.com/K1erans/Jrep/rules"
)

const checkUsage = `usage: jrep check [flags] [path...]

Runs saved searches and behavioral rules from .jrep.yaml (auto-discovered
walking up to the repository root, or passed via -c/--config).
Exit status: 0 passed, 1 violations found (>= --fail-on), 2 error.

  -c, --config file      path to .jrep.yaml rule file
  --rule id              run only the named rule (repeatable)
  --tag tag              run only rules with this tag (repeatable)
  --severity level       run only rules at or above info, warning, or error
  --fail-on level        exit 1 on matches at or above level (default: error)
  --include 'src/**'     override include globs (repeatable)
  --exclude 'vendor/**'  add exclude globs (repeatable)
  --diff                 check only chunks touched by uncommitted git changes
  --diff-base main       check only chunks changed since ref (or git range a..b)
  --strip-comments       strip source comments before sending code to Jev
  --threshold 0.6        override threshold for all rules
  --top 10               override maximum matches per rule (0 = no limit)
  --model jev-1.13.0     override Jev model version
  --tests                also search test files
  --docs                 also search documentation
  --no-ignore            also search gitignored files
  --max-filesize 1M      skip larger files (0 = no limit)
  --no-cache             don't read cached answers
  --json                 one JSON object per match
`

const rulesUsage = `usage: jrep rules <subcommand> [flags]

Manage saved searches and behavioral rules in .jrep.yaml.

Subcommands:
  init                   create a starter .jrep.yaml in the current folder
  list                   list configured rules
  add <id> "question"    add a rule to .jrep.yaml
  rm <id>                remove a rule from .jrep.yaml
  validate               validate .jrep.yaml without calling Jev

Run "jrep rules <subcommand> -h" for subcommand flags.
`

const rulesListUsage = `usage: jrep rules list [flags]

  -c, --config file      path to .jrep.yaml rule file
  --tag tag              filter by tag (repeatable)
  --severity level       minimum severity (info, warning, error)
  --all                  include disabled rules
  --json                 output rules as JSON
`

const rulesAddUsage = `usage: jrep rules add [flags] <id> "question"

Adds a new rule to .jrep.yaml (creating the file if it does not exist).

  -c, --config file      path to .jrep.yaml (default: discovered or ./.jrep.yaml)
  --description text     human explanation shown with matches
  --paths 'src/**'       include path glob (repeatable; alias --include)
  --exclude 'src/ok/**'  exclude / allow-list path glob (repeatable)
  --threshold 0.7        minimum probability in [0, 1]
  --top 10               maximum matches for this rule
  --severity error       error, warning, or info (default: error)
  --tag name             tag for grouping/filtering (repeatable)
  --strip-comments       strip source comments for this rule
  --tests                include test files for this rule
  --docs                 include docs for this rule
  --no-ignore            include gitignored files for this rule
`

const rulesRmUsage = `usage: jrep rules rm [-c file] <id>

Removes the rule with the given ID from .jrep.yaml.
`

const rulesInitUsage = `usage: jrep rules init [-c file] [--force]

Creates a starter .jrep.yaml file.
`

const rulesValidateUsage = `usage: jrep rules validate [-c file]

Validates .jrep.yaml syntax, rule IDs, severities, thresholds, and globs.
`

// parseFlagsAnywhere parses flags that may appear before or after positionals.
func parseFlagsAnywhere(fs *flag.FlagSet, args []string) ([]string, error) {
	var positional []string
	for {
		if err := fs.Parse(args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return nil, errHelp
			}
			return nil, err
		}
		rest := fs.Args()
		consumed := args[:len(args)-len(rest)]
		if len(consumed) > 0 && consumed[len(consumed)-1] == "--" {
			positional = append(positional, rest...)
			break
		}
		if len(rest) == 0 {
			break
		}
		positional = append(positional, rest[0])
		args = rest[1:]
	}
	return positional, nil
}

func resolveConfigPath(explicit string, startDir string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	return rules.Find(startDir)
}

func (a app) runCheck(ctx context.Context, args []string) int {
	var (
		configPath    string
		ruleIDs       stringList
		tags          stringList
		include       stringList
		exclude       stringList
		severityStr   string
		failOnStr     = string(rules.SeverityError)
		diffFlag      bool
		diffBase      string
		stripComments bool
		threshold     float64
		top           int
		model         string
		tests         bool
		docs          bool
		noIgnore      bool
		maxFileSize   int64 = jrep.DefaultMaxFileSize
		noCache       bool
		asJSON        bool
	)

	fs := flag.NewFlagSet("jrep check", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&configPath, "c", "", "")
	fs.StringVar(&configPath, "config", "", "")
	fs.Var(&ruleIDs, "rule", "")
	fs.Var(&tags, "tag", "")
	fs.StringVar(&severityStr, "severity", "", "")
	fs.StringVar(&failOnStr, "fail-on", failOnStr, "")
	fs.Var(&include, "include", "")
	fs.Var(&exclude, "exclude", "")
	fs.BoolVar(&diffFlag, "diff", false, "")
	fs.StringVar(&diffBase, "diff-base", "", "")
	fs.BoolVar(&stripComments, "strip-comments", false, "")
	fs.Float64Var(&threshold, "threshold", 0, "")
	fs.IntVar(&top, "top", 0, "")
	fs.StringVar(&model, "model", "", "")
	fs.BoolVar(&tests, "tests", false, "")
	fs.BoolVar(&docs, "docs", false, "")
	fs.BoolVar(&noIgnore, "no-ignore", false, "")
	fs.Var(sizeValue{&maxFileSize}, "max-filesize", "")
	fs.BoolVar(&noCache, "no-cache", false, "")
	fs.BoolVar(&asJSON, "json", false, "")

	paths, err := parseFlagsAnywhere(fs, args)
	if errors.Is(err, errHelp) {
		fmt.Fprint(a.stdout, checkUsage)
		return exitMatch
	}
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep check: %v\n\n%s", err, checkUsage)
		return exitError
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	var minSev rules.Severity
	if severityStr != "" {
		minSev, err = rules.ParseSeverity(severityStr)
		if err != nil {
			fmt.Fprintf(a.stderr, "jrep check: %v\n", err)
			return exitError
		}
	}
	failOn, err := rules.ParseSeverity(failOnStr)
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep check: --fail-on: %v\n", err)
		return exitError
	}
	if visited["threshold"] && (threshold < 0 || threshold > 1) {
		fmt.Fprintf(a.stderr, "jrep check: --threshold must be between 0 and 1, got %v\n", threshold)
		return exitError
	}
	if visited["top"] && top < 0 {
		fmt.Fprintf(a.stderr, "jrep check: --top must be 0 or more, got %d\n", top)
		return exitError
	}

	if len(paths) == 0 {
		paths = []string{"."}
	}
	cfgFile, err := resolveConfigPath(configPath, paths[0])
	if err != nil {
		if errors.Is(err, rules.ErrNotFound) {
			fmt.Fprintln(a.stderr, `jrep check: no .jrep.yaml found (run "jrep rules init" to create one)`)
		} else {
			fmt.Fprintf(a.stderr, "jrep check: %v\n", err)
		}
		return exitError
	}
	cfg, err := rules.Load(cfgFile)
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep check: %v\n", err)
		return exitError
	}

	client, err := a.client()
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep check: %v\n", err)
		return exitError
	}
	opened := true
	engine := &jrep.Engine{
		Client: client,
		OpenCache: func(repo, m string) (cache.Cache, func() error, error) {
			c, closeCache, err := a.openCache(repo, m)
			opened = err == nil
			return c, closeCache, err
		},
	}

	runOpts := rules.RunOptions{
		Paths: paths,
		Filter: rules.FilterOptions{
			IDs:         []string(ruleIDs),
			Tags:        []string(tags),
			MinSeverity: minSev,
		},
		Include:     []string(include),
		Exclude:     []string(exclude),
		Model:       model,
		MaxFileSize: maxFileSize,
		NoCache:     noCache,
		Diff:        diffFlag,
		DiffBase:    diffBase,
	}
	if runOpts.MaxFileSize == 0 {
		runOpts.MaxFileSize = -1
	}
	if visited["threshold"] {
		runOpts.Threshold = &threshold
	}
	if visited["top"] {
		runOpts.Top = &top
	}
	if visited["strip-comments"] {
		runOpts.StripComments = &stripComments
	}
	if visited["tests"] {
		runOpts.Tests = &tests
	}
	if visited["docs"] {
		runOpts.Docs = &docs
	}
	if visited["no-ignore"] {
		runOpts.NoIgnore = &noIgnore
	}

	warned := false
	runOpts.OnCacheError = func(err error) {
		if warned {
			return
		}
		warned = true
		if opened {
			fmt.Fprintf(a.stderr, "jrep: warning: cache not working: %v\n", err)
		} else {
			fmt.Fprintf(a.stderr, "jrep: warning: %v\n", err)
		}
	}
	runOpts.OnAsk = func(n int) {
		fmt.Fprintf(a.stderr, "jrep: asking Jev about %d %s\n", n, plural(n, "chunk", "chunks"))
	}

	rep, err := rules.Run(ctx, engine, cfg, runOpts)
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep check: %v\n", err)
		return exitError
	}
	if len(rep.Results) == 0 {
		fmt.Fprintln(a.stderr, "jrep check: no rules matched the selected filters")
		return exitMatch
	}

	if asJSON {
		if err := output.CheckJSON(a.stdout, rep); err != nil {
			fmt.Fprintf(a.stderr, "jrep check: %v\n", err)
			return exitError
		}
	} else {
		output.CheckText(a.stdout, rep)
	}

	if rep.Failed(failOn) {
		return exitNoMatch
	}
	return exitMatch
}

func (a app) runRules(args []string) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(a.stdout, rulesUsage)
		return exitMatch
	}
	sub, rest := args[0], args[1:]
	switch sub {
	case "init":
		return a.runRulesInit(rest)
	case "list", "ls":
		return a.runRulesList(rest)
	case "add":
		return a.runRulesAdd(rest)
	case "rm", "remove":
		return a.runRulesRm(rest)
	case "validate":
		return a.runRulesValidate(rest)
	default:
		fmt.Fprintf(a.stderr, "jrep rules: unknown subcommand %q\n\n%s", sub, rulesUsage)
		return exitError
	}
}

func (a app) runRulesInit(args []string) int {
	var configPath string
	var force bool
	fs := flag.NewFlagSet("jrep rules init", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&configPath, "c", ".jrep.yaml", "")
	fs.StringVar(&configPath, "config", ".jrep.yaml", "")
	fs.BoolVar(&force, "force", false, "")

	pos, err := parseFlagsAnywhere(fs, args)
	if errors.Is(err, errHelp) {
		fmt.Fprint(a.stdout, rulesInitUsage)
		return exitMatch
	}
	if err != nil || len(pos) > 0 {
		if err == nil {
			err = fmt.Errorf("unexpected argument %q", pos[0])
		}
		fmt.Fprintf(a.stderr, "jrep rules init: %v\n\n%s", err, rulesInitUsage)
		return exitError
	}
	if err := rules.Init(configPath, force); err != nil {
		fmt.Fprintf(a.stderr, "jrep rules init: %v\n", err)
		return exitError
	}
	fmt.Fprintf(a.stdout, "created %s\n", configPath)
	return exitMatch
}

func (a app) runRulesList(args []string) int {
	var (
		configPath  string
		tags        stringList
		severityStr string
		includeAll  bool
		asJSON      bool
	)
	fs := flag.NewFlagSet("jrep rules list", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&configPath, "c", "", "")
	fs.StringVar(&configPath, "config", "", "")
	fs.Var(&tags, "tag", "")
	fs.StringVar(&severityStr, "severity", "", "")
	fs.BoolVar(&includeAll, "all", false, "")
	fs.BoolVar(&asJSON, "json", false, "")

	pos, err := parseFlagsAnywhere(fs, args)
	if errors.Is(err, errHelp) {
		fmt.Fprint(a.stdout, rulesListUsage)
		return exitMatch
	}
	if err != nil || len(pos) > 0 {
		if err == nil {
			err = fmt.Errorf("unexpected argument %q", pos[0])
		}
		fmt.Fprintf(a.stderr, "jrep rules list: %v\n\n%s", err, rulesListUsage)
		return exitError
	}

	var minSev rules.Severity
	if severityStr != "" {
		minSev, err = rules.ParseSeverity(severityStr)
		if err != nil {
			fmt.Fprintf(a.stderr, "jrep rules list: %v\n", err)
			return exitError
		}
	}
	cfgFile, err := resolveConfigPath(configPath, ".")
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules list: %v\n", err)
		return exitError
	}
	cfg, err := rules.Load(cfgFile)
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules list: %v\n", err)
		return exitError
	}
	list, err := cfg.Filter(rules.FilterOptions{
		Tags:            []string(tags),
		MinSeverity:     minSev,
		IncludeDisabled: includeAll,
	})
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules list: %v\n", err)
		return exitError
	}
	if asJSON {
		enc := json.NewEncoder(a.stdout)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(list); err != nil {
			fmt.Fprintf(a.stderr, "jrep rules list: %v\n", err)
			return exitError
		}
		return exitMatch
	}
	if len(list) == 0 {
		fmt.Fprintln(a.stdout, "no rules configured")
		return exitMatch
	}
	idW := 0
	for _, r := range list {
		idW = max(idW, len(r.ID))
	}
	for _, r := range list {
		sev := r.EffectiveSeverity()
		if r.Disabled {
			sev = rules.Severity(string(sev) + ",disabled")
		}
		line := fmt.Sprintf("%-*s  [%-7s]  %s", idW, r.ID, sev, r.Question)
		var meta []string
		if len(r.Tags) > 0 {
			meta = append(meta, "tags="+strings.Join(r.Tags, ","))
		}
		if len(r.Paths) > 0 {
			meta = append(meta, "paths="+strings.Join(r.Paths, ","))
		}
		if len(r.Exclude) > 0 {
			meta = append(meta, "exclude="+strings.Join(r.Exclude, ","))
		}
		if r.Threshold != nil {
			meta = append(meta, fmt.Sprintf("threshold=%.2f", *r.Threshold))
		}
		if len(meta) > 0 {
			line += "  (" + strings.Join(meta, "; ") + ")"
		}
		fmt.Fprintln(a.stdout, line)
	}
	return exitMatch
}

func (a app) runRulesAdd(args []string) int {
	var (
		configPath    string
		description   string
		paths         stringList
		exclude       stringList
		tags          stringList
		threshold     float64
		top           int
		severityStr   = string(rules.SeverityError)
		stripComments bool
		tests         bool
		docs          bool
		noIgnore      bool
	)
	fs := flag.NewFlagSet("jrep rules add", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&configPath, "c", "", "")
	fs.StringVar(&configPath, "config", "", "")
	fs.StringVar(&description, "description", "", "")
	fs.Var(&paths, "paths", "")
	fs.Var(&paths, "include", "")
	fs.Var(&exclude, "exclude", "")
	fs.Var(&tags, "tag", "")
	fs.Float64Var(&threshold, "threshold", 0, "")
	fs.IntVar(&top, "top", 0, "")
	fs.StringVar(&severityStr, "severity", severityStr, "")
	fs.BoolVar(&stripComments, "strip-comments", false, "")
	fs.BoolVar(&tests, "tests", false, "")
	fs.BoolVar(&docs, "docs", false, "")
	fs.BoolVar(&noIgnore, "no-ignore", false, "")

	pos, err := parseFlagsAnywhere(fs, args)
	if errors.Is(err, errHelp) {
		fmt.Fprint(a.stdout, rulesAddUsage)
		return exitMatch
	}
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules add: %v\n\n%s", err, rulesAddUsage)
		return exitError
	}
	if len(pos) != 2 {
		fmt.Fprintf(a.stderr, "jrep rules add: expected <id> \"question\"\n\n%s", rulesAddUsage)
		return exitError
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	sev, err := rules.ParseSeverity(severityStr)
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules add: %v\n", err)
		return exitError
	}

	r := rules.Rule{
		ID:          pos[0],
		Question:    pos[1],
		Description: description,
		Paths:       []string(paths),
		Exclude:     []string(exclude),
		Severity:    sev,
		Tags:        []string(tags),
	}
	if visited["threshold"] {
		r.Threshold = &threshold
	}
	if visited["top"] {
		r.Top = &top
	}
	if visited["strip-comments"] {
		r.StripComments = &stripComments
	}
	if visited["tests"] {
		r.Tests = &tests
	}
	if visited["docs"] {
		r.Docs = &docs
	}
	if visited["no-ignore"] {
		r.NoIgnore = &noIgnore
	}

	cfgFile := configPath
	if cfgFile == "" {
		if found, err := rules.Find("."); err == nil {
			cfgFile = found
		} else {
			cfgFile = ".jrep.yaml"
		}
	}

	var cfg *rules.Config
	if _, err := os.Stat(cfgFile); err == nil {
		cfg, err = rules.Load(cfgFile)
		if err != nil {
			fmt.Fprintf(a.stderr, "jrep rules add: %v\n", err)
			return exitError
		}
	} else {
		cfg = &rules.Config{}
	}

	if err := cfg.Add(r); err != nil {
		fmt.Fprintf(a.stderr, "jrep rules add: %v\n", err)
		return exitError
	}
	if err := rules.Save(cfgFile, cfg); err != nil {
		fmt.Fprintf(a.stderr, "jrep rules add: %v\n", err)
		return exitError
	}
	fmt.Fprintf(a.stdout, "added rule %q to %s\n", r.ID, filepath.Clean(cfgFile))
	return exitMatch
}

func (a app) runRulesRm(args []string) int {
	var configPath string
	fs := flag.NewFlagSet("jrep rules rm", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&configPath, "c", "", "")
	fs.StringVar(&configPath, "config", "", "")

	pos, err := parseFlagsAnywhere(fs, args)
	if errors.Is(err, errHelp) {
		fmt.Fprint(a.stdout, rulesRmUsage)
		return exitMatch
	}
	if err != nil || len(pos) != 1 {
		if err == nil {
			err = errors.New("expected <id>")
		}
		fmt.Fprintf(a.stderr, "jrep rules rm: %v\n\n%s", err, rulesRmUsage)
		return exitError
	}
	cfgFile, err := resolveConfigPath(configPath, ".")
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules rm: %v\n", err)
		return exitError
	}
	cfg, err := rules.Load(cfgFile)
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules rm: %v\n", err)
		return exitError
	}
	if err := cfg.Remove(pos[0]); err != nil {
		fmt.Fprintf(a.stderr, "jrep rules rm: %v\n", err)
		return exitError
	}
	if err := rules.Save(cfgFile, cfg); err != nil {
		fmt.Fprintf(a.stderr, "jrep rules rm: %v\n", err)
		return exitError
	}
	fmt.Fprintf(a.stdout, "removed rule %q from %s\n", pos[0], filepath.Clean(cfgFile))
	return exitMatch
}

func (a app) runRulesValidate(args []string) int {
	var configPath string
	fs := flag.NewFlagSet("jrep rules validate", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&configPath, "c", "", "")
	fs.StringVar(&configPath, "config", "", "")

	pos, err := parseFlagsAnywhere(fs, args)
	if errors.Is(err, errHelp) {
		fmt.Fprint(a.stdout, rulesValidateUsage)
		return exitMatch
	}
	if err != nil || len(pos) > 0 {
		if err == nil {
			err = fmt.Errorf("unexpected argument %q", pos[0])
		}
		fmt.Fprintf(a.stderr, "jrep rules validate: %v\n\n%s", err, rulesValidateUsage)
		return exitError
	}
	cfgFile, err := resolveConfigPath(configPath, ".")
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules validate: %v\n", err)
		return exitError
	}
	cfg, err := rules.Load(cfgFile)
	if err != nil {
		fmt.Fprintf(a.stderr, "jrep rules validate: %v\n", err)
		return exitError
	}
	fmt.Fprintf(a.stdout, "%s: ok (%d %s)\n", filepath.Clean(cfgFile), len(cfg.Rules), plural(len(cfg.Rules), "rule", "rules"))
	return exitMatch
}
