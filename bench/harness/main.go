// Copied from github.com/K1erans/Jrep/bench, adding -env so JREP_PARSER
// reaches the binary under test.
//
// Command bench measures a jrep binary end to end against a fake Jev server:
// wall time, time to first output, Jev requests, bytes on the wire, peak
// memory and CPU, for cold, cached and refined searches over fixed corpora.
//
//	go run ./bench -jrep ./jrep -corpora ~/Storage/jrep-bench/corpora
//
// The fake server answers every question with a deterministic probability,
// after a delay of -latency plus -perkb for each KB of request body, so the
// timings model a remote model rather than localhost. It counts raw bytes on
// each connection, so headers and framing count as well as bodies.
package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

var (
	jrepBin = flag.String("jrep", "./jrep", "jrep binary to measure")
	corpora = flag.String("corpora", filepath.Join(os.Getenv("HOME"), "Storage/jrep-bench/corpora"), "folder holding corpora S, M and L")
	runs    = flag.Int("runs", 5, "runs per scenario; the median is reported")
	latency = flag.Duration("latency", 250*time.Millisecond, "fake Jev delay per request")
	perKB   = flag.Duration("perkb", 4*time.Millisecond, "fake Jev extra delay per KB of request body")
	only    = flag.String("only", "", "run only scenarios whose name contains this")
	jsonOut = flag.String("json", "", "also write results as JSON to this file")
	label   = flag.String("label", "", "label stored with the JSON results")

	serverTPS   = flag.Float64("server-tps", 0, "fake Jev's rate limit in tokens per second, answering 429 over it (0 = none)")
	serverRPS   = flag.Float64("server-rps", 0, "fake Jev's rate limit in requests per second (0 = none)")
	serverBurst = flag.Float64("server-burst", 1, "seconds of the server rate limits that can be used at once")

	extraEnv envList // -env KEY=VALUE, passed to every jrep run
)

type envList []string

func (l *envList) String() string     { return strings.Join(*l, " ") }
func (l *envList) Set(v string) error { *l = append(*l, v); return nil }

var compareBin = flag.String("compare", "", "a second jrep binary: each scenario alternates runs of -jrep and this one, and prints both with the ratio")

var serveOnly = flag.String("serve", "", "only run the fake Jev on this address (e.g. 127.0.0.1:8765), for manual runs")

func init() { flag.Var(&extraEnv, "env", "KEY=VALUE added to jrep's environment (repeatable)") }

// ---- fake Jev ----

type counters struct {
	requests, bytesUp, bytesDown, bodyUp atomic.Int64
	inFlight, maxInFlight                atomic.Int64
	conns                                atomic.Int64
	firstReq                             atomic.Int64 // unix nanos of the first request since reset
	throttled                            atomic.Int64 // 429 replies
}

// serverLimit is a per-account rate limit as an API applies it: a token
// bucket each for requests and tokens, refilled at -server-rps and
// -server-tps and holding -server-burst seconds of each. A request that
// doesn't fit both is refused with 429 and Retry-After, and isn't charged.
type serverLimit struct {
	mu       sync.Mutex
	req, tok float64 // what's left in each bucket
	last     time.Time
}

var limit serverLimit

