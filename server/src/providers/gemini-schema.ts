/**
 * Converts any JSON Schema (built-in tools, MCP connectors) into the OpenAPI subset that Gemini's
 * function declarations accept, and checks the result. A tool that still cannot be sent is left out
 * of Gemini requests instead of failing the whole chat.
 *
 * Gemini rejects: $ref/$defs, oneOf/allOf/not, const, additionalProperties, type arrays, enums on
 * non-string types, arrays without items, `required` names that are not in `properties`
 * ("property is not defined"), and some `format`s.
 */

type Json = Record<string, any>;

const STRING_FORMATS = new Set(['enum', 'date-time']);
const NUMBER_FORMATS = new Set(['float', 'double', 'int32', 'int64']);
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
const MAX_DEPTH = 12;
const DESC_MAX = 1000;

export const GEMINI_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;

interface Ctx { defs: Json; seen: Set<string>; depth: number; notes: string[] }

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function resolveRef(ref: string, ctx: Ctx): Json | undefined {
  const m = ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
  if (!m) return undefined;
  const name = decodeURIComponent(m[1]).replace(/~1/g, '/').replace(/~0/g, '~');
  return isObj(ctx.defs[name]) ? ctx.defs[name] : undefined;
}

/** Merge allOf parts into one schema (properties + required combined). */
function mergeAllOf(s: Json): Json {
  const out: Json = { ...s };
  delete out.allOf;
  for (const part of s.allOf as unknown[]) {
    if (!isObj(part)) continue;
    for (const [k, v] of Object.entries(part)) {
      if (k === 'properties' && isObj(v)) out.properties = { ...(out.properties ?? {}), ...v };
      else if (k === 'required' && Array.isArray(v)) out.required = [...(out.required ?? []), ...v];
      else if (!(k in out)) out[k] = v;
    }
  }
  return out;
}

function inferType(s: Json): string {
  if (isObj(s.properties)) return 'object';
  if (s.items !== undefined) return 'array';
  if (Array.isArray(s.enum)) {
    const vals = s.enum.filter((x: unknown) => x !== null);
    if (vals.length && vals.every((x: unknown) => typeof x === 'boolean')) return 'boolean';
    if (vals.length && vals.every((x: unknown) => Number.isInteger(x))) return 'integer';
    if (vals.length && vals.every((x: unknown) => typeof x === 'number')) return 'number';
  }
  return 'string';
}

