// Sites the user never wants as full-text notes, e.g. a newsletter.

/** The host of a URL, lower case and without "www.". Newsletters saved by email are newsletter://sender.com/… */
function hostOf(url: string): string {
	const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#\s:]+)/i.exec(url.trim());
	return (m?.[1] ?? '').toLowerCase().replace(/^www\./, '');
}

/** The hosts in a setting like "tldr.tech, https://www.example.com/news". */
export function parseSkipHosts(setting: string): ReadonlySet<string> {
	return new Set(setting.split(/[\s,;]+/).map(hostOf).filter(Boolean));
}

/**
 * The host must match exactly: a newsletter's tracking subdomain carries links
 * to other sites' articles, which are not the newsletter.
 */
export function isSkipped(url: string, hosts: ReadonlySet<string>): boolean {
	return hosts.size > 0 && hosts.has(hostOf(url));
}
