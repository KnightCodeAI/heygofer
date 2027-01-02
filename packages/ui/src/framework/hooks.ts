import {
	type Dispatch,
	type FocusEvent,
	useCallback,
	type RefObject,
	type SetStateAction,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";

type Listenable = EventTarget;

export const pageWindow: Window | null = typeof window === "undefined" ? null : window;
export const pageDocument: Document | null = typeof document === "undefined" ? null : document;

export function useLatest<T>(value: T): RefObject<T> {
	const ref = useRef(value);
	useLayoutEffect(() => {
		ref.current = value;
	});
	return ref;
}

type Handler = (...given: never[]) => unknown;
type HandlersOf<T> = { [Name in keyof T as NonNullable<T[Name]> extends Handler ? Name : never]: T[Name] };

export function useSteady<T extends object>(handlers: T): HandlersOf<T> {
	const latest = useLatest(handlers);
	const names = Object.keys(handlers)
		.filter((name) => typeof handlers[name as keyof T] === "function")
		.join();
	return useMemo(() => {
		const steady = Object.fromEntries(
			names
				.split(",")
				.filter(Boolean)
				.map((name) => [
					name,
					(...given: unknown[]) =>
						(latest.current as Record<string, (...args: unknown[]) => unknown>)[name]?.(...given),
				]),
		);
		return steady as HandlersOf<T>;
	}, [names, latest]);
}

export function useEventListener<E extends Event = Event>(
	target: Listenable | RefObject<HTMLElement | null> | null | undefined,
	type: string,
	handler: (event: E) => void,
	options?: AddEventListenerOptions,
): void {
	const latest = useLatest(handler);
	const capture = options?.capture ?? false;
	const passive = options?.passive;
	const once = options?.once ?? false;
	useEffect(() => {
		const element = target && "current" in target ? target.current : target;
		if (!element) return;
		const listener = (event: Event) => latest.current(event as E);
		element.addEventListener(type, listener, { capture, passive, once });
		return () => element.removeEventListener(type, listener, { capture });
	}, [target, type, capture, passive, once, latest]);
}

export function useLeave<E extends HTMLElement>(
	onLeave: (gone: boolean) => void,
): { onFocus: (event: FocusEvent<E>) => void; onBlur: () => void } {
	const latest = useLatest(onLeave);
	const focused = useRef<E>(null);
	useLayoutEffect(
		() => () => {
			const element = focused.current;
			queueMicrotask(() => element && !element.isConnected && latest.current(true));
		},
		[latest],
	);
	return {
		onFocus: (event) => {
			focused.current = event.currentTarget;
		},
		onBlur: () => {
			focused.current = null;
			onLeave(false);
		},
	};
}

export function usePointerMoved(): () => boolean {
	const last = useRef<{ x: number; y: number; moved: boolean }>(undefined);
	useEventListener<MouseEvent>(
		pageWindow,
		"mousemove",
		({ clientX: x, clientY: y }) => {
			const from = last.current;
			last.current = { x, y, moved: from !== undefined && (from.x !== x || from.y !== y) };
		},
		{ capture: true },
	);
	useEventListener<MouseEvent>(
		pageWindow,
		"mouseover",
		({ target }) => {
			if (target instanceof HTMLIFrameElement) last.current = undefined;
		},
		{ capture: true },
	);
	const forget = () => {
		last.current = undefined;
	};
	useEventListener(pageWindow, "blur", forget);
	useEventListener(pageWindow, "focus", forget);
	return () => last.current?.moved === true;
}

export function useInterval(callback: () => void, ms: number | null): void {
	const latest = useLatest(callback);
	useEffect(() => {
		if (ms === null) return;
		const id = setInterval(() => latest.current(), ms);
		return () => clearInterval(id);
	}, [ms, latest]);
}

export function useStayed(key: string | undefined, ms: number): boolean {
	const [stayed, setStayed] = useState<string>();
	useEffect(() => {
		if (key === undefined) return;
		const id = setTimeout(() => setStayed(key), ms);
		return () => {
			clearTimeout(id);
			setStayed(undefined);
		};
	}, [key, ms]);
	return key !== undefined && stayed === key;
}

export function useTimeout(callback: () => void, ms: number | null): void {
	const latest = useLatest(callback);
	useEffect(() => {
		if (ms === null) return;
		const id = setTimeout(() => latest.current(), ms);
		return () => clearTimeout(id);
	}, [ms, latest]);
}

export function useMediaQuery(query: string): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const list = matchMedia(query);
			list.addEventListener("change", onChange);
			return () => list.removeEventListener("change", onChange);
		},
		() => matchMedia(query).matches,
		() => false,
	);
}

