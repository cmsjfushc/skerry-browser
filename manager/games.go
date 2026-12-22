package main

import (
	"net"
	"time"
)

// Playing a game that runs on this computer from another device. Sunshine, a separate free
// program, sends the picture and sound; Moonlight shows them on the other device. The
// manager only looks whether Sunshine is there and explains the steps.

const (
	sunshinePage     = "https://localhost:47990"
	sunshineDownload = "https://github.com/LizardByte/Sunshine/releases/latest"
	moonlightPage    = "https://moonlight-stream.org"
)

type games struct {
	Sunshine string `json:"sunshine"` // missing, stopped or running
	Address  string `json:"address"`  // this computer on the home network
	Play     play   `json:"play"`
}

func gamesState() games {
	g := games{Sunshine: "missing", Address: homeAddress()}
	if c, err := net.DialTimeout("tcp", "127.0.0.1:47990", 300*time.Millisecond); err == nil {
		c.Close()
		g.Sunshine = "running"
	} else if sunshineInstalled() {
		g.Sunshine = "stopped"
	}
	return g
}

// homeAddress finds the address other devices at home can use. Nothing is sent: this only
// asks the system which of its addresses it would use to reach the internet.
func homeAddress() string {
	c, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return ""
	}
	defer c.Close()
	if a, ok := c.LocalAddr().(*net.UDPAddr); ok && a.IP.IsPrivate() {
		return a.IP.String()
	}
	return ""
}