func (l *serverLimit) admit(tokens float64) bool {
	if *serverRPS <= 0 && *serverTPS <= 0 {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if l.last.IsZero() {
		l.req, l.tok = *serverRPS**serverBurst, *serverTPS**serverBurst
	} else {
		dt := now.Sub(l.last).Seconds()
		l.req = min(l.req+dt**serverRPS, *serverRPS**serverBurst)
		l.tok = min(l.tok+dt**serverTPS, *serverTPS**serverBurst)
	}
	l.last = now
	if (*serverRPS > 0 && l.req < 1) || (*serverTPS > 0 && l.tok < tokens) {
		return false
	}
	l.req--
	l.tok -= tokens
	return true
}

type countConn struct {
	net.Conn
	c *counters
}

func (c countConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.c.bytesUp.Add(int64(n))
	return n, err
}

func (c countConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	c.c.bytesDown.Add(int64(n))
	return n, err
}

type countListener struct {
	net.Listener
	c *counters
}

func (l countListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	l.c.conns.Add(1)
	return countConn{conn, l.c}, nil
}

type jevRequest struct {
	Model     string            `json:"model"`
	State     map[string]string `json:"state"`
	Questions map[string]struct {
		Instructions string `json:"instructions"`
	} `json:"questions"`
}

func serveJev(c *counters) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c.requests.Add(1)
		c.firstReq.CompareAndSwap(0, time.Now().UnixNano())
		n := c.inFlight.Add(1)
		defer c.inFlight.Add(-1)
		for {
			m := c.maxInFlight.Load()
			if n <= m || c.maxInFlight.CompareAndSwap(m, n) {
				break
			}
		}
		var body io.Reader = r.Body
		if r.Header.Get("Content-Encoding") == "gzip" {
			zr, err := gzip.NewReader(r.Body)
			if err != nil {
				http.Error(w, err.Error(), 400)
				return
			}
			body = zr
		}
		raw, err := io.ReadAll(body)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		c.bodyUp.Add(int64(len(raw)))
		var req jevRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		inputTokens := 300 + len(raw)/3 // as the usage below reports
		if !limit.admit(float64(inputTokens)) {
			c.throttled.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			io.WriteString(w, `{"detail":{"error_type":"rate_limit_error","message":"Rate limit exceeded."}}`)
			return
		}
		time.Sleep(*latency + time.Duration(len(raw)/1024)*(*perKB))

		ids := make([]string, 0, len(req.Questions))
		for id := range req.Questions {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		var out bytes.Buffer
		out.WriteString(`{"model":"jev-1.13.0","answers":{`)
		for i, id := range ids {
			q := req.Questions[id].Instructions
			// "The `code_3` does X": score the field it names.
			field := "code"
			if a := strings.IndexByte(q, '`'); a >= 0 {
				if b := strings.IndexByte(q[a+1:], '`'); b >= 0 {
					field = q[a+1 : a+1+b]
				}
			}
			h := fnv.New64a()
			io.WriteString(h, req.State["path"])
			io.WriteString(h, req.State[field])
			io.WriteString(h, q[strings.IndexByte(q, ' ')+1:])
			p := float64(h.Sum64()%1000) / 1000
			p = p * p * p // mostly low, a few high
			if i > 0 {
				out.WriteByte(',')
			}
			fmt.Fprintf(&out, `%q:{"type":"noul","noul":%.3f}`, id, p)
		}
		fmt.Fprintf(&out, `},"usage":{"input_tokens":%d,"output_tokens":%d}}`, inputTokens, 10*len(ids))
		w.Header().Set("Content-Type", "application/json")
		w.Write(out.Bytes())
	}
}

// ---- scenarios ----

type scenario struct {
	name   string
	corpus string
	args   []string
	// prep runs before each measured run (e.g. to fill or clear the cache).
	prep func(cacheDir string) []string // args to run first, nil for none
	// warm means the cache is kept from prep; otherwise each run is cold.
	warm bool
	// fresh runs prep into a new cache before every run.
	fresh bool
}

const (
	q1 = "retries a failed request with backoff"
	q2 = "parses command line flags"
	q3 = "reads files from disk"
)

func scenarios() []scenario {
	var ss []scenario
	for _, c := range []string{"S", "M", "L"} {
		c := c
		ss = append(ss,
			scenario{name: c + "/cold-1q", corpus: c, args: []string{q1, "."}},
			scenario{name: c + "/cold-3q", corpus: c, args: []string{q1, "-q", q2, "-q", q3, "."}},
			// A new question where an earlier search cached the chunk layouts:
			// no parsing, but every chunk goes to Jev. Each run gets a fresh
			// copy of the prepared cache so the question stays new.
			scenario{name: c + "/newq", corpus: c, args: []string{"sends a notification to the user", "."}, fresh: true,
				prep: func(string) []string { return []string{q1, "."} }},
			scenario{name: c + "/warm-1q", corpus: c, args: []string{q1, "."}, warm: true,
				prep: func(string) []string { return []string{q1, "."} }},
			scenario{name: c + "/warm-threshold", corpus: c, args: []string{"--threshold", "0.3", q1, "."}, warm: true,
				prep: func(string) []string { return []string{q1, "."} }},
			scenario{name: c + "/refine", corpus: c, args: []string{"--refine", q1, "retries an HTTP call when it fails", "."}, fresh: true,
				prep: func(string) []string { return []string{q1, "."} }},
			scenario{name: c + "/prepass", corpus: c, args: []string{"-s", q3, "."}},
		)
	}
	return ss
}