export function useResizeObserver(
	ref: RefObject<Element | null>,
	callback: (entry: ResizeObserverEntry) => void,
): void {
	const latest = useLatest(callback);
	useEffect(() => {
		const element = ref.current;
		if (!element) return;
		const observer = new ResizeObserver((entries) => {
			for (const entry of entries) latest.current(entry);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [ref, latest]);
}

export function useLayoutChanges(callback: () => void, active: boolean): void {
	const latest = useLatest(callback);
	useEffect(() => {
		if (!active || !pageWindow || !pageDocument) return;
		let frame = 0;
		const schedule = () => {
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				latest.current();
			});
		};
		const mutations = new MutationObserver(schedule);
		mutations.observe(pageDocument.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["data-state", "class", "hidden"],
		});
		pageWindow.addEventListener("resize", schedule);
		pageDocument.addEventListener("transitionend", schedule, true);
		pageDocument.addEventListener("animationend", schedule, true);
		return () => {
			cancelAnimationFrame(frame);
			mutations.disconnect();
			pageWindow?.removeEventListener("resize", schedule);
			pageDocument?.removeEventListener("transitionend", schedule, true);
			pageDocument?.removeEventListener("animationend", schedule, true);
		};
	}, [active, latest]);
}

export function useAnimationFrame(tick: (now: number) => boolean | void, running: boolean): void {
	const latest = useLatest(tick);
	useEffect(() => {
		if (!running) return;
		let frame = requestAnimationFrame(function step(now) {
			if (latest.current(now) === false) return;
			frame = requestAnimationFrame(step);
		});
		return () => cancelAnimationFrame(frame);
	}, [running, latest]);
}

export function useDerivedState<T>(value: T, deps: readonly unknown[] = [value]): [T, Dispatch<SetStateAction<T>>] {
	const [state, setState] = useState(value);
	const [seen, setSeen] = useState(deps);
	if (deps.length !== seen.length || deps.some((dep, index) => !Object.is(dep, seen[index]))) {
		setSeen(deps);
		setState(value);
		return [value, setState];
	}
	return [state, setState];
}

export function useLayoutMeasure<E extends Element>(
	target: E | RefObject<E | null> | null | undefined,
	measure: (element: E) => void | (() => void),
	deps?: readonly unknown[],
): void {
	const latest = useLatest(measure);
	useLayoutEffect(
		() => {
			const element = target && "current" in target ? target.current : target;
			if (element) return latest.current(element);
		},
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- the caller's deps decide when to measure; none means every render
		deps && [target, latest, ...deps],
	);
}

export function useMoment(ms = 1500): [boolean, () => void] {
	const [isOn, setOn] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const poke = useCallback(() => {
		setOn(true);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setOn(false), ms);
	}, [ms]);
	return [isOn, poke];
}

export interface PromiseState<T> {
	data?: T;
	error?: unknown;
	loading: boolean;
	retry: () => void;
}

const sameDeps = (a: readonly unknown[] | null, b: readonly unknown[] | null) =>
	a === b || (a !== null && b !== null && a.length === b.length && a.every((dep, index) => Object.is(dep, b[index])));

