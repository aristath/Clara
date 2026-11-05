package core

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"syscall"

	"github.com/aristath/Clara/packages/core/domains"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Configure either uses the running owner's private endpoint or claims the
// existing application directory for an offline edit. An uncertain online call
// never falls back to a second writer or repeats a save.
func Configure(ctx context.Context, root, appRoot, command, argument, cwd string) error {
	if err := storage.MkdirAll(root, 0700); err != nil {
		return err
	}
	claim, err := storage.TryLockDirectory(root)
	input := j.New("domain", "configure", "command", command, "argument", argument, "cwd", cwd)
	var reply *j.Object
	if err == nil {
		defer claim.Close()
		// The surviving execution host can retain prepared settings while Go
		// restarts. It must hand those back before an operator starts a new save.
		connection, dialError := (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(root, LegacySocketName))
		if dialError == nil {
			_ = connection.Close()
			return errors.New("Clara's execution host is active; let Go Core recover before editing configuration")
		}
		if !errors.Is(dialError, syscall.ENOENT) && !errors.Is(dialError, syscall.ECONNREFUSED) {
			return dialError
		}
		owner := domains.New(root, appRoot, "", nil)
		defer owner.Close()
		reply = owner.Configure(ctx, input)
	} else {
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			return err
		}
		request, err := http.NewRequestWithContext(ctx, "POST", "http://owner/_clara/domains", bytes.NewReader(j.Encode(input)))
		if err != nil {
			return err
		}
		request.Header.Set(ProxyOwnerHeader, "1")
		request.Header.Set("Content-Type", "application/json")
		client := http.Client{Transport: socketTransport(filepath.Join(root, OwnerSocketName))}
		response, err := client.Do(request)
		if err != nil {
			return fmt.Errorf("Application storage is owned; configuration outcome is unconfirmed: %w", err)
		}
		defer response.Body.Close()
		data, err := io.ReadAll(response.Body)
		if err != nil {
			return fmt.Errorf("Configuration outcome is unconfirmed: %w", err)
		}
		value, err := j.Decode(data)
		if err != nil {
			return fmt.Errorf("Configuration outcome is unconfirmed: %w", err)
		}
		envelope, ok := value.(*j.Object)
		if response.StatusCode != 200 || !ok {
			return fmt.Errorf("Configuration owner returned HTTP %d: %s", response.StatusCode, data)
		}
		reply, _ = envelope.Get("value").(*j.Object)
	}
	if reply == nil {
		return errors.New("Configuration owner returned no result")
	}
	if reply.Get("error") != nil {
		return fmt.Errorf("%v", reply.Get("error"))
	}
	return nil
}
