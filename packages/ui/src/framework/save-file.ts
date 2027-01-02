export function saveFrom(url: string): void {
	const link = document.createElement("a");
	link.href = url;
	link.download = "";
	link.click();
}
