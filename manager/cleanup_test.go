package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRemoveOldStreaming(t *testing.T) {
	bin, dir := t.TempDir(), t.TempDir()
	calls := filepath.Join(bin, "calls")
	fake := func(ps string) {
		script := "#!/bin/sh\necho \"$*\" >> " + calls + "\n[ \"$1\" = ps ] && echo \"" + ps + "\"\nexit 0\n"
		if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	m := &manager{dir: dir}
	folder := m.path("app", "play")
	fake("")
	m.removeOldStreaming(context.Background())
	if _, err := os.Stat(calls); err == nil {
		t.Fatal("ran without anything to remove")
	}
	os.MkdirAll(folder, 0o755)
	os.WriteFile(filepath.Join(folder, "key.pem"), []byte("x"), 0o644)
	os.WriteFile(m.path("manager.json"), []byte(`{"mode":"local","playPassword":"old"}`), 0o600)
	fake("abc123") // still there, so it has to try again later
	m.removeOldStreaming(context.Background())
	if _, err := os.Stat(folder); err != nil {
		t.Fatal("stopped trying too early")
	}
	fake("")
	m.removeOldStreaming(context.Background())
	if _, err := os.Stat(folder); err == nil {
		t.Fatal("the certificate is still there")
	}
	saved, _ := os.ReadFile(m.path("manager.json"))
	if strings.Contains(string(saved), "playPassword") {
		t.Fatal("the password is still saved")
	}
	if done, _ := os.ReadFile(calls); !strings.Contains(string(done), "rm -f skerry-play-1") {
		t.Fatal("did not remove the container")
	}
}