function conv(input: unknown, ctx: Ctx, where: string): Json {
  if (input === true || input === undefined || input === null) return { type: 'string' };
  if (input === false || !isObj(input)) return { type: 'string' };
  if (ctx.depth > MAX_DEPTH) { ctx.notes.push(`${where}: nested too deep, simplified`); return { type: 'string', description: 'JSON value as text' }; }
  let s: Json = input;

  if (typeof s.$ref === 'string') {
    if (ctx.seen.has(s.$ref)) { ctx.notes.push(`${where}: recursive $ref simplified`); return { type: 'string', description: `${s.description ?? ''} (JSON as text)`.trim() }; }
    const target = resolveRef(s.$ref, ctx);
    if (!target) { ctx.notes.push(`${where}: unknown $ref ${s.$ref}`); return { type: 'string', ...(s.description ? { description: String(s.description) } : {}) }; }
    const { $ref, ...rest } = s;
    const sub: Ctx = { ...ctx, seen: new Set([...ctx.seen, $ref]) };
    return conv({ ...target, ...rest }, sub, where);
  }
  if (Array.isArray(s.allOf)) s = mergeAllOf(s);

  // oneOf / anyOf: keep the first usable variant (null variant = nullable).
  const union = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined;
  let nullable = s.nullable === true;
  if (union) {
    const variants = union.filter((v: unknown) => !(isObj(v) && v.type === 'null'));
    if (variants.length !== union.length) nullable = true;
    const { anyOf, oneOf, ...rest } = s;
    if (variants.length > 1) ctx.notes.push(`${where}: ${anyOf ? 'anyOf' : 'oneOf'} reduced to its first option`);
    const pick = variants.find((v: unknown) => isObj(v) && (v.type === 'object' || v.properties)) ?? variants[0];
    const merged = isObj(pick) ? { ...pick, ...rest, description: rest.description ?? pick.description } : rest;
    const out = conv(merged, ctx, where);
    if (nullable) out.nullable = true;
    return out;
  }

  let type: any = s.type;
  if (Array.isArray(type)) {
    if (type.includes('null')) nullable = true;
    type = type.find((t: string) => t !== 'null');
  }
  if ('const' in s && !Array.isArray(s.enum)) s = { ...s, enum: [s.const] };
  if (type === 'null' || typeof type !== 'string' || !TYPES.has(type)) type = inferType(s);

  const out: Json = { type };
  if (typeof s.description === 'string' && s.description) out.description = s.description.slice(0, DESC_MAX);
  else if (typeof s.title === 'string' && s.title) out.description = s.title.slice(0, DESC_MAX);
  if (nullable) out.nullable = true;

  if (Array.isArray(s.enum)) {
    const vals = [...new Set(s.enum.filter((x: unknown) => x !== null && typeof x !== 'object').map(String))];
    if (type === 'string' && vals.length) out.enum = vals;
    else if (vals.length) out.description = `${out.description ? `${out.description} ` : ''}Allowed values: ${vals.join(', ')}`.slice(0, DESC_MAX);
  }
  if (typeof s.format === 'string') {
    if ((type === 'string' && STRING_FORMATS.has(s.format) && (s.format !== 'enum' || out.enum)) || ((type === 'number' || type === 'integer') && NUMBER_FORMATS.has(s.format))) out.format = s.format;
  }
  for (const k of type === 'string' ? [] : type === 'array' ? ['minItems', 'maxItems'] : type === 'number' || type === 'integer' ? ['minimum', 'maximum'] : []) {
    if (typeof s[k] === 'number' && Number.isFinite(s[k])) out[k] = s[k];
  }

  if (type === 'array') {
    const items = Array.isArray(s.items) ? s.items[0] : s.items;
    out.items = conv(items ?? { type: 'string' }, { ...ctx, depth: ctx.depth + 1 }, `${where}.items`);
  }
  if (type === 'object') {
    const props: Json = {};
    if (isObj(s.properties)) {
      for (const [name, sub] of Object.entries(s.properties)) {
        // Property names are data, never keywords: a property called "title" or "default" stays.
        props[name] = conv(sub, { ...ctx, depth: ctx.depth + 1 }, `${where}.${name}`);
      }
    }
    if (Object.keys(props).length) {
      out.properties = props;
      const req = Array.isArray(s.required) ? [...new Set(s.required.filter((r: unknown): r is string => typeof r === 'string'))] : [];
      const ok = req.filter((r) => r in props);
      if (ok.length !== req.length) ctx.notes.push(`${where}: dropped required ${req.filter((r) => !(r in props)).join(', ')} (not a property)`);
      if (ok.length) out.required = ok;
    } else if (Array.isArray(s.required) && s.required.length) {
      ctx.notes.push(`${where}: dropped required ${s.required.join(', ')} (no properties)`);
    }
    // A free-form nested object (e.g. a headers map) stays `type: object` without properties: Gemini accepts that.
  }
  return out;
}

/** Check a converted schema against Gemini's rules. Returns problems (empty = fine). */
export function geminiSchemaProblems(s: unknown, where = 'parameters'): string[] {
  const p: string[] = [];
  if (!isObj(s)) return [`${where}: not an object`];
  const allowed = new Set(['type', 'description', 'nullable', 'enum', 'format', 'properties', 'required', 'items', 'minItems', 'maxItems', 'minimum', 'maximum']);
  for (const k of Object.keys(s)) if (!allowed.has(k)) p.push(`${where}: unsupported keyword ${k}`);
  if (!TYPES.has(s.type)) p.push(`${where}: bad type ${JSON.stringify(s.type)}`);
  if (s.enum && (s.type !== 'string' || !Array.isArray(s.enum) || !s.enum.every((x: unknown) => typeof x === 'string'))) p.push(`${where}: enum only allowed on strings`);
  if (s.type === 'array') { if (!isObj(s.items)) p.push(`${where}: array without items`); else p.push(...geminiSchemaProblems(s.items, `${where}.items`)); }
  if (s.properties !== undefined) {
    if (!isObj(s.properties)) p.push(`${where}: properties not an object`);
    else for (const [k, v] of Object.entries(s.properties)) p.push(...geminiSchemaProblems(v, `${where}.${k}`));
  }
  if (s.required !== undefined) {
    if (!Array.isArray(s.required)) p.push(`${where}: required not a list`);
    else for (const r of s.required) if (!isObj(s.properties) || !(r in s.properties)) p.push(`${where}: required "${r}" is not defined`);
  }
  return p;
}

