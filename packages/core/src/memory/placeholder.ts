const KINDS =
	"api|access|client|secret|app|application|auth|oauth|bot|user|admin|account|service|private|public|project|personal|webhook|signing|session|database|db|refresh|bearer|test|new|real|actual|own";
const PRODUCTS =
	"openai|anthropic|claude|gemini|google|github|gitlab|slack|discord|telegram|stripe|notion|linear|aws|azure|cloudflare|openrouter|groq|mistral|elevenlabs|twilio|sendgrid|supabase|vercel";
const NOUNS = "key|token|secret|password|passcode|credentials?|value";
const HERE = "(?:[-_ ](?:goes[-_ ])?here)?";
const VARIABLE = `(?:[a-z][a-z0-9]{0,15}_){0,7}(?:${NOUNS}|secret_key_base|pgpassword|mysql_pwd)(?:_?\\d{1,2})?(?!_)`;

const FORMS = [
	`your(?:[-_ ](?:${KINDS}|${PRODUCTS})){0,4}[-_ ](?:${NOUNS})${HERE}`,
	`<(?:[a-z]{1,16}[-_ ]){0,5}(?:${NOUNS})${HERE}>`,
	`\\$\\{${VARIABLE}\\}`,
	`(?<variable>\\$${VARIABLE})`,
	"\\.{3,}|…",
	"x{3,}(?:[-_]x{3,}){0,7}",
	"(?:sk|pk|rk|gh[opsu]|github_pat|xox[abp]|whsec|AIza|AKIA)(?:[-_](?:ant|proj|or|live|test))*[-_]?(?:\\.{3,}|…|x{3,64}(?:-x{3,64}){0,3})",
	`\\$\\{\\{\\s?(?:secrets|env|vars)\\.${VARIABLE}\\s?\\}\\}`,
	`process\\.env\\.${VARIABLE}`,
].join("|");
const PLACEHOLDER = new RegExp(`(?<quote>\\\\*["'\`]|)(?:Bearer\\s+)?(?:${FORMS})\\1(?![\\p{L}\\p{N}])`, "iuy");

const NO_VALUE = /^[\\"'`.,;:!?)\]}]+$/;
const NOTHING_MORE = /^[.,;:!?]*[^\S\r\n]*(?:$|[\r\n]|\\+[nr])/;
const STRING_ENDS = /^[.,;:!?]*(?:\\*["'`]|\s*[)\]}])/;
const NEXT_PAIR = /^\s*[,;&][\s{"'\\]*[\w.-]{1,64}[\\"']*\s*[:=]/;
const NEXT_WORD = /^[\s,;&|]/;
const LINE_END = /[\r\n]|\\+[nr]/;
const AROUND_WORD = /^[\\"'`.,;:!?#()[\]{}<>]+|[\\"'`.,;:!?#()[\]{}<>]+$/g;
const MAYBE_SECRET = /^(?=.*\d)(?=.*[a-z])[^-=/.:\\"'`][^=/.:\\"'`]{5,}$/i;
const RANDOM = /^(?![~./]|\w+:\/\/)(?=.*\d)(?=.*[a-z])(?=.*[A-Z])\S{16,}$/;
const FILE = /\.[a-z]{1,5}$/;
const PROGRAM = /^(?:python|pip|node|sha|base|oauth|http|ipv|utf-?)\d+$/i;
const ASSIGNED = /^[A-Z][A-Z0-9_]*=[\\"'`]*(?=.*\d)(?=.*[a-z])(?=.*[A-Z])(?![~./]|\w+:\/\/)\S{8,}$/;
const OTHER_NAME = /^[A-Z][A-Z0-9_]*=/;
const REST_OF_LINK = /[@&#][^\s"'`\\<>()[\]{}]*/y;
const PUT_IN = /^\W*(?:to|with|is|by|->|=>|=|→)\s+(["'`])(?!your|x{3}|\.{3})[^\s"'`=$<{]{4,}\1/i;

function realValueNear(rest: string): boolean {
	const line = rest.split(LINE_END, 1)[0]!;
	if (PUT_IN.test(line)) return true;
	const words = line.trim().split(/\s+/).slice(0, 4);
	return words
		.map((word) => word.replace(AROUND_WORD, ""))
		.some((word) => {
			if (OTHER_NAME.test(word)) return ASSIGNED.test(word) && !FILE.test(word);
			return (MAYBE_SECRET.test(word) && !PROGRAM.test(word)) || (RANDOM.test(word) && !FILE.test(word));
		});
}

export function isPlaceholder(text: string, start: number, end: number): boolean {
	if (NO_VALUE.test(text.slice(start, end))) return !realValueNear(text.slice(end, end + 200));
	PLACEHOLDER.lastIndex = start;
	const found = PLACEHOLDER.exec(text);
	if (!found) return false;
	const { quote = "", variable = "" } = found.groups ?? {};
	if (variable !== variable.toUpperCase()) return false;
	const after = PLACEHOLDER.lastIndex;
	if (/[^\\"'`.,;:!?()[\]{}]/.test(text.slice(after, end))) return false;
	REST_OF_LINK.lastIndex = after;
	const link = REST_OF_LINK.test(text) ? REST_OF_LINK.lastIndex : after;
	const rest = text.slice(link, link + 200);
	if (NOTHING_MORE.test(rest) || NEXT_PAIR.test(rest)) return true;
	const assigned = link > after || /=\s*$/.test(text.slice(Math.max(0, start - 8), start));
	const wordAfter = NEXT_WORD.test(rest) && (quote !== "" || !/^your\S* /i.test(found[0]));
	return (STRING_ENDS.test(rest) || (assigned && wordAfter)) && !realValueNear(rest);
}
