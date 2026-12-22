package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/cookiejar"
	"os"
	"time"
)

// Playing in a browser tab, for devices that cannot install Moonlight. Moonlight Web, a
// separate free program, runs in Docker next to Skerry (see "play" in docker-compose.yml).
// It listens on the home network address only and is protected by encryption and a password
// made here, because whoever gets in can control this whole computer.

const (
	playPort = "8443"
	playUser = "me"
)

type play struct {
	On      bool   `json:"on"`
	Address string `json:"address"` // what to open on the other device
	Moved   bool   `json:"moved"`   // this computer has another address now
}

func (m *manager) playState(services string) play {
	at := m.settings().PlayAddress
	p := play{On: services != "" && at != ""}
	if p.On {
		p.Address, p.Moved = "https://"+net.JoinHostPort(at, playPort), homeAddress() != at
	}
	return p
}

func (m *manager) startPlay() error {
	return m.background("Setting up playing in a browser", func(ctx context.Context) error {
		if dockerState(ctx) != "ready" {
			return errors.New("Docker is not running.")
		}
		if gamesState().Sunshine != "running" {
			return errors.New("Sunshine is not running. Open it from the Start menu first.")
		}
		at := homeAddress()
		if at == "" {
			return errors.New("This computer has no home network address. Connect it to your router or Wi-Fi first.")
		}
		if err := m.save(func(c *config) {
			c.PlayAddress = at
			if c.PlayPassword == "" {
				c.PlayPassword = easyPassword()
			}
		}); err != nil {
			return err
		}
		if _, err := m.unpack(); err != nil {
			return fmt.Errorf("Could not write the Skerry files: %w", err)
		}
		trusted, err := m.certificate(at)
		if err != nil {
			return fmt.Errorf("Could not make a certificate: %w", err)
		}
		err = m.preparePlay(ctx, at, trusted)
		if err != nil {
			// Never leave it open in a state that was not checked.
			_ = m.stopPlay(context.WithoutCancel(ctx))
		}
		return err
	})
}

func (m *manager) stopPlay(ctx context.Context) error {
	return m.compose(ctx, "--profile", "play", "rm", "-sf", "play")
}

var errOldAccount = errors.New("Another password is saved in Moonlight Web.")

func (m *manager) preparePlay(ctx context.Context, at string, trusted *x509.CertPool) error {
	for try := 0; ; try++ {
		if err := m.compose(ctx, "--profile", "play", "up", "-d", "--force-recreate", "play"); err != nil {
			return err
		}
		err := m.signInToPlay(ctx, "https://"+net.JoinHostPort(at, playPort), trusted)
		if !errors.Is(err, errOldAccount) || try > 0 {
			return err
		}
		// Somebody else's or a forgotten account. Start clean; only the pairing is lost.
		if err := m.compose(ctx, "--profile", "play", "rm", "-sf", "play"); err != nil {
			return err
		}
		if err := quiet(dockerCommand(ctx, "volume", "rm", "skerry_play-data")).Run(); err != nil {
			return err
		}
	}
}

// signInToPlay makes the account, or checks that ours is the one, and adds this computer.
func (m *manager) signInToPlay(ctx context.Context, base string, trusted *x509.CertPool) error {
	jar, _ := cookiejar.New(nil)
	web := &http.Client{Jar: jar, Timeout: 15 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: trusted}}}
	call := func(method, path string, body any) (int, []byte, error) {
		data, _ := json.Marshal(body)
		r, err := http.NewRequestWithContext(ctx, method, base+path, bytes.NewReader(data))
		if err != nil {
			return 0, nil, err
		}
		r.Header.Set("Content-Type", "application/json")
		answer, err := web.Do(r)
		if err != nil {
			return 0, nil, err
		}
		defer answer.Body.Close()
		text, err := io.ReadAll(io.LimitReader(answer.Body, 1<<20))
		return answer.StatusCode, text, err
	}
	account := map[string]string{"name": playUser, "password": m.settings().PlayPassword}
	code, err := 0, error(nil)
	for i := 0; i < 60; i++ {
		if code, _, err = call("POST", "/api/login", account); err == nil {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	switch {
	case err != nil:
		return errors.New("Moonlight Web started but does not answer. Press “Show details”.")
	case code == http.StatusUnauthorized:
		return errOldAccount
	case code != http.StatusOK:
		return fmt.Errorf("Moonlight Web gave an unexpected answer (%d).", code)
	}
	code, text, err := call("GET", "/api/hosts", nil)
	if err != nil || code != http.StatusOK {
		return errors.New("Moonlight Web did not list your computer.")
	}
	var list struct {
		Hosts []json.RawMessage `json:"hosts"`
	}
	if err := json.NewDecoder(bytes.NewReader(text)).Decode(&list); err != nil { // more lines can follow
		return errors.New("Moonlight Web gave an unexpected answer.")
	}
	if len(list.Hosts) > 0 {
		return nil
	}
	if code, _, err = call("POST", "/api/host", map[string]any{"address": "host.docker.internal", "http_port": nil}); err != nil || code != http.StatusOK {
		return errors.New("Moonlight Web cannot reach Sunshine. Restart Sunshine and try again.")
	}
	return nil
}

// certificate makes a new one for this address on every start and returns it to be trusted here.
func (m *manager) certificate(at string) (*x509.CertPool, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return nil, err
	}
	now := time.Now()
	about := &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: "Skerry on this home network"},
		NotBefore: now.Add(-24 * time.Hour), NotAfter: now.AddDate(1, 0, 0),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses: []net.IP{net.ParseIP(at)},
	}
	der, err := x509.CreateCertificate(rand.Reader, about, about, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	secretDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	// Readable for the program in Docker, which is another user. The folder above is private.
	if err := os.MkdirAll(m.path("app", "play"), 0o755); err != nil {
		return nil, err
	}
	public := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.WriteFile(m.path("app", "play", "cert.pem"), public, 0o644); err != nil {
		return nil, err
	}
	if err := os.WriteFile(m.path("app", "play", "key.pem"), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: secretDER}), 0o644); err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(public)
	return pool, nil
}

// easyPassword is long enough not to be guessed and has no letters that look alike.
func easyPassword() string {
	const letters = "abcdefghjkmnpqrstuvwxyz23456789" // 31
	out := []byte{}
	for i := 0; i < 15; i++ {
		if i > 0 && i%5 == 0 {
			out = append(out, '-')
		}
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(letters))))
		if err != nil {
			panic(err)
		}
		out = append(out, letters[n.Int64()])
	}
	return string(out)
}
