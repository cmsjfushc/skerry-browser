package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sum(data string) string { s := sha256.Sum256([]byte(data)); return hex.EncodeToString(s[:]) }

func TestSwap(t *testing.T) {
	self := filepath.Join(t.TempDir(), program)
	os.WriteFile(self, []byte("old"), 0o755)
	read := func(name string) string { b, _ := os.ReadFile(name); return string(b) }
	if err := swap(self, []byte("damaged"), sum("new")); err == nil || read(self) != "old" {
		t.Fatal("a damaged download was used", err)
	}
	if err := swap(self, []byte("new"), sum("new")); err != nil || read(self) != "new" || read(self+".old") != "old" {
		t.Fatal("not replaced", err)
	}
	if err := swap(self, []byte("newer"), sum("newer")); err != nil || read(self) != "newer" {
		t.Fatal("a second update failed", err)
	}
	if _, err := os.Stat(self + ".new"); err == nil {
		t.Fatal("left a file behind")
	}
}

func TestCheckUpdate(t *testing.T) {
	commit, answer, asked := strings.Repeat("ab", 20), "", 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/head":
			asked++
			fmt.Fprint(w, commit)
		case "/raw/" + commit + "/version.json":
			fmt.Fprint(w, answer)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	defer func(a, b, c string) { version, updateHead, updateRaw = a, b, c }(version, updateHead, updateRaw)
	version, updateHead, updateRaw = "202601010000", server.URL+"/head", server.URL+"/raw/"
	say := func(v string) string { return fmt.Sprintf(`{"version":%q,"sha256":%q,"notes":"n"}`, v, sum("x")) }
	for _, c := range []struct {
		answer    string
		found, ok bool
	}{{say("202601010001"), true, true}, {say("202601010000"), false, true}, {say("202512312359"), false, true}, {say("9"), false, false}, {"<html>", false, false}} {
		m := &manager{}
		answer = c.answer
		err := m.checkUpdate(context.Background(), true)
		if (err == nil) != c.ok || (m.update != nil) != c.found {
			t.Errorf("%s: %v %v", c.answer, err, m.update)
		}
	}
	m := &manager{checked: time.Now()}
	before := asked
	m.checkUpdate(context.Background(), false)
	if asked != before {
		t.Error("asked GitHub again too soon")
	}
	if (&manager{}).install() == nil {
		t.Error("installed nothing")
	}
}

func TestReopen(t *testing.T) {
	for _, bad := range []string{"", "127.0.0.1:1", "0.0.0.0:0 " + strings.Repeat("a", 48), "127.0.0.1:0 short"} {
		t.Setenv(takeOver, bad)
		if l, ok := (&manager{}).reopen(); ok || l != nil {
			t.Error("accepted", bad)
		}
	}
	key := strings.Repeat("a", 48)
	t.Setenv(takeOver, "127.0.0.1:0 "+key)
	m := &manager{}
	l, ok := m.reopen()
	if !ok || m.key != key || os.Getenv(takeOver) != "" {
		t.Fatal("did not take over")
	}
	l.Close()
}
