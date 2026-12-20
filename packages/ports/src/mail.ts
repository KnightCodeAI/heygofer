export interface OutgoingMail {
	from: string;
	to: string;
	subject: string;
	text: string;
	headers?: Record<string, string>;
	replyTo?: string;
	attachments?: { filename: string; type: string; content: Uint8Array }[];
}

export interface MailSender {
	send(mail: OutgoingMail): Promise<{ messageId?: string; undelivered?: "bounced" | "suppressed" } | void>;
}
