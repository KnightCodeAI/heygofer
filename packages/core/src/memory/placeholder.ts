const NOUN = "(?:key|token|secret|password|passcode|credentials?|value)";
const WORDS = `(?:[a-z]{1,16}[-_ ]){0,5}${NOUN}(?:[-_ ](?:goes[-_ ])?here)?`;
const VARIABLE = `(?<variable>(?:[a-z][a-z0-9]{0,15}_){0,7}(?:${NOUN}|secret_key_base|pgpassword|mysql_pwd)(?:_?\\d{1,2})?)(?!\\w)`;

const PLACEHOLDERS = [
	`your[-_ ]${WORDS}`,
	`<${WORDS}>`,
	"(?:[a-z]{1,10}[-_.]){0,4}[a-z]{0,10}?(?:\\.{3,}|…|x{3,64}(?:[-_]x{3,64}){0,7})",
	`\\$${VARIABLE}`,
	`\\$\\{(?:\\{\\s?(?:secrets|env|vars)\\.)?${VARIABLE}\\s?\\}{1,2}`,
	`process\\.env\\.${VARIABLE}`,
	`os\\.environ\\[\\\\*["']${VARIABLE}\\\\*["']\\]`,
].map((form) => new RegExp(`(\\\\*["'\`]|)${form}\\1(?![\\p{L}\\p{N}])`, "iuy"));

const PUNCTUATION = /^[\\"'`.,;:!?()[\]{}-]*$/;

export function isPlaceholder(text: string, start: number, end: number): boolean {
	if (PUNCTUATION.test(text.slice(start, end))) return true;
	return PLACEHOLDERS.some((form) => {
		form.lastIndex = start;
		const variable = form.exec(text)?.groups?.variable ?? "";
		return (
			form.lastIndex > start && variable === variable.toUpperCase() && PUNCTUATION.test(text.slice(form.lastIndex, end))
		);
	});
}
