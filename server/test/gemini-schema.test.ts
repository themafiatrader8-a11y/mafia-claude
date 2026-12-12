import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { geminiAdapter } from '../src/providers/gemini.js';
import { geminiRefusals, geminiSchemaProblems, geminiSkips, toGeminiDeclaration, toGeminiDeclarations } from '../src/providers/gemini-schema.js';
import { BUILTIN_TOOLS } from '../src/tools/registry.js';

/** Schemas seen in real MCP servers that Gemini refuses as-is. */
const NASTY: Record<string, any> = {
  // The phone bug: a property literally named "title"/"default" was stripped as if it were a keyword,
  // so `required: ["title"]` pointed at nothing → "required[0]: property is not defined".
  keyword_named_props: { type: 'object', properties: { title: { type: 'string' }, default: { type: 'boolean' }, examples: { type: 'array', items: { type: 'string' } } }, required: ['title', 'default'] },
  required_missing: { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'ghost', 'ghost', 7] },
  refs: {
    type: 'object', $schema: 'http://json-schema.org/draft-07/schema#',
    properties: { page: { $ref: '#/$defs/Page' }, filter: { $ref: '#/definitions/Filter' }, missing: { $ref: '#/$defs/Nope' } },
    $defs: { Page: { type: 'object', properties: { size: { type: 'integer', default: 10 } }, required: ['size'] } },
    definitions: { Filter: { type: 'string', enum: ['a', 'b'] } },
  },
  recursive: { type: 'object', properties: { node: { $ref: '#/$defs/Node' } }, $defs: { Node: { type: 'object', properties: { child: { $ref: '#/$defs/Node' }, v: { type: 'string' } } } } },
  unions: { type: 'object', properties: {
    id: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
    maybe: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    multi: { type: ['string', 'null'] },
    both: { allOf: [{ type: 'object', properties: { x: { type: 'string' } }, required: ['x'] }, { properties: { y: { type: 'number' } } }] },
    c: { const: 'fixed' },
  } },
  weird_keywords: { type: 'object', additionalProperties: false, properties: {
    url: { type: 'string', format: 'uri', pattern: '^https', minLength: 3 }, when: { type: 'string', format: 'date-time' },
    n: { type: 'number', exclusiveMinimum: 0, multipleOf: 2, format: 'weird' }, tags: { type: 'array', uniqueItems: true, items: { type: 'string', examples: ['x'] } },
    map: { type: 'object', additionalProperties: { type: 'string' } }, nums: { type: 'integer', enum: [1, 2, 3] }, flags: { enum: [true, false] },
  }, patternProperties: { '^x-': {} }, if: {}, then: {}, not: {} },
  no_type_no_items: { properties: { list: { type: 'array' }, tuple: { type: 'array', items: [{ type: 'number' }] }, anything: {}, yes: true } },
  empty: {},
  empty_object: { type: 'object', properties: {}, required: ['x'] },
  not_object: { type: 'string' },
  null_schema: null,
};

