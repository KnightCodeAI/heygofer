const KINDS =
	"api|access|client|secret|app|application|auth|oauth|bot|user|admin|account|service|private|public|project|personal|webhook|signing|session|database|db|refresh|bearer|test|new|real|actual|own";
const PRODUCTS =
	"openai|anthropic|claude|gemini|google|github|gitlab|slack|discord|telegram|stripe|notion|linear|aws|azure|cloudflare|openrouter|groq|mistral|elevenlabs|twilio|sendgrid|supabase|vercel";
const NOUNS = "key|token|secret|password|passcode|credentials?|value";
const PLAIN_WORD = "[a-z]{1,16}\\d{0,2}";

const FORMS = [
	`your(?:[-_ ](?:${KINDS}|${PRODUCTS})){0,4}[-_ ](?:${NOUNS})(?:[-_ ](?:goes[-_ ])?here)?`,
	`<${PLAIN_WORD}(?:[ _.|/-]{1,3}${PLAIN_WORD}){0,7}>`,
	`\\$\\{${PLAIN_WORD}(?:_${PLAIN_WORD}){0,7}\\}`,
	`(?<variable>\\$${PLAIN_WORD}(?:_${PLAIN_WORD}){0,7})`,
	"\\.{3,}|…",
	"x{3,}(?:[-_]x{3,}){0,7}",
	"change[-_]?me",
	"example",
].join("|");
const PLACEHOLDER = new RegExp(`(\\\\*["'\`]|)(?:${FORMS})\\1[\\\\"'\`.,;:!?()[\\]{}]*`, "iy");

export function isPlaceholder(text: string, start: number, end: number): boolean {
	PLACEHOLDER.lastIndex = start;
	const found = PLACEHOLDER.exec(text);
	if (!found || PLACEHOLDER.lastIndex < end) return false;
	const variable = found.groups?.["variable"] ?? "";
	return variable === variable.toUpperCase();
}
