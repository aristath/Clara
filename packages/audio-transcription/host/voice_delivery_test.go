package host

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestVoiceDeliverySurvivesObservationLossAndListenerRemovalUntilAcknowledged(t *testing.T) {
	r := New(context.Background(), Config{})
	original := VoiceDelivery{Target: VoiceTarget{UserID: "alice", SessionID: "original-chat", ClientID: "visible-client", Mode: "wake"}, UtteranceID: "original-utterance", Text: "preserve these words"}
	r.voiceDeliveries = []VoiceDelivery{original, {Target: VoiceTarget{UserID: "user-2"}, UtteranceID: "other-profile", Text: "private"}}
	s := NewServer(t.Context())
	s.r = r
	if s.ActiveWork() != 2 {
		t.Fatal("full-owner shutdown overlooked unacknowledged speech")
	}
	first := r.VoiceDeliveries("alice")
	if len(first) != 1 || !reflect.DeepEqual(first[0], original) {
		t.Fatal("original utterance or target changed", first)
	}
	if err := r.ConfigureVoice(context.Background(), nil, nil); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(first, r.VoiceDeliveries("alice")) {
		t.Fatal("a lost poll reply or listener removal consumed accepted speech")
	}
	r.AcknowledgeVoice("user-2", original.UtteranceID)
	if len(r.VoiceDeliveries("alice")) != 1 {
		t.Fatal("a different profile acknowledged this utterance")
	}
	r.AcknowledgeVoice("alice", original.UtteranceID)
	r.AcknowledgeVoice("alice", original.UtteranceID)
	if len(r.VoiceDeliveries("alice")) != 0 || len(r.VoiceDeliveries("user-2")) != 1 {
		t.Fatal("acknowledgement was not idempotent and profile isolated")
	}
	if !reflect.DeepEqual(r.PendingVoiceUsers(), []string{"user-2"}) {
		t.Fatal("a former focus owner's delivery disappeared from recovery discovery")
	}
	if s.ActiveWork() != 1 {
		t.Fatal("another profile's pending speech no longer prevents owner loss")
	}
	r.AcknowledgeVoice("user-2", "other-profile")
	if s.ActiveWork() != 0 {
		t.Fatal("settled speech prevented clean shutdown")
	}
	s.Close()
}

func TestVoiceDrainWaitsForAcceptedRecognitionAndRetainsItsOriginalDelivery(t *testing.T) {
	finishing, release := make(chan struct{}), make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		conn, err := websocket.Accept(w, q, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		if _, _, err := conn.Read(q.Context()); err != nil {
			return
		}
		if err := conn.Write(q.Context(), websocket.MessageText, []byte(`{"type":"ready","model":"model"}`)); err != nil {
			return
		}
		for {
			kind, _, err := conn.Read(q.Context())
			if err != nil {
				return
			}
			if kind != websocket.MessageText {
				continue
			}
			close(finishing)
			select {
			case <-release:
			case <-q.Context().Done():
				return
			}
			data, _ := json.Marshal(map[string]any{"type": "final", "text": "Clara, preserve my accepted words", "language": "English", "durationMs": 80, "model": "model"})
			_ = conn.Write(q.Context(), websocket.MessageText, data)
			return
		}
	}))
	defer backend.Close()
	r, _ := setupVoice(t, backend.URL)
	target := &VoiceTarget{UserID: "alice", SessionID: "original-chat", ClientID: "original-client", Mode: "wake", Phrase: "Clara", Threshold: .1, ExpiresAt: time.Now().Add(5 * time.Second).UnixMilli()}
	if err := r.ConfigureVoice(t.Context(), target, []string{"missing", "jabra"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-finishing:
	case <-time.After(5 * time.Second):
		t.Fatal("controlled recognition did not accept the utterance")
	}
	drained := make(chan error, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	go func() { drained <- r.DrainVoice(ctx) }()
	r.mu.Lock()
	listener := r.voice
	r.mu.Unlock()
	waitUntil(t, func() bool { return listener.draining.Load() })
	select {
	case err := <-drained:
		t.Fatal("handoff discarded accepted recognition", err)
	default:
	}
	close(release)
	if err := <-drained; err != nil {
		t.Fatal(err)
	}
	deliveries := r.VoiceDeliveries("alice")
	if len(deliveries) != 1 || deliveries[0].Text != "preserve my accepted words" || deliveries[0].Target.SessionID != target.SessionID || deliveries[0].Target.ClientID != target.ClientID || r.InputLevel("alice").Available {
		t.Fatal("voice drain changed the accepted target or retained capture", deliveries)
	}
}

func TestNativeListenerPersistsDeliveryThroughConfiguredSink(t *testing.T) {
	backend := pairedBackend(t, "Assistant, retain this utterance")
	defer backend.Close()
	r, _ := setupVoice(t, backend.URL)
	delivered := make(chan VoiceDelivery, 2)
	r.config.VoiceDelivery = func(delivery VoiceDelivery) error { delivered <- delivery; return nil }
	target := &VoiceTarget{UserID: "alice", SessionID: "opaque-target", ClientID: "consumer", Mode: "always-on", Phrase: "Clara", Threshold: .1, ExpiresAt: time.Now().Add(5 * time.Second).UnixMilli()}
	if err := r.ConfigureVoice(context.Background(), target, []string{"missing", "jabra"}); err != nil {
		t.Fatal(err)
	}
	select {
	case delivery := <-delivered:
		if delivery.Target.SessionID != "opaque-target" || delivery.Target.ClientID != "consumer" || delivery.Text == "" {
			t.Fatal(delivery)
		}
		if len(r.VoiceDeliveries("alice")) != 0 {
			t.Fatal("durably retained delivery was also queued for a second consumer")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("delivery sink did not receive recognition")
	}
	if err := r.ConfigureVoice(context.Background(), nil, nil); err != nil {
		t.Fatal(err)
	}
}
