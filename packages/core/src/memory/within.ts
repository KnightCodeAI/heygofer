interface State {
	next: Map<number, State>;
	shorter: State | undefined;
	word: string | undefined;
	shorterWord: State | undefined;
	seenIn: number;
}

const ONE_BY_ONE = 4;

const state = (shorter?: State): State => ({
	next: new Map(),
	shorter,
	word: undefined,
	shorterWord: undefined,
	seenIn: -1,
});

function statesOf(words: readonly string[]): State {
	const root = state();
	for (const word of words) {
		let at = root;
		for (let index = 0; index < word.length; index++) {
			const code = word.charCodeAt(index);
			let next = at.next.get(code);
			if (!next) at.next.set(code, (next = state(root)));
			at = next;
		}
		at.word = word;
	}
	const queue = [...root.next.values()];
	for (const from of queue) {
		from.shorterWord = from.shorter?.word === undefined ? from.shorter?.shorterWord : from.shorter;
		for (const [code, to] of from.next) {
			let shorter = from.shorter;
			while (shorter && !shorter.next.has(code)) shorter = shorter.shorter;
			to.shorter = shorter?.next.get(code) ?? root;
			queue.push(to);
		}
	}
	return root;
}

export function holdingWithin(texts: readonly string[], words: readonly string[]): Map<string, number[]> {
	const holding = new Map(words.map((word) => [word, [] as number[]]));
	if (words.length <= ONE_BY_ONE) {
		for (const [word, found] of holding)
			for (const [index, text] of texts.entries()) if (text.includes(word)) found.push(index);
		return holding;
	}
	const root = statesOf(words);
	for (const [index, text] of texts.entries()) {
		let at = root;
		for (let place = 0; place < text.length; place++) {
			const code = text.charCodeAt(place);
			let next = at.next.get(code);
			while (!next && at.shorter) {
				at = at.shorter;
				next = at.next.get(code);
			}
			at = next ?? root;
			for (
				let held = at.word === undefined ? at.shorterWord : at;
				held && held.seenIn !== index;
				held = held.shorterWord
			) {
				held.seenIn = index;
				holding.get(held.word!)!.push(index);
			}
		}
	}
	return holding;
}
