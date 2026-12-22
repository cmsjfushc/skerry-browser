//go:build !windows

package main

import (
	"os/exec"
	"runtime"
)

func quiet(c *exec.Cmd) *exec.Cmd { return c }

func openWindow(url string) error { return openLink(url) }

func openLink(url string) error {
	if runtime.GOOS == "darwin" {
		return exec.Command("open", url).Start()
	}
	return exec.Command("xdg-open", url).Start()
}

func sunshineInstalled() bool {
	_, err := exec.LookPath("sunshine")
	return err == nil
}

func startDocker() bool { return false }

func dockerFolders() []string { return nil }
