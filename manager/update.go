package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Updates come from the "download" branch of the project on GitHub, which holds the finished
// program and version.json. build.sh fills in the version. Without one, updates are off.
var (
	version    = ""
	updateHead = "https://api.github.com/repos/cmsjfushc/skerry-browser/commits/download"
	updateRaw  = "https://raw.githubusercontent.com/cmsjfushc/skerry-browser/"
)

const (
	program       = "Skerry-Manager.exe"
	checkEvery    = 20 * time.Minute
	largestUpdate = 200 << 20
)

type release struct {
	Version string `json:"version"` // the time it was built, such as 202601311845, so a later one is larger
	SHA256  string `json:"sha256"`
	Notes   string `json:"notes"`
	commit  string
}

var (
	commitID  = regexp.MustCompile(`^[0-9a-f]{40}$`)
	windowKey = regexp.MustCompile(`^[0-9a-f]{48}$`)
	buildID   = regexp.MustCompile(`^[0-9]{12}$`)
)

func fetch(ctx context.Context, address, accept string, limit int64) ([]byte, error) {
	r, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, err
	}
	r.Header.Set("User-Agent", "Skerry-Manager")
	if accept != "" {
		r.Header.Set("Accept", accept)
	}
	res, err := http.DefaultClient.Do(r)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GitHub answered %d", res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err == nil && int64(len(data)) > limit {
		err = errors.New("the file is too large")
	}
	return data, err
}

// newest asks GitHub for the latest version. Everything is then read from that exact commit,
// because GitHub can serve old copies of a branch for some minutes.
func newest(ctx context.Context) (release, error) {
	var found release
	commit, err := fetch(ctx, updateHead, "application/vnd.github.sha", 1000)
	if err != nil {
		return found, err
	}
	found.commit = strings.TrimSpace(string(commit))
	if !commitID.MatchString(found.commit) {
		return found, errors.New("GitHub gave an unexpected answer")
	}
	data, err := fetch(ctx, updateRaw+found.commit+"/version.json", "", 20_000)
	if err != nil {
		return found, err
	}
	if err := json.Unmarshal(data, &found); err != nil || !buildID.MatchString(found.Version) || len(found.SHA256) != 64 {
		return found, errors.New("GitHub gave an unexpected answer")
	}
	return found, nil
}

// checkUpdate looks for a newer version, at most once in a while unless it is asked to.
func (m *manager) checkUpdate(ctx context.Context, now bool) error {
	m.mu.Lock()
	if version == "" || m.checking || (!now && time.Since(m.checked) < checkEvery) {
		m.mu.Unlock()
		return nil
	}
	m.checking = true
	m.mu.Unlock()
	ctx, stop := context.WithTimeout(ctx, 20*time.Second)
	defer stop()
	found, err := newest(ctx)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.checking, m.checked = false, time.Now()
	if err != nil {
		return errors.New("Could not look for updates. Check your internet connection and try again.")
	}
	m.update = nil
	if found.Version > version {
		m.update = &found
	}
	return nil
}

// install downloads the new version, checks it, puts it in place of this program and starts it.
func (m *manager) install() error {
	m.mu.Lock()
	next := m.update
	m.mu.Unlock()
	if next == nil {
		return errors.New("There is no update to install.")
	}
	return m.background("Downloading the update", func(ctx context.Context) error {
		self, err := os.Executable()
		if err != nil {
			return err
		}
		data, err := fetch(ctx, updateRaw+next.commit+"/"+program, "", largestUpdate)
		if err != nil {
			return errors.New("The update could not be downloaded. Nothing was changed. Try again.")
		}
		if err := swap(self, data, next.SHA256); err != nil {
			return err
		}
		m.mu.Lock()
		m.next = self
		m.mu.Unlock()
		m.setJob("Installing the update")
		time.Sleep(time.Second) // lets the window show it
		m.finish()
		return nil
	})
}

// swap puts the new program where the old one is. Windows does not allow a running program to be
// overwritten, but it may be renamed. The old one is put back if anything goes wrong.
func swap(self string, data []byte, sum string) error {
	got := sha256.Sum256(data)
	if subtle.ConstantTimeCompare([]byte(hex.EncodeToString(got[:])), []byte(strings.ToLower(sum))) != 1 {
		return errors.New("The download was damaged, so it was not used. Nothing was changed. Try again.")
	}
	fresh, old := self+".new", self+".old"
	if err := os.WriteFile(fresh, data, 0o755); err != nil {
		os.Remove(fresh)
		return errors.New("Skerry Manager cannot change files in its folder. Move it to your Desktop, open it there and try again.")
	}
	os.Remove(old)
	if err := os.Rename(self, old); err != nil {
		os.Remove(fresh)
		return errors.New("The old version could not be replaced. Nothing was changed.")
	}
	if err := os.Rename(fresh, self); err != nil {
		os.Rename(old, self)
		os.Remove(fresh)
		return errors.New("An antivirus may have stopped the update. The old version was kept.")
	}
	return nil
}

// The new program takes over the address and key of the open window, so no second window appears.
const takeOver = "SKERRY_MANAGER_WINDOW"

// reopen returns the address of the window that the old program left open, if there is one.
func (m *manager) reopen() (net.Listener, bool) {
	host, key, ok := strings.Cut(os.Getenv(takeOver), " ")
	os.Unsetenv(takeOver)
	if !ok || !strings.HasPrefix(host, "127.0.0.1:") || !windowKey.MatchString(key) {
		return nil, false
	}
	for range 40 { // the old program may still be closing
		if listener, err := net.Listen("tcp", host); err == nil {
			m.key = key
			return listener, true
		}
		time.Sleep(250 * time.Millisecond)
	}
	return nil, false
}

func (m *manager) handOver(program, host string) error {
	c := exec.Command(program, "-dir", m.dir)
	c.Dir = filepath.Dir(program)
	c.Env = append(os.Environ(), takeOver+"="+host+" "+m.key)
	return c.Start()
}

// afterUpdate removes the old program and brings a running Skerry up to date as well.
func (m *manager) afterUpdate() {
	if self, err := os.Executable(); err == nil {
		for range 20 {
			if err := os.Remove(self + ".old"); err == nil || os.IsNotExist(err) {
				break
			}
			time.Sleep(500 * time.Millisecond) // the old program is still closing
		}
	}
}

func (m *manager) updateSkerry() {
	ctx, stop := context.WithTimeout(context.Background(), 30*time.Second)
	defer stop()
	if m.settings().Mode != "local" || dockerState(ctx) != "ready" || m.composeOutput(ctx, "ps", "-q", "--status", "running", "skerry") == "" {
		return // it is brought up to date the next time it starts
	}
	_ = m.act("restart")
}
