package core

import (
	"context"
	"errors"
	"log"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type applicationChild struct {
	name      string
	program   string
	args      []string
	command   *exec.Cmd
	retry     time.Time
	replacing bool
}

// Native roles recover independently. Rebuilding Core leaves the retained
// executor alive; full shutdown drains Core while both private owners can reply.
func runApplication(watch, development bool) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	root := filepath.Join(home, ".clara")
	if err := storage.MkdirAll(root, 0700); err != nil {
		return err
	}
	claim, err := storage.TryLockDirectory(root)
	if err != nil {
		return errors.New("Application is already running or its storage is unavailable: " + err.Error())
	}
	claim.Close()
	if connection, failure := net.DialTimeout("unix", filepath.Join(root, ExecutionSocketName), time.Second); failure == nil {
		connection.Close()
		return errors.New("Retained executor is already running; use its existing application supervisor")
	} else if !errors.Is(failure, os.ErrNotExist) && !errors.Is(failure, syscall.ECONNREFUSED) {
		return failure
	}
	owner := &url.URL{Scheme: "unix", Path: filepath.Join(root, OwnerSocketName)}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return superviseApplication(ctx, executable, watch || development, development, func() error {
		owned := context.WithValue(context.Background(), ownerParentKey{}, os.Getpid())
		response, err := openOwnerJSON(owned, owner, "", "/_clara/connections", j.New("command", "pause", "application", true))
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			return errors.New("Application admission could not pause")
		}
		reply, err := callOwnerDomain(owned, owner, j.New("domain", "application-lifecycle", "command", "drain"))
		if err == nil && reply.Has("error") {
			err = errors.New(j.String(reply.Get("error")))
		}
		return err
	})
}

func superviseApplication(ctx context.Context, executable string, watch, development bool, drain func() error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	core := &applicationChild{name: "core"}
	execution := &applicationChild{name: "execution", args: []string{"--execution-provider"}}
	children := []*applicationChild{execution, core}
	var assets *applicationChild
	if development {
		assets = &applicationChild{name: "browser assets", program: "node", args: []string{filepath.Join(filepath.Dir(executable), "..", "scripts", "ui-assets.mjs"), "--watch"}}
		children = append(children, assets)
	}
	type childExit struct {
		child *applicationChild
		err   error
	}
	exits := make(chan childExit, len(children))
	var failure error
	start := func(child *applicationChild) {
		program := child.program
		if program == "" {
			program = executable
		}
		command := exec.Command(program, child.args...)
		command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stderr
		command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := command.Start(); err != nil {
			if child == assets {
				failure = err
				cancel()
				return
			}
			log.Printf("%s start will retry: %v", child.name, err)
			child.retry = time.Now().Add(3 * time.Second)
			return
		}
		child.command = command
		go func() { exits <- childExit{child, command.Wait()} }()
	}
	for _, child := range children {
		start(child)
	}
	stopChild := func(child *applicationChild) {
		if child != nil && child.command != nil {
			_ = child.command.Process.Signal(syscall.SIGTERM)
		}
	}
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	var stamp time.Time
	if info, err := storage.Stat(executable); err == nil {
		stamp = info.ModTime()
	}
	signals := ctx.Done()
	drained := make(chan struct{})
	phase := "running"
	for {
		select {
		case <-signals:
			signals = nil
			phase = "draining"
			stopChild(assets)
			go func() {
				warning := ""
				for {
					if err := drain(); err == nil {
						close(drained)
						return
					} else if warning != err.Error() {
						warning = err.Error()
						log.Printf("Application drain waits for its original owner: %v", err)
					}
					time.Sleep(250 * time.Millisecond)
				}
			}()
		case <-drained:
			drained = nil
			phase = "stopping core"
			stopChild(core)
		case exit := <-exits:
			child := exit.child
			child.command = nil
			if child == assets && phase == "running" {
				failure = exit.err
				cancel()
			}
			child.retry = time.Now().Add(3 * time.Second)
			if child.replacing {
				child.retry = time.Time{}
				child.replacing = false
			}
			if child != assets && (phase == "running" || phase == "draining") {
				log.Printf("%s exited; recovering its owner", child.name)
			}
		case <-ticker.C:
			if phase == "running" && watch {
				if info, err := storage.Stat(executable); err == nil && !info.ModTime().Equal(stamp) {
					stamp = info.ModTime()
					core.replacing = true
					stopChild(core)
				}
			}
		}
		if phase == "stopping core" && core.command == nil {
			phase = "stopping execution"
			stopChild(execution)
		}
		if phase == "stopping execution" && execution.command == nil && (assets == nil || assets.command == nil) {
			return failure
		}
		if phase == "running" || phase == "draining" {
			for _, child := range children {
				if child == assets {
					continue
				}
				if child.command == nil && !time.Now().Before(child.retry) {
					start(child)
				}
			}
		}
	}
}
