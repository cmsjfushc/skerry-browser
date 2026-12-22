//go:build !windows

package main

import (
	"os/exec"
	"runtime"
)

func quiet(c *exec.Cmd) *exec.Cmd { return c }

func openWindow(_, plain string) error { return openLink(plain) }

func openLink(url string) error {
	if runtime.GOOS == "darwin" {
		return exec.Command("open", url).Start()
	}
	return exec.Command("xdg-open", url).Start()
}

func startDocker() bool { return false }

func dockerFolders() []string { return nil }