type result struct {
	Name        string  `json:"name"`
	WallMS      float64 `json:"wall_ms"`
	FirstOutMS  float64 `json:"first_stdout_ms"`
	FirstReqMS  float64 `json:"first_request_ms"`
	CPUMS       float64 `json:"cpu_ms"`
	MaxRSSKB    int64   `json:"max_rss_kb"`
	Requests    int64   `json:"requests"`
	BytesUp     int64   `json:"bytes_up"`
	BodyUp      int64   `json:"body_up"`
	BytesDown   int64   `json:"bytes_down"`
	Conns       int64   `json:"conns"`
	MaxInFlight int64   `json:"max_in_flight"`
	Throttled   int64   `json:"throttled"`
	Exit        int     `json:"exit"`
	StdoutLines int     `json:"stdout_lines"`
	StdoutSHA   string  `json:"stdout_hash"`
}

type firstWrite struct {
	start time.Time
	first time.Duration
	once  sync.Once
	buf   bytes.Buffer
	mu    sync.Mutex
}

func (f *firstWrite) Write(p []byte) (int, error) {
	f.once.Do(func() { f.first = time.Since(f.start) })
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.buf.Write(p)
}

var lastStart time.Time

func runJrep(env []string, dir string, args []string) (result, string, error) {
	return runBin(*jrepBin, env, dir, args)
}

