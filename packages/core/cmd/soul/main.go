package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/signal"
	"path/filepath"
	"time"

	"github.com/aristath/Clara/packages/core"
	auth "github.com/aristath/go-auth"
	j "github.com/aristath/go-storage/jsonvalue"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	stopInput := context.AfterFunc(ctx, func() { _ = os.Stdin.Close() })
	defer stopInput()
	if len(os.Args) > 1 && os.Args[1] == "mark" {
		if info, err := os.Stdin.Stat(); err == nil && info.Mode()&os.ModeCharDevice != 0 {
			fmt.Fprintln(os.Stderr, "Provide reviewed reaction rows on standard input")
			os.Exit(1)
		}
	}
	if err := run(ctx, os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("Usage: clara-soul update|count|list|mark|inspect --user ID [--threshold N] [--limit N] [--id ID]")
	}
	command := args[0]
	q := j.New("command", command)
	for i := 1; i < len(args); i += 2 {
		if i+1 == len(args) {
			return fmt.Errorf("%s requires a value", args[i])
		}
		switch args[i] {
		case "--user":
			q.Set("user", args[i+1])
		case "--id":
			q.Set("callId", args[i+1])
		case "--threshold", "--limit":
			n, ok := j.Number(args[i+1]).(float64)
			if ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
				q.Set(args[i][2:], math.Max(0, math.Floor(n)))
			}
		default:
			return fmt.Errorf("Unknown flag: %s", args[i])
		}
	}
	user, _ := q.Get("user").(string)
	if _, err := auth.RequireUserID(user, "owning profile ID"); err != nil {
		return err
	}
	if command != "update" && command != "mark" && command != "count" && command != "list" && command != "inspect" {
		return fmt.Errorf("Unknown command: %s", command)
	}
	if command == "mark" {
		data, err := io.ReadAll(in)
		if err != nil {
			return err
		}
		rows, err := j.Decode(data)
		if err != nil {
			return err
		}
		q.Set("rows", rows)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	root := filepath.Join(home, ".clara")
	if command == "update" || command == "mark" {
		id, _ := q.Get("callId").(string)
		if id == "" {
			id = "soul-manual:" + rand.Text()
			q.Set("callId", id)
		}
		if command == "update" {
			q.Set("command", "start")
		}
		reply, err := core.SoulCommand(ctx, root, q)
		for err == nil && reply.Get("ready") != true {
			select {
			case <-ctx.Done():
				cancel, stop := context.WithTimeout(context.Background(), 5*time.Second)
				_, _ = core.SoulCommand(cancel, root, q.Copy().Merge(j.New("command", "cancel")))
				stop()
				err = ctx.Err()
			case <-time.After(100 * time.Millisecond):
				reply, err = core.SoulCommand(ctx, root, q.Copy().Merge(j.New("command", "status")))
			}
		}
		if err != nil {
			return fmt.Errorf("%w (resume with --id %s)", err, id)
		}
		outcome := object(reply.Get("result"))
		if !outcome.Has("error") {
			_, err = fmt.Fprintln(out, string(j.Pretty(outcome.Get("result"))))
		}
		if err != nil {
			return err
		}
		_, err = core.SoulCommand(ctx, root, q.Copy().Merge(j.New("command", "ack")))
		if outcome.Has("error") {
			return errors.New(j.String(outcome.Get("error")))
		}
		return err
	}
	reply, err := core.SoulCommand(ctx, root, q)
	if err == nil {
		_, err = fmt.Fprintln(out, string(j.Pretty(reply.Get("result"))))
	}
	return err
}

func object(value any) *j.Object { result, _ := value.(*j.Object); return result }
