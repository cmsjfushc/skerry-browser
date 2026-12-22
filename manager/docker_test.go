package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestFindDocker(t *testing.T) {
	empty, bin := t.TempDir(), t.TempDir()
	t.Setenv("PATH", empty)
	if findDocker([]string{empty}) {
		t.Fatal("found a Docker that is not there")
	}
	for _, name := range []string{"docker", "docker.exe"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if !findDocker([]string{empty, bin}) {
		t.Fatal("did not look in Docker's own folder")
	}
	if _, err := exec.LookPath("docker"); err != nil {
		t.Fatal("the folder was not added to the search path")
	}
}
