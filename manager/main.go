// Skerry Manager: shows whether Skerry is up, whether everything works and who is on,
// and starts or stops it. It can look after a Skerry on this computer (through Docker)
// or watch one somewhere else, such as a codespace.
//
// The window is a small web page served to this computer only. Every request needs a
// secret made fresh at each start, so other programs and websites cannot use it.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed ui.html
var page []byte

// The complete Skerry project, copied here by build.sh, so this one file can set it up.
//
//go:embed all:bundle
var bundle embed.FS

const localURL = "http://127.0.0.1:8080"

type config struct {
	Mode  string `json:"mode"` // "local", "remote" or "" before the first choice
	URL   string `json:"url"`
	Token string `json:"token"`
	// LocalToken belongs to the Skerry on this computer.
	LocalToken string `json:"localToken"`
}

type manager struct {
	dir string
	key string

	mu   sync.Mutex
	conf config
	job  string            // what is happening now, such as "Starting"
	last string            // the last problem, in words
	home string            // the address of this window
	jump map[string]string // see shortcut
	log  bytes.Buffer

	finish   func()    // closes the program
	update   *release  // a newer version, if there is one
	checked  time.Time // when GitHub was last asked
	checking bool
	next     string // the program to start after this one closes
}

func main() {
	noWindow := flag.Bool("no-window", false, "print the address instead of opening a window")
	dir := flag.String("dir", "", "folder for settings")
	flag.Parse()
	if err := run(*dir, *noWindow); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(dir string, noWindow bool) error {
	if dir == "" {
		base, err := os.UserConfigDir()
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			base, err = local, nil
		}
		if err != nil {
			return err
		}
		dir = filepath.Join(base, "Skerry")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	m := &manager{dir: dir, key: secret()}
	if data, err := os.ReadFile(m.path("manager.json")); err == nil {
		if json.Unmarshal(data, &m.conf) == nil && bytes.Contains(data, []byte(`"claudeKey"`)) {
			_ = m.save(func(*config) {}) // an earlier version could keep an API key here
		}
	}

	listener, reopened := m.reopen()
	if listener == nil {
		var err error
		if listener, err = net.Listen("tcp", "127.0.0.1:0"); err != nil {
			return err
		}
	}
	m.home = "http://" + listener.Addr().String()
	address := m.home + "/#" + m.key
	finished := make(chan struct{})
	m.finish = sync.OnceFunc(func() { close(finished) })
	server := &http.Server{Handler: m.routes(listener.Addr().String(), noWindow)}
	go func() { <-finished; server.Close() }()
	go m.afterUpdate()
	if reopened {
		go m.updateSkerry()
	} else if noWindow {
		fmt.Println(address)
	} else if err := openWindow(address, m.shortcut(address)); err != nil {
		return err
	}
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	m.mu.Lock()
	next := m.next
	m.mu.Unlock()
	if next != "" {
		return m.handOver(next, listener.Addr().String())
	}
	return nil
}

func secret() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// shortcut gives an address without a "#" that leads to the given one. Windows can lose the
// part after the "#" when it opens a link, and that is where the token is. It works once, for
// a minute.
func (m *manager) shortcut(to string) string {
	code := secret()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.jump == nil {
		m.jump = map[string]string{}
	}
	m.jump[code] = to
	time.AfterFunc(time.Minute, func() { m.follow(code) })
	return m.home + "/open/" + code
}

func (m *manager) follow(code string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	to := m.jump[code]
	delete(m.jump, code)
	return to
}

func (m *manager) path(parts ...string) string {
	return filepath.Join(append([]string{m.dir}, parts...)...)
}

func (m *manager) settings() config { m.mu.Lock(); defer m.mu.Unlock(); return m.conf }

func (m *manager) save(change func(*config)) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	change(&m.conf)
	data, _ := json.MarshalIndent(m.conf, "", "  ")
	return os.WriteFile(m.path("manager.json"), data, 0o600)
}

// ---------------------------------------------------------------- the window

