import { BotSchema, ModelRefSchema, RoutineChainSchema, RoutineSchema, RoutineWatchSchema } from "../entities.ts";
import { RoutineColorSchema } from "../routine-colors.ts";
import { type Static, type TObject, type TProperties, type TSchema, Type } from "typebox";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/**
 * One HTTP call. Path params (`:name`) are the ids that name what the call acts on, and are fields of `request`; every
 * other field travels in the JSON body, never in the address. A GET takes nothing but its path params, so a read with
 * options (a search, a filter, a page) is a POST.
 */
export interface RouteDef<N extends string = string, Q extends TObject = TObject, S extends TSchema = TSchema> {
	readonly name: N;
	readonly method: HttpMethod;
	readonly path: string;
	readonly request: Q;
	readonly response: S;
	readonly description?: string;
}

export const route = <N extends string, Q extends TObject, S extends TSchema>(
	name: N,
	method: HttpMethod,
	path: string,
	request: Q,
	response: S,
	description?: string,
): RouteDef<N, Q, S> => ({ name, method, path, request, response, ...(description ? { description } : {}) });

export const Id = Type.String({ minLength: 1 });

export const Opt = <T extends TSchema>(schema: T) => Type.Optional(schema);

export const Obj = <P extends TProperties>(properties: P) => Type.Object(properties);

export const SeenMarks = Type.Integer({
	minimum: 0,
	description: "The unread number the screen had. Only so many marks are taken off; without it, all of them.",
});

export const None = Obj({});

export const Ok = Obj({ ok: Type.Literal(true) });

export const Url = Obj({ url: Type.String(), expiresAt: Opt(Type.Number()) });

export const BotFields = Type.Partial(
	Type.Pick(BotSchema, [
		"name",
		"purpose",
		"instructions",
		"model",
		"avatar",
		"approvals",
		"computerAccess",
		"notify",
		"preparation",
		"showTools",
		"disabledTools",
		"privateComputer",
		"sites",
		"caps",
		"suggestSkills",
		"finishCheck",
		"starters",
		"pinned",
		"sectionId",
	]),
).properties;

export const RequestId = Opt(
	Type.String({
		pattern: "^[0-9a-f]{8}-[0-9a-f-]{27}$",
		description: "A UUID the client keeps while it tries again: the same one never makes a second item.",
	}),
);

export const RoutineFields = {
	...Type.Pick(RoutineSchema, ["name", "prompt", "triggers", "grant", "active", "note", "tellOnly", "whenBusy"])
		.properties,
	color: Opt(RoutineColorSchema),
	model: Opt(Type.Union([ModelRefSchema, Type.Null()], { description: "Null goes back to the bot's model." })),
	endsAt: Opt(
		Type.Union([Type.Number(), Type.Null()], {
			description: "Null clears an end date or an outcome on update.",
		}),
	),
	until: Opt(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
	chain: Opt(
		Type.Union([RoutineChainSchema, Type.Null()], {
			description: "Its links to other routines and bots; null clears them.",
		}),
	),
	watch: Opt(Type.Union([RoutineWatchSchema, Type.Null()], { description: "What it watches; null stops watching." })),
};

export const SkillFields = {
	name: Type.String({ minLength: 1 }),
	description: Type.String(),
	content: Type.String(),
	ownerOnly: Opt(Type.Boolean()),
};

export const Selection = Type.Array(Type.Number());

export const SpeechProviderSchema = Type.Union(
	[
		Type.Literal("openai"),
		Type.Literal("elevenlabs"),
		Type.Literal("deepgram"),
		Type.Literal("cartesia"),
		Type.Literal("gemini"),
		Type.Literal("grok"),
		Type.Literal("fish"),
	],
	{ description: "The speech services a bot may speak with (and some hear with), each with the owner's own key." },
);

export type SpeechProviderName = Static<typeof SpeechProviderSchema>;
