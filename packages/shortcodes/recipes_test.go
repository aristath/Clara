package shortcodes

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"testing"
)

func TestRecipePredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/domain.json")
	if err != nil {
		t.Fatal(err)
	}
	root, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range array(object(root).Get("operations")) {
		op := object(entry)
		name := text(op.Get("name"))
		args := array(op.Get("args"))
		var value any
		var e error
		switch name {
		case "recipeName":
			value, e = RecipeName(text(args[0]))
		case "validateRecipe":
			value, e = ValidateRecipe(text(args[0]), args[1])
		case "resolveProperties":
			value = ResolveProperties(object(args[0]), object(args[1]))
		case "resolveArguments":
			value = ResolveArguments(object(args[0]), object(args[1]), text(args[2]))
		case "targetInvocation":
			value = TargetInvocation(object(args[0]), object(args[1]), text(args[2]))
		default:
			continue
		}
		actual := j.New("value", value)
		if e != nil {
			actual = j.New("error", e.Error())
		}
		if !j.DeepEqual(actual, op.Get("expected")) {
			t.Fatalf("%s %s: got %s expected %s", name, j.Encode(args), j.Encode(actual), j.Encode(op.Get("expected")))
		}
	}
}