func (m *manager) routes(host string, stay bool) http.Handler {
	mux := http.NewServeMux()
	var windows atomic.Int32
	closeIfUnused := func(after time.Duration) {
		time.AfterFunc(after, func() {
			if windows.Load() == 0 && !stay {
				m.finish()
			}
		})
	}
	closeIfUnused(2 * time.Minute) // the window never opened

	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'")
		w.Write(page)
	})
	mux.HandleFunc("GET /open/{code}", func(w http.ResponseWriter, r *http.Request) {
		to := m.follow(r.PathValue("code"))
		if to == "" {
			http.Error(w, "This link was already used. Press Open Skerry again.", http.StatusGone)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Location", to)
		w.WriteHeader(http.StatusSeeOther)
	})
	// The page keeps this request open. When the window closes, the program ends.
	// Skerry itself keeps running.
	mux.HandleFunc("GET /alive", m.guarded(func(w http.ResponseWriter, r *http.Request) {
		windows.Add(1)
		w.Write([]byte("ok"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		windows.Add(-1)
		closeIfUnused(4 * time.Second)
	}))
	mux.HandleFunc("GET /state", m.guarded(func(w http.ResponseWriter, r *http.Request) { reply(w, m.state(r.Context()), nil) }))
	mux.HandleFunc("GET /log", m.guarded(func(w http.ResponseWriter, r *http.Request) {
		reply(w, map[string]string{"text": m.readLog(r.Context())}, nil)
	}))
	mux.HandleFunc("POST /do/{action}", m.guarded(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			URL, Token, Name, Person, Mode string
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 50_000)).Decode(&in); err != nil {
			reply(w, nil, errors.New("Bad request"))
			return
		}
		var out any = map[string]bool{"ok": true}
		var err error
		c := m.settings()
		switch r.PathValue("action") {
		case "mode":
			if in.Mode != "local" && in.Mode != "" {
				err = errors.New("Bad request")
				break
			}
			err = m.save(func(c *config) { c.Mode = in.Mode })
		case "remote":
			err = m.useRemote(r.Context(), in.URL, in.Token)
		case "start", "stop", "restart":
			err = m.act(r.PathValue("action"))
		case "check-update":
			if err = m.checkUpdate(r.Context(), true); err == nil {
				m.mu.Lock()
				out = map[string]bool{"found": m.update != nil}
				m.mu.Unlock()
			}
		case "update":
			err = m.install()
		case "new-token":
			err = m.newToken()
		case "share":
			err = m.start(true)
		case "unshare":
			err = m.background("Turning sharing off", func(ctx context.Context) error { return m.compose(ctx, "--profile", "share", "rm", "-sf", "share") })
		case "docker":
			if !startDocker() {
				err = openLink("https://www.docker.com/products/docker-desktop/")
			}
		case "codespaces":
			err = openLink("https://github.com/codespaces")
		case "open":
			base, token := m.target(c)
			err = openLink(m.shortcut(base + "/#token=" + url.QueryEscape(token)))
		case "token":
			_, token := m.target(c)
			out = map[string]string{"token": token}
		case "invite":
			var made struct{ Name, Token string }
			if err = m.engine(r.Context(), "POST", "invite", map[string]string{"name": in.Name}, &made); err == nil {
				base, _ := m.target(c)
				if c.Mode == "local" {
					if public := m.publicAddress(r.Context()); public != "" {
						base = public
					}
				}
				out = map[string]string{"name": made.Name, "link": base + "/#token=" + url.QueryEscape(made.Token)}
			}
		case "uninvite":
			err = m.engine(r.Context(), "POST", "uninvite", map[string]string{"person": in.Person}, nil)
		default:
			err = errors.New("Unknown action")
		}
		reply(w, out, err)
	}))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host { // stops other websites from reaching in through a fake name
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		mux.ServeHTTP(w, r)
	})
}

func (m *manager) guarded(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Key")), []byte(m.key)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

func reply(w http.ResponseWriter, value any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		value = map[string]string{"error": err.Error()}
	}
	json.NewEncoder(w).Encode(value)
}

// ---------------------------------------------------------------- what is going on

type check struct {
	Name string `json:"name"`
	OK   bool   `json:"ok"`
	Text string `json:"text"`
}

type state struct {
	Mode    string          `json:"mode"`
	Address string          `json:"address"`
	Status  string          `json:"status"` // up, down, busy or problem
	Text    string          `json:"text"`
	Job     string          `json:"job"`
	Problem string          `json:"problem"`
	Checks  []check         `json:"checks"`
	Docker  string          `json:"docker"` // ready, stopped or missing
	Public  string          `json:"public"`
	Sharing bool            `json:"sharing"`
	Engine  json.RawMessage `json:"engine,omitempty"`
	Version string          `json:"version"`
	Update  *release        `json:"update"`
}

