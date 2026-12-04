// Read-only permission policy for agy tool calls.
// agy asks the client before reads and edits outside its workspace and before every shell command.
// Reads and searches are approved; a command is approved only if every part of it is a known
// read-only program with safe arguments. Everything else is denied.

const SIMPLE = new Set([
	"basename",
	"cat",
	"comm",
	"cut",
	"diff",
	"dirname",
	"du",
	"echo",
	"egrep",
	"fgrep",
	"grep",
	"head",
	"jq",
	"ls",
	"nl",
	"pwd",
	"readlink",
	"realpath",
	"stat",
	"tr",
	"true",
	"wc",
	"which",
]);

const GIT_READ = new Set([
	"blame",
	"cat-file",
	"describe",
	"diff",
	"diff-tree",
	"for-each-ref",
	"grep",
	"log",
	"ls-files",
	"ls-tree",
	"merge-base",
	"name-rev",
	"range-diff",
	"rev-list",
	"rev-parse",
	"shortlog",
	"show",
	"show-ref",
	"status",
]);

const GIT_BRANCH_LIST = new Set(["--show-current", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv"]);

const FIND_DENY = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);

// Redirections that cannot write anything.
const HARMLESS_REDIRECTS = [
	/(?<=^|[\s;&|])(?:[12]?>|&>)\s*\/dev\/null(?=$|[\s;&|])/g,
	/(?<=^|[\s;&|])2>&1(?=$|[\s;&|])/g,
];

/** The approved commands, for telling the agent. */
export const READ_ONLY_COMMANDS =
	`${[...SIMPLE, "cd", "find", "rg", "sort", "tail", "uniq"].sort().join(", ")} and git ` +
	`${[...GIT_READ].join(", ")}, branch --show-current`;

export interface PermissionToolCall {
	kind?: string;
	title?: string;
	rawInput?: unknown;
}

export function readOnlyDecision(toolCall: PermissionToolCall): boolean {
	if (toolCall.kind === "read" || toolCall.kind === "search") return true;
	if (toolCall.kind !== "execute") return false;
	const command = (toolCall.rawInput as { CommandLine?: unknown } | undefined)?.CommandLine;
	return typeof command === "string" && isReadOnlyCommand(command);
}

export function isReadOnlyCommand(line: string): boolean {
	const segments = splitCommand(line);
	return segments !== undefined && segments.length > 0 && segments.every(isReadOnlySegment);
}

/**
 * Splits a bash command line (agy runs commands with bash) into the words of each `;`, `&&`, `||` or `|` part,
 * or returns undefined for constructs it rejects.
 */
function splitCommand(line: string): string[][] | undefined {
	let text = line.trim();
	// Newlines separate commands and, after a backslash, vanish even inside double quotes.
	if (/[\n\r]/.test(text)) return undefined;
	for (const redirect of HARMLESS_REDIRECTS) text = text.replace(redirect, " ");

	const segments: string[][] = [];
	let words: string[] = [];
	let word: string | undefined;
	const endWord = () => {
		if (word !== undefined) words.push(word);
		word = undefined;
	};
	const endSegment = () => {
		endWord();
		if (words.length === 0) return false;
		segments.push(words);
		words = [];
		return true;
	};

	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === "'") {
			const end = text.indexOf("'", i + 1);
			if (end < 0) return undefined;
			word = (word ?? "") + text.slice(i + 1, end);
			i = end;
		} else if (c === '"') {
			word ??= "";
			for (i++; i < text.length && text[i] !== '"'; i++) {
				if (text[i] === "$" || text[i] === "`") return undefined;
				if (text[i] === "\\") i++;
				word += text[i] ?? "";
			}
			if (i >= text.length) return undefined;
		} else if (/\s/.test(c)) {
			endWord();
		} else if (c === ";") {
			if (!endSegment()) return undefined;
		} else if (c === "|" || c === "&") {
			if (text[i + 1] === c) i++;
			else if (c === "&") return undefined;
			if (!endSegment()) return undefined;
		} else if ("<>()`${}\\#".includes(c)) {
			return undefined;
		} else {
			word = (word ?? "") + c;
		}
	}
	if (!endSegment()) return undefined;
	return segments;
}

function isReadOnlySegment(words: string[]): boolean {
	const [command, ...args] = words as [string, ...string[]];
	if (command.includes("=") || command.includes("/")) return false;
	if (SIMPLE.has(command)) return true;
	switch (command) {
		case "cd":
			return args.length <= 1;
		case "sort":
			return !args.some((a) => isLongOption(a, ["output", "compress-program"]) || /^-[a-zA-Z]*o/.test(a));
		case "uniq":
			return args.filter((a) => a === "-" || !a.startsWith("-")).length <= 1;
		case "tail":
			return !args.some((a) => isLongOption(a, ["follow"]) || /^-[a-zA-Z0-9]*[fF]/.test(a));
		case "rg":
			return !args.some((a) => isLongOption(a, ["pre", "hostname-bin"]));
		case "find":
			return !args.some((a) => FIND_DENY.has(a));
		case "git":
			return isReadOnlyGit(args);
		default:
			return false;
	}
}

function isReadOnlyGit(args: string[]): boolean {
	let i = 0;
	while (args[i]?.startsWith("-")) {
		if (args[i] === "-C") i += 2;
		else if (args[i] === "--no-pager" || args[i] === "-P") i++;
		else return false;
	}
	const subcommand = args[i];
	const rest = args.slice(i + 1);
	if (subcommand === "branch") return rest.every((a) => GIT_BRANCH_LIST.has(a));
	if (subcommand === undefined || !GIT_READ.has(subcommand)) return false;
	return !rest.some(
		(a) =>
			isLongOption(a, ["output", "ext-diff", "open-files-in-pager"]) ||
			(subcommand === "grep" && /^-[a-zA-Z]*O/.test(a)),
	);
}

/** Whether `arg` names one of the long options, also abbreviated, as GNU getopt and git accept. */
function isLongOption(arg: string, names: string[]): boolean {
	if (!arg.startsWith("--")) return false;
	const name = arg.slice(2).split("=")[0]!;
	return name.length > 0 && names.some((n) => n.startsWith(name));
}
