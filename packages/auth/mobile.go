package auth

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

const deviceSessionMS = 3600000
const authDomain = "clara-web-auth-v1\n"

var mobileBase64 = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)
var mobileOpaque = regexp.MustCompile(`^[A-Za-z0-9_-]{40,100}$`)

type mobileProblem struct {
	status  int
	message string
}

func (e *mobileProblem) Error() string             { return e.message }
func mobileError(status int, message string) error { return &mobileProblem{status, message} }

// Core mirrors opaque transient grants; native auth owns their transitions and signing.
type mobileFlow struct {
	state, changes *j.Object
}

func newMobile(q *j.Object) *mobileFlow {
	state := j.New()
	for _, kind := range []string{"tokens", "challenges", "handoffs"} {
		state.Set(kind, object(object(q.Get("mobile")).Get(kind)).Copy())
	}
	return &mobileFlow{state: state, changes: j.New()}
}
func (m *mobileFlow) put(kind, key string, value any) {
	entries := object(m.state.Get(kind))
	if value == nil {
		entries.Del(key)
	} else {
		entries.Set(key, value)
	}
	m.changes.Ensure(kind).Set(key, value)
}
func (m *mobileFlow) take(kind, key string) *j.Object {
	entry := object(object(m.state.Get(kind)).Get(key))
	if entry != nil {
		m.put(kind, key, nil)
	}
	return entry
}
func (m *mobileFlow) prune(kind string, now float64) {
	for _, key := range object(m.state.Get(kind)).Keys() {
		entry := object(object(m.state.Get(kind)).Get(key))
		expiry := "expires"
		if kind == "tokens" {
			expiry = "expiresAt"
		}
		if number(entry.Get(expiry)) <= now {
			m.put(kind, key, nil)
		}
	}
}
func (s *store) mobileRecord(q *j.Object) (*j.Object, error) {
	if err := s.checkDirectory(object(object(q.Get("state")).Get("directory"))); err != nil {
		return nil, err
	}
	record, err := s.load("paired-devices")
	if s.Directory == nil {
		if snapshotErr := s.snapshot(); err == nil {
			err = snapshotErr
		}
	}
	return record, err
}
func findMobileDevice(record *j.Object, field string, value any) *j.Object {
	for _, row := range record.Get("devices").([]any) {
		d := object(row)
		if d.Get(field) == value {
			return d
		}
	}
	return nil
}
func deviceMAC(secret, payload string) string {
	h := hmac.New(sha256.New, []byte(j.UTF8(secret)))
	h.Write([]byte(j.UTF8(payload)))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil))
}
func deviceBinding(d *j.Object) string {
	hash := sha256.Sum256([]byte(j.UTF8(text(d.Get("token")))))
	return hex.EncodeToString(hash[:])
}
func mobileDecode(value string) []byte {
	// Match Buffer's accepted padded/unpadded base64 and URL-safe representations.
	value = strings.NewReplacer("-", "+", "_", "/").Replace(value)
	var clean strings.Builder
	for _, c := range value {
		if c == '=' {
			break
		}
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' {
			clean.WriteRune(c)
		}
	}
	decoded, _ := base64.RawStdEncoding.DecodeString(clean.String())
	return decoded
}
func mobileKey(value any) (string, *ecdsa.PublicKey, error) {
	input, ok := value.(string)
	if !ok || len(j.CodeUnits(input)) > 256 || !mobileBase64.MatchString(input) {
		return "", nil, mobileError(400, "Invalid device key")
	}
	data := mobileDecode(input)
	var prefix asn1.RawValue
	if _, err := asn1.Unmarshal(data, &prefix); err != nil {
		return "", nil, mobileError(400, "Invalid device key")
	}
	var spki struct {
		Algorithm pkix.AlgorithmIdentifier
		Key       asn1.BitString
	}
	if _, err := asn1.Unmarshal(prefix.FullBytes, &spki); err != nil || !spki.Algorithm.Algorithm.Equal(asn1.ObjectIdentifier{1, 2, 840, 10045, 2, 1}) {
		return "", nil, mobileError(400, "Invalid device key")
	}
	var curve asn1.ObjectIdentifier
	if rest, err := asn1.Unmarshal(spki.Algorithm.Parameters.FullBytes, &curve); err != nil || len(rest) != 0 || !curve.Equal(asn1.ObjectIdentifier{1, 2, 840, 10045, 3, 1, 7}) || spki.Key.BitLength != len(spki.Key.Bytes)*8 {
		return "", nil, mobileError(400, "Invalid device key")
	}
	point := spki.Key.Bytes
	var key ecdsa.PublicKey
	key.Curve = elliptic.P256()
	if len(point) == 33 {
		key.X, key.Y = elliptic.UnmarshalCompressed(key.Curve, point)
	} else {
		// OpenSSL also accepts the SEC1 hybrid form, retaining its encoding.
		decoded := append([]byte{}, point...)
		if len(decoded) == 65 && (decoded[0] == 6 || decoded[0] == 7) && decoded[0]&1 == decoded[64]&1 {
			decoded[0] = 4
		}
		key.X, key.Y = elliptic.Unmarshal(key.Curve, decoded)
	}
	if key.X == nil {
		return "", nil, mobileError(400, "Invalid device key")
	}
	canonical, err := asn1.Marshal(spki)
	if err != nil {
		return "", nil, mobileError(400, "Invalid device key")
	}
	return base64.StdEncoding.EncodeToString(canonical), &key, nil
}