func (m *manager) state(parent context.Context) state {
	ctx, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	c := m.settings()
	m.mu.Lock()
	s := state{Mode: c.Mode, Job: m.job, Problem: m.last, Status: "down", Text: "Skerry is off", Checks: []check{},
		Version: version, Update: m.update}
	m.mu.Unlock()
	go m.checkUpdate(context.Background(), false)
	if c.Mode == "" {
		return s
	}
	s.Address, _ = m.target(c)
	containerUp := true
	if c.Mode == "local" {
		s.Docker = dockerState(ctx)
		s.Checks = append(s.Checks, check{"Docker", s.Docker == "ready", map[string]string{
			"ready": "Running", "stopped": "Installed, but not running", "missing": "Not installed"}[s.Docker]})
		containerUp = false
		if s.Docker == "ready" {
			running := " " + strings.Join(strings.Fields(m.composeOutput(ctx, "--profile", "share", "ps", "--services", "--status", "running")), " ") + " "
			containerUp = strings.Contains(running, " skerry ")
			s.Sharing = strings.Contains(running, " share ")
			m.removeOldStreaming(ctx)
			if s.Sharing {
				s.Public = m.publicAddress(ctx)
			}
		}
		s.Checks = append(s.Checks, check{"Skerry program", containerUp, pick(containerUp, "Running", "Not running")})
	}
	if containerUp {
		began := time.Now()
		var engine json.RawMessage
		err := m.engine(ctx, "GET", "status", nil, &engine)
		reach := err == nil || errors.Is(err, errToken)
		s.Checks = append(s.Checks,
			check{"Browser engine", reach, pick(reach, fmt.Sprintf("Answering (%d ms)", time.Since(began).Milliseconds()), words(err))},
			check{"Access token", err == nil, pick(err == nil, "Accepted", pick(reach, "Refused", "Not checked yet"))})
		if err == nil {
			s.Status, s.Text, s.Engine = "up", "Skerry is up", engine
		} else if c.Mode == "local" || errors.Is(err, errToken) {
			s.Status, s.Text = "problem", "Skerry has a problem"
		} else {
			s.Text = "Skerry is not reachable"
		}
	}
	if s.Job != "" {
		s.Status, s.Text = "busy", s.Job+"…"
	}
	return s
}

func pick(yes bool, a, b string) string {
	if yes {
		return a
	}
	return b
}

