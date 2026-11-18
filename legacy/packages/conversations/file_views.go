package conversations

import (
	"crypto/sha256"
	"fmt"
	"github.com/aristath/go-storage/jsonvalue"
	"strings"
)

func Raw(directory, id string) (*Object, error) {
	path, e := Path(directory, id)
	if e != nil {
		return nil, e
	}
	text, e := readText(path)
	if e != nil {
		return nil, e
	}
	return New("text", text, "sha256", fmt.Sprintf("%x", sha256.Sum256([]byte(text)))), nil
}
func characterCount(text string) int {
	count := 0
	for len(text) > 0 {
		_, size := wtfRune(text)
		text = text[size:]
		count++
	}
	return count
}
func FilePage(text string, offset, maximum, budget float64) (*Object, error) {
	if !safeInt(offset) || offset < 0 || !safeInt(maximum) || maximum < 1 || maximum > 16000 {
		return nil, fmt.Errorf("Invalid file page")
	}
	byteLimit := max(0, int(budget)-1024)
	start, end := len(text), len(text)
	total, count, bytes := 0, 0, 0
	accepting := true
	for index := 0; index < len(text); {
		_, size := wtfRune(text[index:])
		if total == int(offset) {
			start, end = index, index
		}
		if total >= int(offset) && accepting {
			n := len(jsonvalue.UTF8(text[index : index+size]))
			if count == int(maximum) || bytes+n > byteLimit {
				accepting = false
			} else {
				bytes += n
				end = index + size
				count++
			}
		}
		index += size
		total++
	}
	if count == 0 && int(offset) < total {
		return nil, fmt.Errorf("File read budget is too small")
	}
	next := offset + float64(count)
	var continuation any
	if next < float64(total) {
		continuation = next
	}
	return New("text", strings.Clone(text[start:end]), "offset", offset, "endOffset", next, "totalCharacters", total, "nextOffset", continuation), nil
}
func indexUnits(text, query []uint16, start int) int {
	if start > len(text) {
		start = len(text)
	}
	for i := start; i+len(query) <= len(text); i++ {
		match := true
		for j := range query {
			if text[i+j] != query[j] {
				match = false
				break
			}
		}
		if match {
			return i
		}
	}
	return -1
}
func FileSearch(text, query string, limit int) []any {
	units := codeUnits(lower(text))
	needle := codeUnits(lower(query))
	matches := []any{}
	start := 0
	for len(matches) < limit {
		index := indexUnits(units, needle, start)
		if index < 0 {
			break
		}
		from := max(0, index-160)
		matches = append(matches, New("offset", characterCount(sliceUTF16(text, 0, from)), "text", sliceUTF16(text, from, index+len(needle)+240)))
		start = index + max(1, len(needle))
	}
	return matches
}