func (s *store) mobileOperation(q *j.Object, m *mobileFlow) (any, error) {
	now := number(q.Get("at"))
	input := object(q.Get("input"))
	var value any
	committed := j.New()
	switch text(q.Get("command")) {
	case "issue":
		m.prune("tokens", now)
		id := token(32)
		expires := now + 300000
		m.put("tokens", id, j.New("userId", input.Get("userId"), "expiresAt", expires))
		value = j.New("token", id, "expiresAt", expires)
	case "consume":
		entry := m.take("tokens", text(input.Get("token")))
		if entry != nil && number(entry.Get("expiresAt")) > now {
			value = entry.Get("userId")
		}
	case "count":
		value = len(object(m.state.Get("tokens")).Keys())
	case "begin":
		key, _, err := mobileKey(input.Get("publicKey"))
		if err != nil {
			return nil, err
		}
		label, ok := input.Get("label").(string)
		if !ok {
			label = "Android"
		} else {
			label = j.Trim(label)
		}
		if label == "" || len(j.CodeUnits(label)) > 100 {
			return nil, mobileError(400, "Invalid device label")
		}
		for _, c := range label {
			if c < 32 || c == 127 {
				return nil, mobileError(400, "Invalid device label")
			}
		}
		if input.Has("pairingToken") && !mobileOpaque.MatchString(text(input.Get("pairingToken"))) {
			return nil, mobileError(400, "Invalid pairing authorization")
		}
		m.prune("challenges", now)
		if len(object(m.state.Get("challenges")).Keys()) >= 1024 {
			return nil, mobileError(429, "Too many authentication attempts")
		}
		id, message := token(32), authDomain+token(32)
		entry := j.New("key", key, "label", label)
		if input.Has("pairingToken") {
			entry.Set("pairingToken", input.Get("pairingToken"))
		}
		entry.Set("message", message)
		entry.Set("expires", now+60000)
		m.put("challenges", id, entry)
		value = j.New("id", id, "message", message, "expiresAt", now+60000)
	case "finish":
		id, idOK := input.Get("id").(string)
		signature, sigOK := input.Get("signature").(string)
		if !idOK || !sigOK || len(j.CodeUnits(signature)) > 256 || !mobileBase64.MatchString(signature) {
			return nil, mobileError(400, "Invalid authentication response")
		}
		challenge := m.take("challenges", id)
		if challenge == nil || number(challenge.Get("expires")) <= now {
			return nil, mobileError(401, "Authentication challenge expired or already used")
		}
		_, key, err := mobileKey(challenge.Get("key"))
		if err != nil {
			return nil, err
		}
		hash := sha256.Sum256([]byte(j.UTF8(text(challenge.Get("message")))))
		if !ecdsa.VerifyASN1(key, hash[:], mobileDecode(signature)) {
			return nil, mobileError(401, "Device signature rejected")
		}
		record, err := s.mobileRecord(q)
		if err != nil {
			return nil, err
		}
		pubkey := challenge.Get("key")
		device := findMobileDevice(record, "pubkey", pubkey)
		changed := false
		if text(challenge.Get("pairingToken")) != "" {
			grant := m.take("tokens", text(challenge.Get("pairingToken")))
			if grant == nil || number(grant.Get("expiresAt")) <= now {
				return nil, mobileError(401, "Pairing authorization expired or already used")
			}
			action := "registerDevice"
			if device != nil {
				action = "repairDevice"
			}
			_, changed, err = s.deviceRecord(record, action, j.New("pubkey", pubkey, "label", challenge.Get("label"), "user", grant.Get("userId")))
			if err != nil {
				return nil, err
			}
			device = findMobileDevice(record, "pubkey", pubkey)
		}
		if device == nil || device.Get("revoked") == float64(1) {
			return nil, mobileError(401, "Device is not paired or has been revoked")
		}
		_, touched, err := s.deviceRecord(record, "touchLastSeen", j.New("pubkey", pubkey))
		if err != nil {
			return nil, err
		}
		if changed || touched {
			if err = s.stage("paired-devices", record); err != nil {
				return nil, err
			}
		}
		handoff := token(32)
		// Publish success adds the handoff. A background write retry must not replace newer runtime state.
		grants := j.New()
		for _, old := range object(m.state.Get("handoffs")).Keys() {
			entry := object(object(m.state.Get("handoffs")).Get(old))
			if number(entry.Get("expires")) <= now {
				grants.Set(old, nil)
			}
		}
		grants.Set(handoff, j.New("deviceId", device.Get("id"), "generation", deviceMAC(text(device.Get("token")), "web-session-generation"), "expires", now+30000))
		committed.Set("handoffs", grants)
		value = j.New("handoff", handoff, "expiresAt", now+30000, "userId", device.Get("user"))
	case "redeem":
		handoff := text(input.Get("handoff"))
		if !mobileOpaque.MatchString(handoff) {
			return nil, mobileError(401, "Invalid browser handoff")
		}
		grant := m.take("handoffs", handoff)
		if grant == nil || number(grant.Get("expires")) <= now {
			return nil, mobileError(401, "Browser handoff expired or already used")
		}
		record, err := s.mobileRecord(q)
		if err != nil {
			return nil, err
		}
		device := findMobileDevice(record, "id", grant.Get("deviceId"))
		if device == nil || device.Get("revoked") == float64(1) || !hmac.Equal([]byte(text(grant.Get("generation"))), []byte(deviceMAC(text(device.Get("token")), "web-session-generation"))) {
			return nil, mobileError(401, "Device authorization changed")
		}
		payload := base64.RawURLEncoding.EncodeToString(j.Encode(j.New("id", device.Get("id"), "user", device.Get("user"), "expires", now+deviceSessionMS, "nonce", token(32))))
		value = j.New("device", publicDevice(device), "cookie", payload+"."+deviceMAC(text(device.Get("token")), payload))
	case "verify", "verifyBinding", "logout":
		device, record := s.mobileCookie(input.Get("cookie"), now, text(q.Get("command")) == "logout", q)
		if device != nil {
			value = publicDevice(device)
			if q.Get("command") == "verifyBinding" {
				value = object(value).Merge(j.New("binding", deviceBinding(device)))
			}
			if text(q.Get("command")) == "logout" {
				_, changed, err := s.deviceRecord(record, "revokeDevice", j.New("id", device.Get("id")))
				if err != nil {
					return nil, err
				}
				if changed {
					if err = s.stage("paired-devices", record); err != nil {
						return nil, err
					}
				}
			}
		}
		if text(q.Get("command")) == "logout" {
			value = nil
		}
	default:
		return nil, errors.New("Unknown mobile authentication operation")
	}
	return j.New("value", value, "mobile", committed), nil
}
func (s *store) mobileCookie(raw any, now float64, allowExpired bool, q *j.Object) (*j.Object, *j.Object) {
	cookie, ok := raw.(string)
	if !ok || cookie == "" || len(j.CodeUnits(cookie)) > 2048 {
		return nil, nil
	}
	parts := strings.Split(cookie, ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, nil
	}
	decoded, err := j.Decode(mobileDecode(parts[0]))
	if err != nil {
		return nil, nil
	}
	value := object(decoded)
	if !j.SafeInteger(value.Get("id")) || !j.SafeInteger(value.Get("expires")) || !allowExpired && number(value.Get("expires")) <= now {
		return nil, nil
	}
	record, err := s.mobileRecord(q)
	if err != nil {
		return nil, nil
	}
	device := findMobileDevice(record, "id", value.Get("id"))
	if device == nil || device.Get("revoked") == float64(1) || device.Get("user") != value.Get("user") {
		return nil, nil
	}
	expected := deviceMAC(text(device.Get("token")), parts[0])
	if !hmac.Equal([]byte(parts[1]), []byte(expected)) {
		return nil, nil
	}
	return device, record
}