func words(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// ---------------------------------------------------------------- talking to the engine

var (
	errToken = errors.New("The access token was refused.")
	client   = &http.Client{
		Timeout: 10 * time.Second,
		// A private codespace answers with a sign-in page. Do not follow it, and never
		// send the token anywhere except the address that was typed.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
)

func (m *manager) target(c config) (string, string) {
	if c.Mode == "local" {
		return localURL, c.LocalToken
	}
	return c.URL, c.Token
}

func (m *manager) engine(ctx context.Context, method, action string, in, out any) error {
	base, token := m.target(m.settings())
	return callEngine(ctx, base, token, method, action, in, out)
}

func callEngine(ctx context.Context, base, token, method, action string, in, out any) error {
	var body io.Reader
	if in != nil {
		data, _ := json.Marshal(in)
		body = bytes.NewReader(data)
	}
	request, err := http.NewRequestWithContext(ctx, method, base+"/api/admin/"+action, body)
	if err != nil {
		return errors.New("The address is not valid.")
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := client.Do(request)
	if err != nil {
		return errors.New("No answer. It is off, or the address is wrong.")
	}
	defer response.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	isEngine := strings.HasPrefix(response.Header.Get("Content-Type"), "application/json") && json.Valid(data)
	host := request.URL.Hostname()
	switch {
	case isEngine && response.StatusCode == http.StatusOK:
		if out != nil {
			return json.Unmarshal(data, out)
		}
		return nil
	case isEngine && response.StatusCode == http.StatusUnauthorized:
		return errToken
	case isEngine && response.StatusCode == http.StatusBadRequest:
		var problem struct{ Error string }
		_ = json.Unmarshal(data, &problem)
		return errors.New(problem.Error)
	case strings.HasSuffix(host, ".app.github.dev"):
		return errors.New("The codespace is stopped, or port 8080 is not Public.")
	case isEngine || response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusOK:
		return errors.New("This Skerry is too old for the manager. Update it first.")
	}
	return fmt.Errorf("Unexpected answer (%d).", response.StatusCode)
}

func (m *manager) useRemote(ctx context.Context, address, token string) error {
	address = strings.TrimSpace(address)
	if !strings.Contains(address, "://") {
		address = "https://" + address
	}
	u, err := url.Parse(address)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return errors.New("That address is not valid.")
	}
	if values, err := url.ParseQuery(u.Fragment); err == nil && values.Get("token") != "" {
		token = values.Get("token") // a whole Skerry link was pasted
	}
	if token = strings.TrimSpace(token); token == "" {
		return errors.New("Enter the access token too.")
	}
	if ip := net.ParseIP(u.Hostname()); u.Scheme == "http" && u.Hostname() != "localhost" && (ip == nil || !(ip.IsLoopback() || ip.IsPrivate())) {
		return errors.New("Use an https address, so the token is not sent in the open.")
	}
	base := u.Scheme + "://" + u.Host
	if err := callEngine(ctx, base, token, "GET", "status", nil, nil); errors.Is(err, errToken) {
		return errToken
	}
	return m.save(func(c *config) { c.Mode, c.URL, c.Token = "remote", base, token })
}

// ---------------------------------------------------------------- Skerry on this computer

func dockerState(ctx context.Context) string {
	if !findDocker(dockerFolders()) {
		return "missing"
	}
	if quiet(exec.CommandContext(ctx, "docker", "version", "--format", "{{.Server.Version}}")).Run() != nil {
		return "stopped"
	}
	return "ready"
}

// findDocker also looks in Docker's own folders: right after it is installed, programs do not
// know about it until Windows restarts. The folder is added to this program's search path,
// because Docker needs its other programs from there too.
func findDocker(folders []string) bool {
	if _, err := exec.LookPath("docker"); err == nil {
		return true
	}
	for _, folder := range folders {
		if _, err := exec.LookPath(filepath.Join(folder, "docker")); err == nil {
			os.Setenv("PATH", os.Getenv("PATH")+string(os.PathListSeparator)+folder)
			return true
		}
	}
	return false
}

// removeOldStreaming takes away what an earlier version could set up: a page that showed this
// computer's screen on the home network. Its folder is deleted last, so this repeats until it
// worked, and does nothing on computers that never had it.
func (m *manager) removeOldStreaming(ctx context.Context) {
	folder := m.path("app", "play")
	if _, err := os.Stat(folder); err != nil {
		return
	}
	const container = "skerry-play-1"
	run := func(args ...string) string {
		out, err := quiet(exec.CommandContext(ctx, "docker", args...)).Output()
		return pick(err == nil, strings.TrimSpace(string(out)), "?")
	}
	run("rm", "-f", container)
	run("volume", "rm", "skerry_play-data")
	run("network", "rm", "skerry_play")
	if run("ps", "-aq", "--filter", "name="+container) == "" && m.save(func(*config) {}) == nil { // saving forgets its password
		os.Remove(filepath.Join(folder, "cert.pem"))
		os.Remove(filepath.Join(folder, "key.pem"))
		os.Remove(folder)
	}
}

func (m *manager) composeCommand(ctx context.Context, args ...string) *exec.Cmd {
	c := quiet(exec.CommandContext(ctx, "docker", append([]string{"compose", "-p", "skerry", "--ansi", "never"}, args...)...))
	c.Dir = m.path("app")
	return c
}

func (m *manager) composeOutput(ctx context.Context, args ...string) string {
	if _, err := os.Stat(m.path("app")); err != nil {
		return ""
	}
	out, _ := m.composeCommand(ctx, args...).Output()
	return string(out)
}

func (m *manager) compose(ctx context.Context, args ...string) error {
	c := m.composeCommand(ctx, args...)
	c.Stdout, c.Stderr = logWriter{m}, logWriter{m}
	if err := c.Run(); err != nil {
		m.mu.Lock()
		text := m.log.String()
		m.mu.Unlock()
		switch {
		case strings.Contains(text, "port is already allocated") || strings.Contains(text, "address already in use") || strings.Contains(text, "ports are not available"):
			return errors.New("Another program is already using port 8080. Close it and try again.")
		case strings.Contains(text, "no space left"):
			return errors.New("The disk is full.")
		}
		return errors.New("Docker reported a problem. Press “Show details” to see it.")
	}
	return nil
}

type logWriter struct{ m *manager }

func (w logWriter) Write(p []byte) (int, error) {
	w.m.mu.Lock()
	defer w.m.mu.Unlock()
	if w.m.log.Len() > 200_000 {
		w.m.log.Next(100_000)
	}
	return w.m.log.Write(p)
}

// background runs one job at a time, so that two buttons cannot fight each other.
func (m *manager) background(name string, work func(context.Context) error) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.job != "" {
		return errors.New("Please wait: " + m.job + ".")
	}
	m.job, m.last = name, ""
	m.log.Reset()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Minute)
		defer cancel()
		err := work(ctx)
		m.mu.Lock()
		defer m.mu.Unlock()
		m.job, m.last = "", words(err)
	}()
	return nil
}