export function usePromise<T>(
	load: (signal: AbortSignal) => Promise<T>,
	deps: readonly unknown[] | null,
): PromiseState<T> {
	const latest = useLatest(load);
	const [current, setCurrent] = useState(deps);
	if (!sameDeps(current, deps)) setCurrent(deps);
	const [attempt, setAttempt] = useState(0);
	const [result, setResult] = useState<{
		data?: T;
		error?: unknown;
		deps?: readonly unknown[] | null;
		attempt?: number;
	}>({});
	useEffect(() => {
		if (current === null) return;
		const controller = new AbortController();
		latest.current(controller.signal).then(
			(data) => controller.signal.aborted || setResult({ data, deps: current, attempt }),
			(error: unknown) =>
				controller.signal.aborted || setResult((was) => ({ data: was.data, error, deps: current, attempt })),
		);
		return () => controller.abort();
	}, [current, attempt, latest]);
	const settled = result.deps === current && result.attempt === attempt;
	const retry = useCallback(() => setAttempt((count) => count + 1), []);
	return { data: result.data, error: settled ? result.error : undefined, loading: current !== null && !settled, retry };
}

export function useFollowBox(layer: RefObject<HTMLElement | null>, target: HTMLElement | null): void {
	useLayoutEffect(() => {
		const element = layer.current;
		if (!element || !target) return;
		const clips: Element[] = [];
		for (let at = target.parentElement; at && at !== document.body; at = at.parentElement)
			if (getComputedStyle(at).overflow !== "visible") clips.push(at);
		let last = "";
		let next = 0;
		const follow = () => {
			next = requestAnimationFrame(follow);
			const frame = target.getBoundingClientRect();
			let { top, right, bottom, left } = frame;
			for (const clip of clips) {
				const box = clip.getBoundingClientRect();
				top = Math.max(top, box.top);
				right = Math.min(right, box.right);
				bottom = Math.min(bottom, box.bottom);
				left = Math.max(left, box.left);
			}
			const inset = [top - frame.top, frame.right - right, frame.bottom - bottom, left - frame.left].map((edge) =>
				Math.max(0, edge),
			);
			const key = `${frame.left},${frame.top},${frame.width},${frame.height},${inset}`;
			if (key === last) return;
			last = key;
			// left/top, not a transform: layout snaps them to pixels, so what is laid over stays as sharp as in place.
			element.style.left = `${frame.left}px`;
			element.style.top = `${frame.top}px`;
			element.style.width = `${frame.width}px`;
			element.style.height = `${frame.height}px`;
			element.style.clipPath = inset.some((edge) => edge > 0)
				? `inset(${inset.map((edge) => `${edge}px`).join(" ")})`
				: "";
		};
		follow();
		return () => cancelAnimationFrame(next);
	}, [layer, target]);
}

export function usePostMessage(
	frame: RefObject<HTMLIFrameElement | null>,
	origin: string | null,
	message: unknown,
): void {
	const text = JSON.stringify(message);
	useEffect(() => {
		if (origin !== null) frame.current?.contentWindow?.postMessage(JSON.parse(text) as unknown, origin);
	}, [frame, origin, text]);
}

export function useUnmount(callback: () => void): void {
	const latest = useLatest(callback);
	useEffect(() => () => latest.current(), [latest]);
}

export function useFlip(
	target: () => HTMLElement | null | undefined,
	key: unknown,
	options: { duration: number; easing: (element: HTMLElement) => string },
): void {
	const last = useRef<{ key: unknown; box: DOMRect | null }>({ key, box: null });
	useLayoutEffect(() => {
		const element = target();
		const box = element?.getBoundingClientRect() ?? null;
		const was = last.current;
		last.current = { key, box };
		if (Object.is(was.key, key) || !was.box || !box || !element || typeof element.animate !== "function") return;
		if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		const dx = was.box.left - box.left;
		const dy = was.box.top - box.top;
		if (!dx && !dy) return;
		element.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
			duration: options.duration,
			easing: options.easing(element),
		});
	});
}
