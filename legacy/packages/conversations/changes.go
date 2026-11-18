package conversations

import (
	"fmt"
	"strconv"
)

// Changes is an in-memory transport representation, never a storage format.
func Changes(before, after any) []any { return changesAt(before, after, []any{}) }
func childPath(path []any, key string) []any {
	out := make([]any, len(path), len(path)+1)
	copy(out, path)
	return append(out, key)
}
func changesAt(before, after any, path []any) []any {
	if strictEqual(before, after) {
		return []any{}
	}
	if left, ok := before.(*Object); ok {
		if right, ok := after.(*Object); ok {
			leftKeys, rightKeys := left.Keys(), right.Keys()
			expected := []string{}
			for _, k := range leftKeys {
				if right.Has(k) {
					expected = append(expected, k)
				}
			}
			for _, k := range rightKeys {
				if !left.Has(k) {
					expected = append(expected, k)
				}
			}
			for i, k := range rightKeys {
				if expected[i] != k {
					return []any{[]any{path, after}}
				}
			}
			out := []any{}
			for _, k := range leftKeys {
				if !right.Has(k) {
					out = append(out, []any{childPath(path, k)})
				}
			}
			for _, k := range rightKeys {
				p := childPath(path, k)
				if left.Has(k) {
					out = append(out, changesAt(left.Get(k), right.Get(k), p)...)
				} else {
					out = append(out, []any{p, right.Get(k)})
				}
			}
			return out
		}
	}
	if left, ok := before.([]any); ok {
		if right, ok := after.([]any); ok {
			out := []any{}
			for i, v := range right {
				p := childPath(path, strconv.Itoa(i))
				if i < len(left) {
					out = append(out, changesAt(left[i], v, p)...)
				} else {
					out = append(out, []any{p, v})
				}
			}
			if len(right) < len(left) {
				out = append(out, []any{childPath(path, "length"), float64(len(right))})
			}
			return out
		}
	}
	return []any{[]any{path, after}}
}
func ApplyChanges(document any, changes []any) (any, error) {
	var err error
	for _, entry := range changes {
		change := arr(entry)
		if len(change) < 1 || len(change) > 2 {
			return nil, fmt.Errorf("Invalid document change")
		}
		var replacement any
		if len(change) == 2 {
			replacement = change[1]
		}
		document, err = changeAt(document, arr(change[0]), len(change) == 2, replacement)
		if err != nil {
			return nil, err
		}
	}
	return document, nil
}
func changeAt(value any, path []any, set bool, replacement any) (any, error) {
	if len(path) == 0 {
		if !set {
			return nil, fmt.Errorf("Cannot remove document root")
		}
		return replacement, nil
	}
	key := str(path[0])
	switch node := value.(type) {
	case *Object:
		if len(path) == 1 {
			if set {
				node.Set(key, replacement)
			} else {
				node.Del(key)
			}
			return node, nil
		}
		if !node.Has(key) {
			return nil, fmt.Errorf("Invalid document change path")
		}
		child, e := changeAt(node.Get(key), path[1:], set, replacement)
		if e != nil {
			return nil, e
		}
		node.Set(key, child)
		return node, nil
	case []any:
		if key == "length" && len(path) == 1 && set {
			if !safeInt(replacement) || num(replacement) < 0 || num(replacement) > float64(len(node)) {
				return nil, fmt.Errorf("Invalid document array length")
			}
			return node[:int(num(replacement))], nil
		}
		index, e := strconv.Atoi(key)
		if e != nil || index < 0 || index > len(node) {
			return nil, fmt.Errorf("Invalid document array index")
		}
		if len(path) == 1 {
			if index == len(node) {
				if !set {
					return nil, fmt.Errorf("Invalid document array removal")
				}
				return append(node, replacement), nil
			}
			if set {
				node[index] = replacement
			} else {
				node[index] = nil
			}
			return node, nil
		}
		if index == len(node) {
			return nil, fmt.Errorf("Invalid document change path")
		}
		child, e := changeAt(node[index], path[1:], set, replacement)
		if e != nil {
			return nil, e
		}
		node[index] = child
		return node, nil
	}
	return nil, fmt.Errorf("Invalid document change target")
}