func (m *manager) act(name string) error {
	switch name {
	case "start":
		return m.start(false)
	case "stop":
		return m.background("Stopping", func(ctx context.Context) error {
			return m.compose(ctx, "--profile", "share", "stop", "skerry", "share")
		})
	case "restart":
		// A newer manager brings a newer Skerry, which "docker compose restart" would not use.
		if version, err := m.unpack(); err == nil {
			if built, _ := os.ReadFile(m.path("built")); string(built) != version {
				return m.start(false)
			}
		}
		return m.background("Restarting", func(ctx context.Context) error { return m.compose(ctx, "restart", "skerry") })
	}
	return errors.New("Unknown action")
}

// newToken replaces the access token of the Skerry on this computer and restarts it.
func (m *manager) newToken() error {
	m.mu.Lock()
	job, mode := m.job, m.conf.Mode
	m.mu.Unlock()
	if job != "" {
		return errors.New("Please wait: " + job + ".")
	}
	if mode != "local" {
		return errors.New("Open that Skerry and use Settings, Access token.")
	}
	if err := m.save(func(c *config) { c.LocalToken = secret() }); err != nil {
		return err
	}
	return m.start(false)
}

func (m *manager) setJob(name string) { m.mu.Lock(); m.job = name; m.mu.Unlock() }

func (m *manager) start(share bool) error {
	if m.settings().LocalToken == "" {
		if err := m.save(func(c *config) { c.LocalToken = secret() }); err != nil {
			return err
		}
	}
	return m.background(pick(share, "Turning sharing on", "Starting Skerry"), func(ctx context.Context) error {
		if state := dockerState(ctx); state != "ready" {
			return errors.New(pick(state == "missing", "Docker is not installed.", "Docker is not running."))
		}
		version, err := m.unpack()
		if err != nil {
			return fmt.Errorf("Could not write the Skerry files: %w", err)
		}
		args := []string{"up", "-d"}
		if share {
			args = []string{"--profile", "share", "up", "-d"}
		}
		built, _ := os.ReadFile(m.path("built"))
		if string(built) != version {
			m.setJob("Setting up Skerry. The first time takes several minutes")
			args = append(args, "--build")
		}
		if err := m.compose(ctx, args...); err != nil {
			return err
		}
		if err := os.WriteFile(m.path("built"), []byte(version), 0o600); err != nil {
			return err
		}
		m.setJob("Almost ready")
		for i := 0; i < 40; i++ {
			if m.engine(ctx, "GET", "status", nil, nil) == nil {
				return nil
			}
			time.Sleep(time.Second)
		}
		return errors.New("Skerry started but does not answer. Press “Show details”.")
	})
}

// unpack writes the Skerry project and its settings. It returns a fingerprint of the project.
func (m *manager) unpack() (string, error) {
	hash := sha256.New()
	files, _ := fs.Sub(bundle, "bundle")
	err := fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		fmt.Fprintf(hash, "%s %d\n", name, len(data))
		hash.Write(data)
		target := m.path("app", filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return err
		}
		return os.WriteFile(target, data, 0o644)
	})
	if err != nil {
		return "", err
	}
	env := "ACCESS_TOKEN=" + m.settings().LocalToken + "\n"
	return hex.EncodeToString(hash.Sum(nil)), os.WriteFile(m.path("app", ".env"), []byte(env), 0o600)
}

var linkToken = regexp.MustCompile(`token=[A-Za-z0-9_-]+`)

var tunnel = regexp.MustCompile(`https://[a-z0-9-]+\.trycloudflare\.com`)

func (m *manager) publicAddress(ctx context.Context) string {
	found := tunnel.FindAllString(m.composeOutput(ctx, "--profile", "share", "logs", "--no-log-prefix", "share"), -1)
	if len(found) == 0 {
		return ""
	}
	return found[len(found)-1]
}

func (m *manager) readLog(ctx context.Context) string {
	m.mu.Lock()
	text := m.log.String()
	m.mu.Unlock()
	if m.settings().Mode == "local" && dockerState(ctx) == "ready" {
		text += "\n--- Skerry ---\n" + m.composeOutput(ctx, "logs", "--no-log-prefix", "--tail", "60", "skerry")
	}
	c := m.settings()
	for _, token := range []string{c.LocalToken, c.Token} {
		if token != "" {
			text = strings.ReplaceAll(text, token, "(token hidden)")
		}
	}
	text = linkToken.ReplaceAllString(text, "token=(token hidden)")
	text = tunnel.ReplaceAllString(text, "(public address hidden)")
	if len(text) > 30_000 {
		text = text[len(text)-30_000:]
	}
	return strings.TrimSpace(text)
}
