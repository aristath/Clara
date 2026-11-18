package identity

import (
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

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
