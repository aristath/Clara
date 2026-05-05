import { describe, it, expect } from 'vitest';
import { substitute } from './substitute';

describe('substitute — step output references', () => {
	it('expands {{id.output}} when present', () => {
		const out = new Map([['fetch', 'hello world']]);
		expect(substitute('Got: {{fetch.output}}', out)).toBe('Got: hello world');
	});

	it('leaves {{id.output}} untouched when missing', () => {
		expect(substitute('{{missing.output}}', new Map())).toBe('{{missing.output}}');
	});

	it('expands hyphenated step ids', () => {
		const out = new Map([['my-step', 'X']]);
		expect(substitute('{{my-step.output}}', out)).toBe('X');
	});

	it('expands {{id.json}} as a JSON string literal', () => {
		const out = new Map([['query', 'Example Company "moat" $pipeline']]);
		expect(substitute('q = {{query.json}}', out)).toBe('q = "Example Company \\"moat\\" $pipeline"');
	});

	it('expands JSON fields from step output', () => {
		const out = new Map([['save-thesis', '{"memory":"2026-05-05 | EXAMPLE.US | thesis | durable","count":2}']]);
		expect(substitute('{{save-thesis.memory}} / {{save-thesis.count}}', out)).toBe('2026-05-05 | EXAMPLE.US | thesis | durable / 2');
	});

	it('expands JSON fields from step output as JSON literals', () => {
		const out = new Map([['save-thesis', '{"memory":"Example Company \\"moat\\"","tags":["a","b"]}']]);
		expect(substitute('m = {{save-thesis.memory.json}}; t = {{save-thesis.tags.json}}', out)).toBe('m = "Example Company \\"moat\\""; t = ["a","b"]');
	});

	it('leaves {{id.json}} untouched when missing', () => {
		expect(substitute('{{missing.json}}', new Map())).toBe('{{missing.json}}');
	});
});

describe('substitute — innermost item', () => {
	it('replaces {{item}} with the raw string when stack is non-empty', () => {
		expect(substitute('{{item}}', new Map(), ['raw-string'])).toBe('raw-string');
	});

	it('leaves {{item}} untouched when stack is empty', () => {
		expect(substitute('{{item}}', new Map(), [])).toBe('{{item}}');
	});

	it('replaces {{item.field}} with parsed JSON value', () => {
		expect(
			substitute('{{item.symbol}}', new Map(), ['{"symbol":"AAPL","name":"Apple"}']),
		).toBe('AAPL');
	});

	it('JSON-stringifies non-string fields', () => {
		expect(
			substitute('{{item.tags}}', new Map(), ['{"tags":["a","b"]}']),
		).toBe('["a","b"]');
	});

	it('expands {{item.field.json}} as a JSON literal', () => {
		expect(
			substitute('name = {{item.name.json}}', new Map(), ['{"name":"Example Company \\"SE\\""}']),
		).toBe('name = "Example Company \\"SE\\""');
	});

	it('expands {{item.json}} as a JSON string literal of the raw item', () => {
		expect(substitute('item = {{item.json}}', new Map(), ['{"symbol":"AAPL"}'])).toBe('item = "{\\"symbol\\":\\"AAPL\\"}"');
	});

	it('leaves {{item.field}} untouched when not JSON', () => {
		expect(substitute('{{item.symbol}}', new Map(), ['plain'])).toBe('{{item.symbol}}');
	});

	it('leaves {{item.missing}} untouched when field absent', () => {
		expect(
			substitute('{{item.missing}}', new Map(), ['{"symbol":"AAPL"}']),
		).toBe('{{item.missing}}');
	});
});

describe('substitute — outer items', () => {
	const security = '{"symbol":"AAPL","name":"Apple"}';
	const article = '{"url":"https://example.com/x","title":"Foo"}';
	const stack = [article, security]; // innermost-first

	it('{{outer.item.field}} accesses the parent loop', () => {
		expect(substitute('{{outer.item.symbol}}', new Map(), stack)).toBe('AAPL');
	});

	it('{{item.field}} still accesses the innermost loop', () => {
		expect(substitute('{{item.url}}', new Map(), stack)).toBe('https://example.com/x');
	});

	it('a single string can mix inner and outer', () => {
		const tpl = '{{outer.item.symbol}} — read {{item.url}}';
		expect(substitute(tpl, new Map(), stack)).toBe('AAPL — read https://example.com/x');
	});

	it('{{outer.outer.item.field}} walks two levels', () => {
		const grand = '{"region":"EU"}';
		const stack2 = [article, security, grand];
		expect(substitute('{{outer.outer.item.region}}', new Map(), stack2)).toBe('EU');
	});

	it('{{outer.item}} returns the raw string', () => {
		expect(substitute('{{outer.item}}', new Map(), stack)).toBe(security);
	});

	it('leaves {{outer.item.field}} untouched when stack too shallow', () => {
		expect(
			substitute('{{outer.item.symbol}}', new Map(), [article]),
		).toBe('{{outer.item.symbol}}');
	});
});

describe('substitute — coexistence with output references', () => {
	it('does not mistakenly expand {{item.output}} as a step ref', () => {
		// {{item.output}} is not a documented token; it should remain as-is
		const out = new Map([['item', 'should-not-be-used']]);
		const tpl = '{{item.output}}';
		// `id === "item"` is short-circuited; the {{item.field}} pass sees
		// `field === "output"`. Neither matches, so the literal stays.
		expect(substitute(tpl, out, [])).toBe('{{item.output}}');
	});

	it('handles outputs and items in the same template', () => {
		const out = new Map([['date', '2026-05-01']]);
		const tpl = '{{date.output}} | {{item.symbol}} | {{outer.item.region}}';
		const stack = ['{"symbol":"AAPL"}', '{"region":"EU"}'];
		expect(substitute(tpl, out, stack)).toBe('2026-05-01 | AAPL | EU');
	});
});
