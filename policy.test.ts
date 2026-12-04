import assert from "node:assert/strict";
import test from "node:test";
import { isReadOnlyCommand, readOnlyDecision } from "./policy.ts";

test("allows read-only inspection commands, chains and pipelines", () => {
	for (const command of [
		"ls -A /repo",
		"cd /repo && git diff main...HEAD --stat",
		"git -C /repo log --oneline -20",
		"git --no-pager show HEAD:src/a.ts",
		"rg -n 'foo|bar' src 2>/dev/null | head -50",
		'grep -rn "TODO" . ; wc -l src/*.ts',
		"find . -name '*.ts' -not -path './node_modules/*'",
		"git diff HEAD~1 2>&1 | tail -20",
		"git branch --show-current",
		"tail -n 20 log",
		"git log --oneline --stat",
		"sort a.txt | uniq -c",
		"cat 'file with $(no expansion).txt'",
	]) {
		assert.equal(isReadOnlyCommand(command), true, command);
	}
});

test("denies commands that can write, execute or hide execution", () => {
	for (const command of [
		"touch a",
		"cp a b",
		"rm -rf /repo",
		"git commit -m x",
		"git checkout -- .",
		"git -c core.pager=sh log",
		"git diff --output=/tmp/x",
		"git grep -O foo",
		"git branch -D main",
		"ls > files.txt",
		"echo $(rm -rf /)",
		'echo "$(touch x)"',
		"echo `touch x`",
		"cat a & rm b",
		"(cd /repo && rm a)",
		"find . -delete",
		"find . -exec rm {} ;",
		"rg --pre ./script foo",
		"sort -o out.txt in.txt",
		"uniq in.txt out.txt",
		"tree -ao out.txt",
		"file -C -m x",
		"find . \\\n-delete",
		"git log \\\n--output=/x",
		"git grep --open-files-in-pager='touch x' a",
		"sort --compress-program=x a",
		"rg --hostname-bin x foo",
		"git grep --open=touch foo",
		"git log --out=/x",
		"sort --o=/repo/file in",
		"sort --compress-prog=x a",
		"echo pwned | uniq - /repo/file",
		"echo a #'\ntouch x #'",
		'sort "-\\\no" out in',
		"tail -f log",
		"tail --follow=name log",
		"sed -i s/a/b/ f",
		"FOO=1 git log",
		"/usr/bin/cat a",
		"xargs rm < list",
		"cat 'unterminated",
		"",
	]) {
		assert.equal(isReadOnlyCommand(command), false, command);
	}
});

test("approves reads and searches, checks commands, denies everything else", () => {
	assert.equal(readOnlyDecision({ kind: "read", title: "File a.txt" }), true);
	assert.equal(readOnlyDecision({ kind: "search", title: "rg foo" }), true);
	assert.equal(readOnlyDecision({ kind: "execute", rawInput: { CommandLine: "git status" } }), true);
	assert.equal(readOnlyDecision({ kind: "execute", rawInput: { CommandLine: "git push" } }), false);
	assert.equal(readOnlyDecision({ kind: "execute", rawInput: {} }), false);
	assert.equal(readOnlyDecision({ kind: "edit", title: "a.txt" }), false);
	assert.equal(readOnlyDecision({ kind: "delete" }), false);
	assert.equal(readOnlyDecision({ kind: "fetch" }), false);
	assert.equal(readOnlyDecision({}), false);
});
