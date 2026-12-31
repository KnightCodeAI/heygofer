export function cleanSchema(schema: unknown): unknown {
	return clean(inlineRefs(schema));
}

type SchemaNode = Record<string, unknown>;
const isSchemaNode = (value: unknown): value is SchemaNode =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const REF_DEPTH = 4;
const REF_NODES_MAX = 5_000;

const DATA_KEYS = new Set(["const", "default", "enum", "examples"]);
const NAMED_SCHEMAS = new Set(["properties", "patternProperties", "dependentSchemas"]);

export function inlineRefs(schema: unknown): unknown {
	if (!isSchemaNode(schema) || !JSON.stringify(schema).includes('"$ref"')) return schema;
	const budget = { nodes: 0 };
	const target = (ref: string): unknown => {
		if (ref === "#") return schema;
		if (!ref.startsWith("#/")) return undefined;
		let node: unknown = schema;
		for (const part of ref.slice(2).split("/"))
			node = isSchemaNode(node) ? node[decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
		return node;
	};
	const walk = (node: unknown, depth: number): unknown => {
		if (++budget.nodes > REF_NODES_MAX) return {};
		if (Array.isArray(node)) return node.map((item) => walk(item, depth));
		if (!isSchemaNode(node)) return node;
		if (typeof node.$ref === "string") {
			const found = target(node.$ref);
			const { $ref: _ref, ...beside } = node;
			if (depth >= REF_DEPTH || !isSchemaNode(found)) return walk(beside, depth);
			const { $defs: _defs, definitions: _definitions, ...referenced } = found;
			return walk({ ...referenced, ...beside }, depth + 1);
		}
		const out: SchemaNode = {};
		for (const [key, value] of Object.entries(node)) {
			if (DATA_KEYS.has(key)) out[key] = value;
			else if (NAMED_SCHEMAS.has(key) && isSchemaNode(value))
				out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, walk(sub, depth)]));
			else out[key] = walk(value, depth);
		}
		return out;
	};
	const { $defs: _defs, definitions: _definitions, ...root } = schema;
	return walk(root, 0);
}

function clean(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(clean);
	if (!schema || typeof schema !== "object") return schema;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
		if (key === "pattern" && typeof value === "string" && !compiles(value)) continue;
		if (key === "patternProperties" && value && typeof value === "object") {
			const kept = Object.fromEntries(
				Object.entries(value)
					.filter(([pattern]) => compiles(pattern))
					.map(([pattern, sub]) => [pattern, clean(sub)]),
			);
			if (Object.keys(kept).length > 0) out[key] = kept;
			continue;
		}
		out[key] = clean(value);
	}
	return out;
}

function compiles(pattern: string): boolean {
	try {
		new RegExp(pattern, "u");
		return true;
	} catch {
		return false;
	}
}
