package identity

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSoulProposalsMatchCapturedTypeScript(t *testing.T) {
	replaySoulProposals(t, "proposals-predecessor.json", 102)
	replaySoulProposals(t, "proposal-drafts-predecessor.json", 48)
}
func replaySoulProposals(t *testing.T, file string, count int) {
	data, err := os.ReadFile("testdata/" + file)
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	cases := proposalObject(fixture).Get("cases").([]any)
	if len(cases) != count {
		t.Fatal("Missing predecessor cases")
	}
	for _, value := range cases {
		row := proposalObject(value)
		t.Run(row.Get("name").(string), func(t *testing.T) {
			q := j.New("domain", "soul-proposal", "op", "prepare-proposal", "original", row.Get("original"), "args", row.Get("args"), "voice", row.Get("voice"), "kind", row.Get("kind"))
			request := j.New("id", 1, "request", q)
			input := string(j.Encode(request))
			decoded, err := j.Decode(Handle([]byte(input)))
			if err != nil {
				t.Fatal(err)
			}
			reply := proposalObject(proposalObject(proposalObject(decoded).Get("reply")).Get("value"))
			if failure := proposalObject(row.Get("error")); failure != nil {
				if reply.Get("error") != failure.Get("message") {
					t.Fatalf("got %s; want %s", j.Encode(reply), j.Encode(failure))
				}
				if failure.Has("status") && reply.Get("code") != "SOUL_VALIDATION" {
					t.Fatal("Validation error lost its public class")
				}
			} else {
				if reply.Has("error") {
					t.Fatalf("Unexpected failure: %s", j.Encode(reply))
				}
				result := proposalObject(reply.Get("result"))
				actual := j.New("definition", result.Get("soulDefinition"), "view", result.Get("proposedView"), "changes", result.Get("changes"), "serialized", string(j.Encode(result.Get("soulDefinition"))))
				if !j.DeepEqual(actual, row.Get("value")) {
					t.Fatalf("got %s; want %s", j.Encode(actual), j.Encode(row.Get("value")))
				}
			}
			if string(j.Encode(request)) != input {
				t.Fatal("Proposal mutated its input")
			}
		})
	}
}

func TestSoulProposalUsesTrustedVoiceAndRetainsTheOtherVoice(t *testing.T) {
	for _, voice := range []string{"front", "subconscious"} {
		q := j.New("voice", voice, "original", j.New("soulDefinition", proposalCore("Original")), "args", j.New("voice", "subconscious", "modules", j.New(Core, "Proposed")))
		result, err := prepareSoulProposal(q)
		if err != nil {
			t.Fatal(err)
		}
		modules := proposalObject(proposalObject(result).Get("soulDefinition")).Get("modules")
		edited, untouched := Core, InnerCore
		if voice == "subconscious" {
			edited, untouched = InnerCore, Core
		}
		if proposalObject(modules).Get(edited) != "Proposed" || proposalObject(modules).Get(untouched) != "Original" {
			t.Fatalf("Voice isolation failed: %s", j.Encode(result))
		}
	}
}

func TestSoulProposalReviewRetainsLegacyIdentityText(t *testing.T) {
	value, err := prepareSoulProposal(j.New("voice", "front", "original", j.New("content", "Legacy identity"), "args", j.New("content", "Legacy identity")))
	if err != nil {
		t.Fatal(err)
	}
	result := proposalObject(value)
	if proposalObject(proposalObject(result.Get("currentView")).Get("modules")).Get(Core) != "Legacy identity" {
		t.Fatal("Review omitted the legacy identity")
	}
	if result.Get("changes") != "Added modules: none\nRemoved modules: none\nEdited modules: none" {
		t.Fatal("Unchanged legacy review was reported as an edit")
	}
}