func runBin(bin string, env []string, dir string, args []string) (result, string, error) {
	cmd := exec.Command(bin, args...)
	cmd.Dir = dir
	cmd.Env = env
	var stderr bytes.Buffer
	out := &firstWrite{}
	cmd.Stdout = out
	cmd.Stderr = &stderr
	out.start = time.Now()
	lastStart = out.start
	err := cmd.Run()
	wall := time.Since(out.start)
	var r result
	r.WallMS = ms(wall)
	r.FirstOutMS = ms(out.first)
	if cmd.ProcessState == nil {
		return r, stderr.String(), err
	}
	r.Exit = cmd.ProcessState.ExitCode()
	if ru, ok := cmd.ProcessState.SysUsage().(*syscall.Rusage); ok {
		r.MaxRSSKB = ru.Maxrss
		r.CPUMS = float64(ru.Utime.Nano()+ru.Stime.Nano()) / 1e6
	}
	s := out.buf.String()
	r.StdoutLines = strings.Count(s, "\n")
	h := fnv.New64a()
	io.WriteString(h, s)
	r.StdoutSHA = fmt.Sprintf("%016x", h.Sum64())
	if r.Exit == 2 {
		return r, stderr.String(), fmt.Errorf("jrep exited 2: %s", stderr.String())
	}
	return r, stderr.String(), nil
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

func median(xs []float64) float64 {
	s := slices.Clone(xs)
	slices.Sort(s)
	return s[len(s)/2]
}

func main() {
	flag.Parse()
	if *serveOnly != "" {
		c := &counters{}
		fmt.Printf("fake Jev on http://%s\n", *serveOnly)
		must(http.ListenAndServe(*serveOnly, http.HandlerFunc(serveJev(c))))
	}
	bin, err := filepath.Abs(*jrepBin)
	must(err)
	*jrepBin = bin

	tmp, err := os.MkdirTemp("", "jrep-bench-")
	must(err)
	defer os.RemoveAll(tmp) // also stops any relay jrep started (-daemon)

	c := &counters{}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(err)
	srv := &http.Server{Handler: http.HandlerFunc(serveJev(c))}
	fakeLn, scheme, netEnv := fakeListener(ln, c, tmp)
	go srv.Serve(fakeLn)
	base := scheme + "://" + ln.Addr().String()
	netEnv = append(netEnv, daemonEnv(tmp)...)

	envFor := func(cacheDir string) []string {
		env := []string{
			"HOME=" + os.Getenv("HOME"),
			"PATH=" + os.Getenv("PATH"),
			"TYPESAFE_API_KEY=bench",
			"TYPESAFE_BASE_URL=" + base,
			"JREP_CACHE_DIR=" + cacheDir,
		}
		env = append(env, extraEnv...)
		return append(env, netEnv...)
	}
	fmt.Printf("fake Jev %s  rtt %v  daemon %v\n", base, *rtt, *daemon)

	var results []result
	fmt.Printf("jrep %s  latency %v + %v/KB  runs %d\n\n", bin, *latency, *perKB, *runs)
	fmt.Printf("%-18s %9s %9s %8s %8s %8s %6s %10s %9s %5s %5s %5s\n",
		"scenario", "wall ms", "1st out", "1st req", "cpu ms", "rss MB", "reqs", "up bytes", "down", "conn", "par", "429s")

	// Startup: jrep -h.
	{
		var walls []float64
		var rss int64
		for i := 0; i < max(*runs*4, 10); i++ {
			r, _, err := runJrep(envFor(tmp), tmp, []string{"-h"})
			must(err)
			walls = append(walls, r.WallMS)
			rss = r.MaxRSSKB
		}
		st, _ := os.Stat(bin)
		r := result{Name: "startup(-h)", WallMS: median(walls), MaxRSSKB: rss, BytesUp: st.Size()}
		results = append(results, r)
		fmt.Printf("%-18s %9.1f %9s %8s %8s %8.1f   binary %.1f MB\n", r.Name, r.WallMS, "", "", "", float64(rss)/1024, float64(st.Size())/(1<<20))
	}

	bins := []string{*jrepBin}
	if *compareBin != "" {
		b, err := filepath.Abs(*compareBin)
		must(err)
		bins = append(bins, b)
		fmt.Printf("comparing against %s (runs alternate; ratio = second / first)\n\n", b)
	}
	printRow := func(r result, tag string) {
		fmt.Printf("%-18s %9.1f %9.1f %8.1f %8.1f %8.1f %6d %10d %9d %5d %5d %5d  exit %d out %d %s %s\n",
			r.Name, r.WallMS, r.FirstOutMS, r.FirstReqMS, r.CPUMS, float64(r.MaxRSSKB)/1024, r.Requests, r.BytesUp, r.BytesDown, r.Conns, r.MaxInFlight, r.Throttled, r.Exit, r.StdoutLines, r.StdoutSHA[:8], tag)
	}
	if len(bins) == 2 {
		// Startup of the second binary, alternating with the first.
		var walls [2][]float64
		var rss [2]int64
		for i := 0; i < max(*runs*4, 10); i++ {
			for k, b := range bins {
				r, _, err := runBin(b, envFor(tmp), tmp, []string{"-h"})
				must(err)
				walls[k] = append(walls[k], r.WallMS)
				rss[k] = max(rss[k], r.MaxRSSKB)
			}
		}
		fmt.Printf("startup(-h) A %.1f ms %.1f MB   B %.1f ms %.1f MB   B/A wall %.3f rss %.3f\n\n", median(walls[0]), float64(rss[0])/1024, median(walls[1]), float64(rss[1])/1024, median(walls[1])/median(walls[0]), float64(rss[1])/float64(rss[0]))
	}

	for _, s := range scenarios() {
		if *only != "" && !strings.Contains(s.name, *only) {
			continue
		}
		dir := filepath.Join(*corpora, s.corpus)
		rsPer := make([][]result, len(bins))
		for i := 0; i < *runs; i++ {
			for j := range bins {
				k := (i + j) % len(bins) // alternate which binary goes first
				bin := bins[k]
				cacheDir := filepath.Join(tmp, fmt.Sprintf("cache%d-%s-%d", k, strings.ReplaceAll(s.name, "/", "_"), i))
				if s.fresh {
					_, _, err := runBin(bin, envFor(cacheDir), dir, s.prep(cacheDir))
					must(err)
				}
				if s.warm {
					cacheDir = filepath.Join(tmp, fmt.Sprintf("cache%d-%s", k, strings.ReplaceAll(s.name, "/", "_")))
					if i == 0 && s.prep != nil {
						_, _, err := runBin(bin, envFor(cacheDir), dir, s.prep(cacheDir))
						must(err)
					}
				}
				c.maxInFlight.Store(0)
				c.firstReq.Store(0)
				before := snapshot(c)
				r, stderr, err := runBin(bin, envFor(cacheDir), dir, s.args)
				if err != nil {
					fmt.Fprintf(os.Stderr, "%s: %v\n%s", s.name, err, stderr)
					os.Exit(1)
				}
				after := snapshot(c)
				r.Name = s.name
				r.Requests = after.requests - before.requests
				r.BytesUp = after.bytesUp - before.bytesUp
				r.BodyUp = after.bodyUp - before.bodyUp
				r.BytesDown = after.bytesDown - before.bytesDown
				r.Conns = after.conns - before.conns
				r.MaxInFlight = c.maxInFlight.Swap(0)
				r.Throttled = after.throttled - before.throttled
				if f := c.firstReq.Load(); f != 0 {
					r.FirstReqMS = ms(time.Unix(0, f).Sub(lastStart))
				}
				rsPer[k] = append(rsPer[k], r)
			}
		}
		if len(bins) == 1 {
			r := summarize(rsPer[0])
			results = append(results, r)
			printRow(r, "")
			continue
		}
		a, b := summarize(rsPer[0]), summarize(rsPer[1])
		b.Name = s.name + "~B"
		results = append(results, a, b)
		printRow(a, "A")
		printRow(b, "B")
		same := "same output"
		if a.StdoutSHA != b.StdoutSHA {
			same = "OUTPUT DIFFERS"
		}
		fmt.Printf("%-18s B/A wall %.3f  cpu %.3f  rss %.3f  1st-req %.3f  reqs %d/%d  %s\n", "", b.WallMS/a.WallMS, b.CPUMS/a.CPUMS, float64(b.MaxRSSKB)/float64(a.MaxRSSKB), b.FirstReqMS/max(a.FirstReqMS, 0.001), b.Requests, a.Requests, same)
	}

	if *jsonOut != "" {
		b, _ := json.MarshalIndent(map[string]any{
			"label": *label, "time": time.Now().Format(time.RFC3339),
			"latency_ms": ms(*latency), "perkb_ms": ms(*perKB), "runs": *runs, "results": results,
			"tls": *useTLS, "rtt_ms": ms(*rtt), "daemon": *daemon,
		}, "", "  ")
		must(os.WriteFile(*jsonOut, b, 0o644))
	}
	if *useTLS {
		fmt.Printf("\n%d TLS handshakes in all (prep runs included), on %d connections\n", handshakes.Load(), c.conns.Load())
	}
}

type snap struct{ requests, bytesUp, bodyUp, bytesDown, conns, throttled int64 }

func snapshot(c *counters) snap {
	return snap{c.requests.Load(), c.bytesUp.Load(), c.bodyUp.Load(), c.bytesDown.Load(), c.conns.Load(), c.throttled.Load()}
}

func summarize(rs []result) result {
	var wall, first, req, cpu []float64
	r := rs[0]
	for _, x := range rs {
		wall = append(wall, x.WallMS)
		first = append(first, x.FirstOutMS)
		req = append(req, x.FirstReqMS)
		cpu = append(cpu, x.CPUMS)
		r.MaxRSSKB = max(r.MaxRSSKB, x.MaxRSSKB)
		if x.StdoutSHA != r.StdoutSHA {
			r.StdoutSHA = "VARIES!!"
		}
	}
	r.WallMS, r.FirstOutMS, r.FirstReqMS, r.CPUMS = median(wall), median(first), median(req), median(cpu)
	// With a server rate limit, 429s (and so requests and bytes) vary by run.
	counts := func(f func(result) int64) int64 {
		var xs []float64
		for _, x := range rs {
			xs = append(xs, float64(f(x)))
		}
		return int64(median(xs))
	}
	r.Requests = counts(func(x result) int64 { return x.Requests })
	r.BytesUp = counts(func(x result) int64 { return x.BytesUp })
	r.Throttled = counts(func(x result) int64 { return x.Throttled })
	r.BytesDown = counts(func(x result) int64 { return x.BytesDown })
	r.Conns = counts(func(x result) int64 { return x.Conns })
	return r
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
