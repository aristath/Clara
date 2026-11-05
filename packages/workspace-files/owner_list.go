package workspacefiles

import (
	"errors"
	"sort"
	"strings"
	"syscall"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (o *Owner) List(w Workspace, path string) (Listing, error) {
	listing, err := w.List(path)
	if err != nil {
		return listing, err
	}
	order, err := newLocaleOrder()
	if err != nil {
		return listing, err
	}
	defer order.Close()
	sort.SliceStable(listing.Entries, func(a, b int) bool {
		left, right := listing.Entries[a], listing.Entries[b]
		if (left.Type == "dir") != (right.Type == "dir") {
			return left.Type == "dir"
		}
		return order.CompareString(left.Name, right.Name) < 0
	})
	return listing, order.Err()
}

type listingFailure struct {
	message string
	errno   syscall.Errno
}

func (e listingFailure) Error() string { return e.message }
func (e listingFailure) Unwrap() error { return e.errno }

// ListScratchpad applies ordering and the result limit before exposing individual
// entry errors, then visits child directories in that same order.
func (o *Owner) ListScratchpad(q Request, recursive bool) ([]any, error) {
	q.Op = "list"
	value, err := runScratchpad(q)
	if err != nil {
		return nil, err
	}
	listing := value.(*j.Object)
	base := listing.Get("base").(string)
	limit := int(listing.Get("limit").(float64))
	rows := []any{}
	order, err := newLocaleOrder()
	if err != nil {
		return nil, err
	}
	defer order.Close()
	var visit func(*j.Object) error
	visit = func(directory *j.Object) error {
		entries := directory.Get("entries").([]any)
		sort.SliceStable(entries, func(a, b int) bool {
			return order.CompareString(entries[a].(*j.Object).Get("name").(string), entries[b].(*j.Object).Get("name").(string)) < 0
		})
		if err := order.Err(); err != nil {
			return err
		}
		for _, value := range entries {
			if len(rows) >= limit {
				return nil
			}
			entry := value.(*j.Object)
			if message, ok := entry.Get("error").(string); ok {
				if errno, ok := entry.Get("errno").(float64); ok {
					return listingFailure{message, syscall.Errno(-int(errno))}
				}
				return errors.New(message)
			}
			path := entry.Get("path").(string)
			row := j.New("type", entry.Get("type"), "path", strings.ReplaceAll(strings.TrimPrefix(path, base+"/"), "\\", "/"))
			if entry.Get("type") != "dir" {
				row.Set("bytes", entry.Get("bytes"))
				row.Set("updated_at", entry.Get("updated_at"))
			}
			rows = append(rows, row)
			if recursive && entry.Get("type") == "dir" {
				child, err := runScratchpad(Request{Op: "list", Root: path})
				if err != nil {
					return err
				}
				if err := visit(child.(*j.Object)); err != nil {
					return err
				}
			}
		}
		return nil
	}
	err = visit(listing)
	return rows, err
}
