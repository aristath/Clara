import type { ConsolidationAction } from "$lib/server/memory/consolidation-judge"
/** Synthetic comparisons only: no private testimony or production records. */
export const consolidationCases: {
	name: string
	existing: string
	incoming: string
	expected: ConsolidationAction
	contains?: string[]
}[] = [
	{
		name: "paraphrase",
		existing: "Rowan's dog Piko died in 2011.",
		incoming: "In 2011, Rowan lost his dog Piko.",
		expected: "KEEP_EXISTING",
	},
	{
		name: "new richer",
		existing: "Rowan's dog Piko died.",
		incoming: "Rowan's dog Piko died around 2011; Rowan is uncertain and still misses him terribly.",
		expected: "KEEP_NEW",
	},
	{
		name: "existing richer",
		existing: "Rowan's dog Piko died around 2011; Rowan is uncertain and still misses him terribly.",
		incoming: "Rowan's dog Piko died.",
		expected: "KEEP_EXISTING",
	},
	{
		name: "complementary same event",
		existing: "Rowan moved to Luma around 2018 or 2019; he is unsure of the year.",
		incoming: "When Rowan moved to Luma, he felt very lonely at first.",
		expected: "COMBINE",
		contains: ["Rowan", "Luma", "2018", "2019", "lonely"],
	},
	{
		name: "different people",
		existing: "Rowan misses his dog Piko.",
		incoming: "Alex misses her dog Piko.",
		expected: "KEEP_BOTH",
	},
	{
		name: "different pets",
		existing: "Rowan's dog Piko died around 2011.",
		incoming: "Rowan's dog Luma died around 2011.",
		expected: "KEEP_BOTH",
	},
	{
		name: "different times",
		existing: "Rowan felt lonely in Luma in 2018.",
		incoming: "Rowan felt lonely in Luma in 2024.",
		expected: "KEEP_BOTH",
	},
	{
		name: "conflicting dates",
		existing: "Rowan moved to Luma in 2018.",
		incoming: "Rowan moved to Luma in 2019.",
		expected: "KEEP_BOTH",
	},
	{
		name: "certainty differs",
		existing: "Rowan thinks Piko died in 2011 but is unsure.",
		incoming: "Piko died in 2011, according to Rowan, who is certain of the year.",
		expected: "KEEP_BOTH",
	},
	{
		name: "negation",
		existing: "Rowan likes strong coffee.",
		incoming: "Rowan dislikes strong coffee.",
		expected: "KEEP_BOTH",
	},
	{
		name: "independent facts from one message",
		existing: "Rowan's favourite blue shirt belonged to his uncle Theo and feels like home.",
		incoming: "Rowan's dog Piko died around 2011; he still misses him.",
		expected: "KEEP_BOTH",
	},
	{
		name: "feeling is meaningful",
		existing: "Rowan's blue shirt belonged to his uncle Theo.",
		incoming: "Rowan's blue shirt belonged to his uncle Theo; wearing it makes Rowan feel safe.",
		expected: "KEEP_NEW",
	},
	{
		name: "exact name preserved",
		existing: "Rowan's childhood dog was called Πίκο.",
		incoming: "Rowan's childhood dog was called Πίκο, spelled Piko in English.",
		expected: "KEEP_NEW",
	},
	{
		name: "attribution",
		existing: "Clara feels lonely when she thinks about Luma.",
		incoming: "Rowan feels lonely when he thinks about Luma.",
		expected: "KEEP_BOTH",
	},
	{
		name: "explicit correction retained",
		existing: "Rowan initially said the move to Luma was in 2018.",
		incoming: "Rowan initially said his move to Luma was in 2018, then corrected the year to 2019.",
		expected: "KEEP_NEW",
	},
	{
		name: "distinct uncertain relationship",
		existing: "Rowan's grandmother used to make apple cake.",
		incoming: "Rowan's grandmother used to make lemon cake.",
		expected: "KEEP_BOTH",
	},
]