describe('Gemini tool schema conversion', () => {
  it('converts every nasty schema into one Gemini accepts', () => {
    for (const [name, schema] of Object.entries(NASTY)) {
      const r = toGeminiDeclaration({ name, description: 'd', schema });
      expect(r.problem, name).toBeUndefined();
      if (r.decl!.parameters) expect(geminiSchemaProblems(r.decl!.parameters), name).toEqual([]);
    }
  });

  it('keeps properties named like keywords (the "property is not defined" bug)', () => {
    const p = toGeminiDeclaration({ name: 't', description: '', schema: NASTY.keyword_named_props }).decl!.parameters!;
    expect(Object.keys(p.properties)).toEqual(['title', 'default', 'examples']);
    expect(p.required).toEqual(['title', 'default']);
  });

  it('drops required names that are not properties', () => {
    const p = toGeminiDeclaration({ name: 't', description: '', schema: NASTY.required_missing }).decl!.parameters!;
    expect(p.required).toEqual(['a']);
  });

  it('resolves $ref, flattens unions, keeps nullable', () => {
    const r = toGeminiDeclaration({ name: 't', description: '', schema: NASTY.refs }).decl!.parameters!;
    expect(r.properties.page).toEqual({ type: 'object', properties: { size: { type: 'integer' } }, required: ['size'] });
    expect(r.properties.filter).toEqual({ type: 'string', enum: ['a', 'b'] });
    expect(r.properties.missing.type).toBe('string');
    const u = toGeminiDeclaration({ name: 't', description: '', schema: NASTY.unions }).decl!.parameters!;
    expect(u.properties.id.type).toBe('string');
    expect(u.properties.maybe).toEqual({ type: 'string', nullable: true });
    expect(u.properties.multi).toEqual({ type: 'string', nullable: true });
    expect(u.properties.both.required).toEqual(['x']);
    expect(Object.keys(u.properties.both.properties)).toEqual(['x', 'y']);
    expect(u.properties.c).toEqual({ type: 'string', enum: ['fixed'] });
    const rec = toGeminiDeclaration({ name: 't', description: '', schema: NASTY.recursive });
    expect(rec.decl).toBeTruthy();
  });

  it('removes keywords Gemini rejects and fixes arrays/enums', () => {
    const p = toGeminiDeclaration({ name: 't', description: '', schema: NASTY.weird_keywords }).decl!.parameters!;
    expect(p.properties.url).toEqual({ type: 'string' });
    expect(p.properties.when).toEqual({ type: 'string', format: 'date-time' });
    expect(p.properties.n).toEqual({ type: 'number' });
    expect(p.properties.nums.enum).toBeUndefined();
    expect(p.properties.nums.description).toContain('1, 2, 3');
    expect(p.properties.flags.type).toBe('boolean');
    const a = toGeminiDeclaration({ name: 't', description: '', schema: NASTY.no_type_no_items }).decl!.parameters!;
    expect(a.properties.list.items).toEqual({ type: 'string' });
    expect(a.properties.tuple.items).toEqual({ type: 'number' });
  });

  it('leaves out parameters for tools without inputs', () => {
    for (const k of ['empty', 'empty_object', 'not_object', 'null_schema']) {
      expect(toGeminiDeclaration({ name: 't', description: 'd', schema: NASTY[k] }).decl!.parameters, k).toBeUndefined();
    }
  });

  it('drops only tools that cannot be sent (bad names, duplicates) and reports them', () => {
    const { decls, warnings } = toGeminiDeclarations([
      { name: 'good', description: '', schema: NASTY.refs },
      { name: '9bad name!', description: '', schema: {} },
      { name: 'good', description: '', schema: {} },
    ]);
    expect(decls.map((d) => d.name)).toEqual(['good']);
    expect(warnings.filter((w) => w.dropped).map((w) => w.message)).toEqual([expect.stringContaining('name'), 'duplicate tool name']);
  });

  it('every built-in tool converts cleanly and keeps all its properties', () => {
    for (const t of BUILTIN_TOOLS) {
      const r = toGeminiDeclaration({ name: t.id, description: t.description, schema: t.schema });
      expect(r.problem, t.id).toBeUndefined();
      expect(Object.keys(r.decl!.parameters?.properties ?? {}), t.id).toEqual(Object.keys((t.schema as any).properties ?? {}));
    }
  });
});

describe('Gemini adapter safety net', () => {
  let server: http.Server;
  let base = '';
  const bodies: any[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        bodies.push(body);
        const decls = body.tools?.[0]?.functionDeclarations ?? [];
        const i = decls.findIndex((d: any) => d.name === 'evil' || (d.name === 'opaque' && decls.length));
        if (i >= 0) {
          res.writeHead(400, { 'content-type': 'application/json' });
          const msg = decls[i].name === 'evil'
            ? `* GenerateContentRequest.tools[0].function_declarations[${i}].parameters.required[0]: property is not defined\n`
            : '* GenerateContentRequest.tools[0]: invalid schema';
          res.end(JSON.stringify({ error: { code: 400, message: msg, status: 'INVALID_ARGUMENT' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: `ok with ${decls.length} tools` }] }, finishReason: 'STOP' }] })}\n\n`);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const run = async (tools: any[]) => {
    let text = '';
    for await (const ev of geminiAdapter.stream({ baseUrl: base, apiKey: 'k' } as any, { model: 'gemini-3.8-flash', system: '', messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }] as any, tools, maxTokens: 100 } as any)) {
      if (ev.type === 'text') text += ev.delta;
    }
    return text;
  };

  it('retries once without the tool Gemini names, then skips it next time', async () => {
    bodies.length = 0;
    const tools = [{ name: 'a', description: '', schema: NASTY.refs }, { name: 'evil', description: '', schema: { type: 'object', properties: { x: { type: 'string' } } } }, { name: 'b', description: '', schema: {} }];
    expect(await run(tools)).toBe('ok with 2 tools');
    expect(bodies).toHaveLength(2);
    expect(bodies[1].tools[0].functionDeclarations.map((d: any) => d.name)).toEqual(['a', 'b']);
    expect(geminiSkips('evil')).toBe(true);
    expect(geminiRefusals().get('evil')!.message).toContain('property is not defined');
    bodies.length = 0;
    expect(await run(tools)).toBe('ok with 2 tools');
    expect(bodies).toHaveLength(1); // no failing first call any more
  });

  it('retries with no tools when Gemini does not say which tool', async () => {
    bodies.length = 0;
    expect(await run([{ name: 'opaque', description: '', schema: {} }, { name: 'c', description: '', schema: {} }])).toBe('ok with 0 tools');
    expect(bodies[1].tools).toBeUndefined();
    expect(geminiSkips('c')).toBe(false); // not blamed for later requests
  });
});
