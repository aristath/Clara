package auth

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSessionsKeepExistingSigningAndCookiePrecedence(t *testing.T) {
	o := NewOwner(t.TempDir(), "user-1")
	defer o.Close()
	cookies, err := o.SessionCookies("user-1", 1000)
	if err != nil {
		t.Fatal(err)
	}
	header := strings.Split(cookies[0], ";")[0] + "; " + strings.Split(cookies[1], ";")[0]
	if user := o.BrowserUser(header, 1001); user != "user-1" {
		t.Fatal("issued session rejected", user)
	}
	// Profile selection cookies cannot change a signed identity.
	if user := o.BrowserUser(header+"; clara_user=user-2", 1001); user != "user-1" {
		t.Fatal("selection cookie changed identity", user)
	}
	if user := o.BrowserUser(header+"; __Host-clara_device=invalid", 1001); user != "" {
		t.Fatal("invalid device fell back to browser identity", user)
	}
	if user := o.BrowserUser(header, 1000+SessionSeconds*1000); user != "" {
		t.Fatal("expired session accepted", user)
	}
	restarted := NewOwner(o.root, "user-1")
	defer restarted.Close()
	if user := restarted.BrowserUser(header, 1001); user != "user-1" {
		t.Fatal("saved signing identity lost on owner restart", user)
	}
	authPath := filepath.Join(o.root, "shared/auth.json")
	before, _ := os.ReadFile(authPath)
	if err := os.WriteFile(authPath, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if user := o.BrowserUser(header, 1001); user != "" {
		t.Fatal("damaged auth accepted")
	}
	data, _ := os.ReadFile(authPath)
	if string(data) != "damaged" {
		t.Fatal("damaged credential bootstrapped")
	}
	if err := os.WriteFile(authPath, before, 0600); err != nil {
		t.Fatal(err)
	}
	if user := o.BrowserUser(header, 1001); user != "user-1" {
		t.Fatal("repaired signing identity did not recover", user)
	}
}
func TestCookieParsingMatchesPredecessor(t *testing.T) {
	values := CookieValues("clara_auth=first; clara_auth=last%2Bvalue; broken=%zz; raw+name=literal+plus; invalid=%FF; unicode=%CE%B1")
	if values[AuthCookie] != "last+value" || values["broken"] != "%zz" || values["raw+name"] != "literal+plus" || values["invalid"] != "%FF" || values["unicode"] != "α" {
		t.Fatal(values)
	}
}
func TestExistingDeviceCanAuthenticateAgainWithoutARecordWrite(t *testing.T) {
	o := NewOwner(t.TempDir(), "user-1")
	defer o.Close()
	call := func(command string, input *j.Object) any {
		return object(ownerValue(t, o, "mobile", j.New("command", command, "input", input, "at", 1000, "now", 1000))).Get("value")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	public := base64.StdEncoding.EncodeToString(der)
	grant := object(call("issue", j.New("userId", "user-1")))
	authenticate := func(pairing bool) *j.Object {
		input := j.New("publicKey", public, "label", "Phone")
		if pairing {
			input.Set("pairingToken", grant.Get("token"))
		}
		challenge := object(call("begin", input))
		digest := sha256.Sum256([]byte(text(challenge.Get("message"))))
		signature, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
		if err != nil {
			t.Fatal(err)
		}
		return object(call("finish", j.New("id", challenge.Get("id"), "signature", base64.StdEncoding.EncodeToString(signature))))
	}
	first := authenticate(true)
	call("redeem", j.New("handoff", first.Get("handoff")))
	path := filepath.Join(o.root, "shared/paired-devices.json")
	before, _ := os.ReadFile(path)
	second := authenticate(false)
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("test requires an unchanged last-seen record")
	}
	redeemed := object(call("redeem", j.New("handoff", second.Get("handoff"))))
	if text(object(redeemed.Get("device")).Get("user")) != "user-1" {
		t.Fatal("handoff lost when no publication was needed")
	}
	cookie := text(redeemed.Get("cookie"))
	if user := o.BrowserUser(DeviceCookie+"="+cookie, 1001); user != "user-1" {
		t.Fatal("issued device cookie rejected", user)
	}
}

func TestSessionExpiryMatchesPredecessorNumberSpellings(t *testing.T) {
	owner := NewOwner(t.TempDir(), "user-1")
	defer owner.Close()
	secret, err := owner.sessionSecret()
	if err != nil {
		t.Fatal(err)
	}
	signature := sessionMAC(secret, "user-1.1000.nonce")
	for _, spelling := range []string{"1000", "+1000", "0001000", "1e3", "0x3e8", "0X3E8", "0b1111101000", "0o1750", "%EF%BB%BF1000%20"} {
		cookie := "clara_auth=user-1." + spelling + ".nonce." + signature
		if user := owner.BrowserUser(cookie, 500); user != "user-1" {
			t.Fatal("equivalent session expiry rejected", spelling, user)
		}
	}
	for _, spelling := range []string{"1_000", "0x1f4p1", "0x10000000000000000", "NaN", "Infinity"} {
		if user := owner.BrowserUser("clara_auth=user-1."+spelling+".nonce."+signature, 500); user != "" {
			t.Fatal("unsupported number spelling authenticated", spelling)
		}
	}
}

func TestOwnerFlushRetryDoesNotRestoreConsumedHandoff(t *testing.T) {
	owner := NewOwner(t.TempDir(), "user-1")
	defer owner.Close()
	var fail atomic.Bool
	var publications atomic.Int32
	owner.run = func(q *j.Object) *j.Object {
		reply := Run(q)
		if q.Get("op") == "publish" {
			publications.Add(1)
			if fail.Swap(false) {
				// The store's actual post-rename flush failure is qualified separately by
				// TestPublicationFailuresKeepOldOrAppliedState. Exercise that same response
				// at the long-lived owner's complete mobile boundary, after visible commit.
				reply.Set("error", "directory flush unavailable")
				reply.Set("pending", true)
				reply.Set("retryable", true)
			}
		}
		return reply
	}
	mobile := func(command string, input *j.Object) *j.Object {
		return object(object(ownerValue(t, owner, "mobile", j.New("command", command, "input", input, "at", 1000, "now", 1000))).Get("value"))
	}
	grant := mobile("issue", j.New("userId", "user-1"))
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	challenge := mobile("begin", j.New("publicKey", base64.StdEncoding.EncodeToString(encoded), "pairingToken", grant.Get("token")))
	digest := sha256.Sum256([]byte(text(challenge.Get("message"))))
	signature, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	fail.Store(true)
	finished := mobile("finish", j.New("id", challenge.Get("id"), "signature", base64.StdEncoding.EncodeToString(signature)))
	handoff := j.New("handoff", finished.Get("handoff"))
	session := mobile("redeem", handoff)
	published := publications.Load()
	path := filepath.Join(owner.root, "shared", "paired-devices.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(5 * time.Second)
	for publications.Load() == published && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if publications.Load() == published {
		t.Fatal("pending flush was never retried")
	}
	if reply := owner.Call("mobile", j.New("command", "redeem", "input", handoff, "at", 1000)); !reply.Has("error") {
		t.Fatal("flush retry restored consumed handoff")
	}
	if verified := mobile("verify", j.New("cookie", session.Get("cookie"))); verified.Get("user") != "user-1" {
		t.Fatal("flush retry changed issued credentials", verified)
	}
	after, err := os.ReadFile(path)
	if err != nil || string(after) != string(before) {
		t.Fatal("flush retry revised the committed registry", err)
	}
}
