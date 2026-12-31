const KINDS =
	"api|access|client|secret|app|application|auth|oauth|bot|user|admin|account|service|private|public|project|personal|webhook|signing|session|database|db|refresh|bearer|test|new|real|actual|own";
const PRODUCTS =
	"openai|anthropic|claude|gemini|google|github|gitlab|slack|discord|telegram|stripe|notion|linear|aws|azure|cloudflare|openrouter|groq|mistral|elevenlabs|twilio|sendgrid|supabase|vercel";
const NOUNS = "key|token|secret|password|passcode|credentials?|value";
const HERE = "(?:[-_ ](?:goes[-_ ])?here)?";
const VARIABLE = `(?:[a-z]{1,16}_){0,7}(?:${NOUNS})(?:_\\d{1,2})?`;

const FORMS = [
	`your(?:[-_ ](?:${KINDS}|${PRODUCTS})){0,4}[-_ ](?:${NOUNS})${HERE}`,
	`<(?:[a-z]{1,16}[-_ ]){0,5}(?:${NOUNS})${HERE}>`,
	`\\$\\{${VARIABLE}\\}`,
	`(?<variable>\\$${VARIABLE})`,
	"\\.{3,}|…",
	"x{3,}(?:[-_]x{3,}){0,7}",
].join("|");
const PLACEHOLDER = new RegExp(`(?<quote>\\\\*["'\`]|)(?:${FORMS})\\1(?![\\p{L}\\p{N}])`, "iuy");

const NOTHING_MORE = /^[.,;:!?]*[^\S\r\n]*(?:$|[\r\n]|\\+[nr])/;
const STRING_ENDS = /^[.,;:!?]*(?:\\*["'`]|\s*[)\]}])/;
const NEXT_PAIR = /^\s*[,;&][\s{"'\\]*[\w.-]{1,64}[\\"']*\s*[:=]/;
const NEXT_WORD = /^[\s,;&|]/;

export function isPlaceholder(text: string, start: number, end: number): boolean {
	PLACEHOLDER.lastIndex = start;
	const found = PLACEHOLDER.exec(text);
	if (!found) return false;
	const { quote = "", variable = "" } = found.groups ?? {};
	if (variable !== variable.toUpperCase()) return false;
	const after = PLACEHOLDER.lastIndex;
	if (/[^\\"'`.,;:!?()[\]{}]/.test(text.slice(after, end))) return false;
	const rest = text.slice(after, after + 200);
	if (NOTHING_MORE.test(rest) || STRING_ENDS.test(rest) || NEXT_PAIR.test(rest)) return true;
	const assigned = /=\s*$/.test(text.slice(Math.max(0, start - 8), start));
	return assigned && NEXT_WORD.test(rest) && (quote !== "" || !/^your\S* /i.test(found[0]));
}
