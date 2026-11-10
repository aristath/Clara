package telemetry

import (
	"bufio"

	"context"
	"encoding/json"
	"net"

	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func socket(t *testing.T, reply func(string, net.Conn)) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "power.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	t.Cleanup(func() { listener.Close(); wg.Wait() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer conn.Close()
				line, _ := bufio.NewReader(conn).ReadBytes('\n')
				var q struct{ Action string }
				json.Unmarshal(line, &q)
				reply(q.Action, conn)
			}()
		}
	}()
	return path
}

func TestPowerFailureDoesNotFallThroughOrInventSuccess(t *testing.T) {
	secondCalls := 0
	second := socket(t, func(_ string, c net.Conn) {
		secondCalls++
		c.Write([]byte(`{"gpuId":"0000:01:00.0","powerLimitWatts":350,"normalPowerLimitWatts":275,"turboPowerLimitWatts":350}` + "\n"))
	})
	for _, reply := range []string{"{broken}\n", "{}\n", "{\"error\":\"offline\"}\n", "{\"gpuId\":\"0000:01:00.0\"}"} {
		first := socket(t, func(_ string, c net.Conn) { c.Write([]byte(reply)) })
		if _, err := Power(context.Background(), []string{first, second}, "turbo"); err == nil {
			t.Fatal("invalid response acknowledged")
		}
	}
	if secondCalls != 0 {
		t.Fatal("an uncertain first socket was replayed on another")
	}
	if _, err := Power(context.Background(), []string{second}, "anything"); err == nil {
		t.Fatal("unrecognized action sent")
	}
}
func TestPowerEquivalentNumbersAndExtraFields(t *testing.T) {
	path := socket(t, func(_ string, c net.Conn) {
		c.Write([]byte(`{"gpuId":"0000:01:00.0","powerLimitWatts":"350","normalPowerLimitWatts":"275","turboPowerLimitWatts":"350","extra":"kept"}` + "\n"))
	})
	value, err := Power(context.Background(), []string{path}, "turbo")
	if err != nil {
		t.Fatal(err)
	}
	equal(t, value, j.New("gpuId", "0000:01:00.0", "powerLimitWatts", 350, "normalPowerLimitWatts", 275, "turboPowerLimitWatts", 350, "extra", "kept"))
}

func TestFragmentedUnicodeReplyUsesInactivityDeadline(t *testing.T) {
	response := `{"gpuId":"0000:01:00.0","powerLimitWatts":275,"normalPowerLimitWatts":275,"turboPowerLimitWatts":350,"extra":"` + strings.Repeat("α", 2200) + `"}` + "\n"
	path := socket(t, func(_ string, c net.Conn) {
		for _, part := range []string{response[:30], response[30:60], response[60:]} {
			if _, err := c.Write([]byte(part)); err != nil {
				return
			}
			time.Sleep(2100 * time.Millisecond)
		}
	})
	value, err := Power(context.Background(), []string{path}, "status")
	if err != nil {
		t.Fatal(err)
	}
	if value.Get("extra") != strings.Repeat("α", 2200) {
		t.Fatal("valid fragmented Unicode response lost")
	}
}

func TestShutdownReleasesPendingSocket(t *testing.T) {
	accepted := make(chan struct{})
	closed := make(chan struct{})
	path := socket(t, func(_ string, c net.Conn) { close(accepted); var b [1]byte; c.Read(b[:]); close(closed) })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := Power(ctx, []string{path}, "status"); done <- err }()
	<-accepted
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("shutdown acknowledged incomplete request")
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown left socket waiting")
	}
	<-closed
}