export interface GeminiDecl { name: string; description: string; parameters?: Json }
export interface ToolSchemaWarning { tool: string; dropped: boolean; message: string }

/** One tool → Gemini function declaration (or null + reason when it cannot be sent). */
export function toGeminiDeclaration(t: { name: string; description: string; schema: unknown }): { decl: GeminiDecl | null; notes: string[]; problem?: string } {
  if (!GEMINI_NAME.test(t.name)) return { decl: null, notes: [], problem: 'tool name has characters Gemini does not allow' };
  const notes: string[] = [];
  let params: Json;
  try {
    const raw = isObj(t.schema) ? t.schema : {};
    params = conv({ ...raw, type: 'object' }, { defs: { ...(isObj(raw.definitions) ? raw.definitions : {}), ...(isObj(raw.$defs) ? raw.$defs : {}) }, seen: new Set(), depth: 0, notes }, 'parameters');
  } catch (e: any) {
    return { decl: null, notes, problem: `schema could not be converted (${String(e?.message ?? e).slice(0, 100)})` };
  }
  const decl: GeminiDecl = { name: t.name, description: String(t.description ?? '').slice(0, 1024) || t.name };
  // A tool without inputs: leave parameters out (an OBJECT with no properties is rejected).
  if (params.properties) {
    const problems = geminiSchemaProblems(params);
    if (problems.length) return { decl: null, notes, problem: problems.slice(0, 3).join('; ') };
    decl.parameters = params;
  }
  return { decl, notes };
}

/** All tools → declarations; bad ones are left out and reported. */
export function toGeminiDeclarations(tools: { name: string; description: string; schema: unknown }[]): { decls: GeminiDecl[]; warnings: ToolSchemaWarning[] } {
  const decls: GeminiDecl[] = [];
  const warnings: ToolSchemaWarning[] = [];
  const names = new Set<string>();
  for (const t of tools) {
    const r = toGeminiDeclaration(t);
    if (!r.decl) { warnings.push({ tool: t.name, dropped: true, message: r.problem ?? 'unsupported schema' }); continue; }
    if (names.has(r.decl.name)) { warnings.push({ tool: t.name, dropped: true, message: 'duplicate tool name' }); continue; }
    names.add(r.decl.name);
    decls.push(r.decl);
    if (r.notes.length) warnings.push({ tool: t.name, dropped: false, message: `adjusted for Gemini: ${r.notes.slice(0, 3).join('; ')}` });
  }
  return { decls, warnings };
}

/** Tools Gemini itself refused at runtime (recorded so Settings can show them). */
const refused = new Map<string, { message: string; at: number; sticky: boolean }>();
const SKIP_MS = 24 * 3600_000;
/** sticky = Gemini named this exact tool, so leave it out of the next requests too (for a day). */
export function recordGeminiRefusal(tool: string, message: string, sticky = true): void {
  refused.set(tool, { message: message.slice(0, 300), at: Date.now(), sticky });
  if (refused.size > 500) refused.delete(refused.keys().next().value!);
}
export function geminiRefusals(): Map<string, { message: string; at: number; sticky: boolean }> { return refused; }
export function geminiSkips(name: string): boolean {
  const r = refused.get(name);
  return !!r && r.sticky && Date.now() - r.at < SKIP_MS;
}

/** From a Gemini 400 message, which declaration index failed (e.g. "function_declarations[15]"). */
export function failedDeclarationIndex(message: string): number | undefined {
  const m = message.match(/function_?declarations\[(\d+)\]/i);
  return m ? Number(m[1]) : undefined;
}
