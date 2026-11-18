package core

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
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
		connection, dialError := (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(root, ExecutionSocketName))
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
		reply, err = callOwner(ctx, root, input)
		if err != nil {
			return err
		}
	}
	if reply == nil {
		return errors.New("Configuration owner returned no result")
	}
	if reply.Get("error") != nil {
		return fmt.Errorf("%v", reply.Get("error"))
	}
	return nil
}

// Operator commands always address the running mutation owner. Transport loss
// is uncertainty, never permission to open another application store.
func callOwner(ctx context.Context, root string, input *j.Object) (*j.Object, error) {
	reply, err := callOwnerDomain(ctx, &url.URL{Scheme: "unix", Path: filepath.Join(root, OwnerSocketName)}, input)
	if err != nil {
		return nil, fmt.Errorf("Application owner outcome is unconfirmed: %w", err)
	}
	return reply, nil
}

func SoulCommand(ctx context.Context, root string, input *j.Object) (*j.Object, error) {
	reply, err := callOwner(ctx, root, input.Copy().Merge(j.New("domain", "soul-runtime")))
	if err == nil && reply.Has("error") {
		err = errors.New(j.String(reply.Get("error")))
	}
	return reply, err
}
