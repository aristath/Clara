package storage

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestAtomicExclusivePublicationAcrossProcesses(t *testing.T) {
	payload := func(id string) []byte {
		return []byte(strings.Repeat("Complete literal record "+id+" α🐾\n", 10000))
	}
	if len(os.Args) >= 4 && os.Args[len(os.Args)-3] == "--exclusive-writer" {
		if _, err := io.ReadFull(os.Stdin, make([]byte, 1)); err != nil {
			os.Exit(2)
		}
		published, err := AtomicWrite(os.Args[len(os.Args)-2], payload(os.Args[len(os.Args)-1]), os.Link, (*os.File).Sync)
		if published && err == nil {
			fmt.Print("published")
			os.Exit(0)
		}
		if !published && os.IsExist(err) {
			fmt.Print("exists")
			os.Exit(0)
		}
		fmt.Fprint(os.Stderr, published, err)
		os.Exit(2)
	}
	root := t.TempDir()
	path := filepath.Join(root, "record.md")
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	children := []*exec.Cmd{}
	outputs := []*bytes.Buffer{}
	gates := []io.WriteCloser{}
	for id := range 4 {
		child := exec.Command(executable, "-test.run=^TestAtomicExclusivePublicationAcrossProcesses$", "--", "--exclusive-writer", path, fmt.Sprint(id))
		output := &bytes.Buffer{}
		child.Stdout, child.Stderr = output, output
		gate, err := child.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = child.Process.Kill() })
		children, outputs, gates = append(children, child), append(outputs, output), append(gates, gate)
	}
	for _, gate := range gates {
		_, _ = gate.Write([]byte("x"))
		_ = gate.Close()
	}
	winners := 0
	for i, child := range children {
		if err := child.Wait(); err != nil {
			t.Fatal(err, outputs[i].String())
		}
		if outputs[i].String() == "published" {
			winners++
		} else if outputs[i].String() != "exists" {
			t.Fatal(outputs[i].String())
		}
	}
	if winners != 1 {
		t.Fatal("Exclusive publishers", winners)
	}
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	complete := false
	for id := range 4 {
		complete = complete || bytes.Equal(saved, payload(fmt.Sprint(id)))
	}
	if !complete {
		t.Fatal("Publication mixed or truncated record contents")
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 {
		t.Fatal("Publication left temporary files", entries, err)
	}
}
