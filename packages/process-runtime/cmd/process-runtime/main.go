package main

import (
	"context"
	"fmt"
	process "github.com/aristath/go-process-runtime"
	"os"
	"os/signal"
	"strconv"
	"syscall"
)

func main() {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if err := process.Child(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(127)
		}
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	var err error
	if len(os.Args) == 4 && os.Args[1] == "--cleanup" {
		pid, _ := strconv.Atoi(os.Args[2])
		err = process.Cleanup(pid, os.Args[3])
	} else {
		err = process.Serve(ctx, os.Stdin, os.Stdout)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
