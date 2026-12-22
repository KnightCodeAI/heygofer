import type { CredentialStore } from "@knightcode/ai";
import { speakable } from "@heygofer/core/voice";
import { hearingProvider, transcribeAudio } from "./transcribe.ts";
import { OPENAI_VOICES, SPEECH_PROVIDERS, type SpeechProviderId, speechProviders } from "./providers.ts";

export { LiveCallBusy, LiveCalls, type LiveCallsDeps, type OpenedBySignIn } from "./live-calls.ts";
export { LiveSessionError } from "./live-call.ts";
export { SPEECH_PROVIDERS, type SpeechProviderId } from "./providers.ts";

export const VOICES = OPENAI_VOICES;
export type Voice = (typeof VOICES)[number];

export const SPEAK_MAX_CHARS = 4_000;

export interface VoiceConfig {
	credentials(accountId: string): CredentialStore;
	apiUrl?: string;
}

const NOTE_ORDER: readonly SpeechProviderId[] = ["openai", "elevenlabs", "deepgram", "grok"];
const HEARING_ORDER: readonly SpeechProviderId[] = ["deepgram", "elevenlabs", "fish", "cartesia"];

export class NoVoiceKey extends Error {}

const keyOf = async (store: CredentialStore, provider: string) => {
	const credential = (await store.read(provider).catch(() => undefined)) as { type?: string; key?: string } | undefined;
	return credential?.type === "api_key" && credential.key ? credential.key : undefined;
};
const openAiKey = (store: CredentialStore) => keyOf(store, "openai");

export function voice(config: VoiceConfig) {
	const providers = speechProviders(config.apiUrl ? { test: config.apiUrl } : {});
	const keyFor = (store: CredentialStore, id: SpeechProviderId) => keyOf(store, providers[id].credential);
	return {
		async status(accountId: string): Promise<{
			hears: boolean;
			speaks: boolean;
			voices: readonly Voice[];
			providers: { id: SpeechProviderId; name: string; connected: boolean; voices: { id: string; name: string }[] }[];
		}> {
			const store = config.credentials(accountId);
			const listed = await Promise.all(
				SPEECH_PROVIDERS.map(async (id) => {
					const key = await keyFor(store, id);
					return {
						id,
						name: providers[id].name,
						connected: key !== undefined,
						voices: key ? await providers[id].voices(key).catch(() => []) : [],
					};
				}),
			);
			const hearsElsewhere = HEARING_ORDER.some((id) => listed.find((item) => item.id === id)?.connected);
			return {
				hears: (await hearingProvider(config, accountId)) !== undefined || hearsElsewhere,
				speaks: listed.some((item) => item.connected),
				voices: VOICES,
				providers: listed,
			};
		},
		async connect(accountId: string, id: SpeechProviderId, apiKey: string): Promise<void> {
			const key = apiKey.trim();
			const checked = await providers[id].check(key);
			if (checked !== true) throw new NoVoiceKey(checked);
			await config.credentials(accountId).modify(providers[id].credential, async () => ({ type: "api_key", key }));
		},
		async disconnect(accountId: string, id: SpeechProviderId): Promise<void> {
			await config.credentials(accountId).delete(providers[id].credential);
		},
		liveKey: async (accountId: string) => openAiKey(config.credentials(accountId)),
		async transcribe(accountId: string, body: Uint8Array, mime: string, language?: string): Promise<string> {
			if (await hearingProvider(config, accountId))
				return transcribeAudio(config, accountId, { name: "Voice.wav", mime, body }, language);
			const store = config.credentials(accountId);
			for (const id of HEARING_ORDER) {
				const key = await keyFor(store, id);
				if (key) return providers[id].hear!(key, body, mime, language);
			}
			throw new NoVoiceKey(
				"Talking to your bots uses your own AI key. Add an OpenAI, Groq, OpenRouter, Deepgram, ElevenLabs, Cartesia or Fish Audio key.",
			);
		},
		async speak(
			accountId: string,
			text: string,
			voiceName?: string,
			speed?: number,
			provider?: SpeechProviderId,
		): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
			const store = config.credentials(accountId);
			let chosen: { id: SpeechProviderId; key: string } | undefined;
			for (const id of provider ? [provider] : NOTE_ORDER) {
				const key = await keyFor(store, id);
				if (key) {
					chosen = { id, key };
					break;
				}
			}
			if (!chosen)
				throw new NoVoiceKey(
					provider
						? `This voice uses your own ${providers[provider].name} key. Add it in the bot's Advanced tab, under Voice chat.`
						: "Spoken audio uses your own key for a speech service (OpenAI, ElevenLabs, Deepgram or Grok). Add one, or pick this computer's voice.",
				);
			const said = speakable(text).slice(0, SPEAK_MAX_CHARS);
			if (!said) return undefined;
			return providers[chosen.id].speak(chosen.key, said, provider ? voiceName : undefined, speed);
		},
	};
}

export type BotsVoice = ReturnType<typeof voice>;
