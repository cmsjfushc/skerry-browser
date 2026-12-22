//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

const createNoWindow = 0x08000000

// quiet stops black command windows from flashing up.
func quiet(c *exec.Cmd) *exec.Cmd {
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	return c
}

// openWindow shows the manager in its own window using Edge, which is part of Windows.
func openWindow(url string) error {
	for _, base := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles")} {
		edge := filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe")
		if _, err := os.Stat(edge); base != "" && err == nil {
			return exec.Command(edge, "--app="+url, "--window-size=560,860").Start()
		}
	}
	return openLink(url)
}

func openLink(url string) error {
	return exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
}

func sunshineInstalled() bool {
	_, err := os.Stat(filepath.Join(os.Getenv("ProgramFiles"), "Sunshine", "sunshine.exe"))
	return err == nil
}

// dockerHomes lists where Docker Desktop installs itself: for everybody, or for one person.
func dockerHomes() []string {
	var homes []string
	if base := os.Getenv("ProgramFiles"); base != "" {
		homes = append(homes, filepath.Join(base, "Docker", "Docker"))
	}
	if base := os.Getenv("LOCALAPPDATA"); base != "" {
		homes = append(homes, filepath.Join(base, "Programs", "DockerDesktop"))
	}
	return homes
}

func dockerFolders() []string {
	var folders []string
	for _, home := range dockerHomes() {
		folders = append(folders, filepath.Join(home, "resources", "bin"))
	}
	return folders
}

// startDocker opens Docker Desktop if it is installed.
func startDocker() bool {
	for _, home := range dockerHomes() {
		exe := filepath.Join(home, "Docker Desktop.exe")
		if _, err := os.Stat(exe); err == nil {
			return exec.Command(exe).Start() == nil
		}
	}
	return false
}
