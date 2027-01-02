import type { AvatarColorName, AvatarShape } from "@heygofer/protocol";
import { useId, useRef } from "react";
import { useResolvedTheme } from "../../framework/theme.ts";
import { avatarColors } from "../../framework/tokens/tokens.ts";
import type { AvatarOptions, AvatarReaction } from "../../framework/avatar/driver.ts";
import { useAvatarDriver } from "../../framework/avatar/use-avatar.ts";
import type { Body } from "../../framework/avatar/motion.ts";
import type { AvatarState } from "../../framework/avatar/sequencer.ts";

export { AVATAR_STATES, type AvatarState, STATE_GROUPS } from "../../framework/avatar/sequencer.ts";

export const SHAPE_BODIES: Record<AvatarShape, Body> = {
	blob: "sphere",
	pebble: "pebble",
	bean: "bean",
	egg: "egg",
	squircle: "squircle",
	tablet: "tablet",
	capsule: "capsule",
	cylinder: "cylinder",
	hex: "hex",
	gem: "gem",
	crystal: "crystal",
	wedge: "wedge",
	shield: "shield",
	dome: "dome",
	arch: "arch",
	cloud: "cloud",
	teardrop: "teardrop",
	leaf: "leaf",
	square: "square",
	sparkle: "sparkle",
	clover: "clover",
	flower: "starFlower",
	heart: "heartChubby",
	house: "house",
	star: "star6",
};

export interface BotAvatarViewProps {
	shape: AvatarShape;
	color: AvatarColorName;
	state?: AvatarState;
	size: number;
	className?: string;
	isPlaying?: boolean;
	reaction?: AvatarReaction;
	isFollowingPointer?: boolean;
	pointerArea?: string;
	isInteractive?: boolean;
	hasOutline?: boolean;
	ink?: string;
}

export function BotAvatarView({
	shape,
	color,
	state = "idle",
	size,
	className,
	isPlaying,
	reaction,
	isFollowingPointer = true,
	pointerArea,
	isInteractive = true,
	hasOutline = false,
	ink,
}: BotAvatarViewProps) {
	const theme = useResolvedTheme();
	const id = `kb-avatar-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const host = useRef<HTMLSpanElement>(null);
	const options: AvatarOptions = {
		id,
		body: SHAPE_BODIES[shape],
		state,
		ink: ink ?? avatarColors[theme][color],
		size,
		isPlaying,
		reaction,
		isFollowingPointer,
		pointerArea,
		isInteractive,
		hasOutline,
	};
	useAvatarDriver(host, options);

	return (
		<span
			ref={host}
			data-avatar=""
			data-reaction={reaction?.state}
			className={className}
			aria-hidden
			style={{
				display: "inline-block",
				position: "relative",
				verticalAlign: "middle",
				width: size,
				height: size,
				lineHeight: 0,
			}}
		/>
	);
}
