import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	MemoryStore,
	RequestContractEngine,
	gitApprovedPaths,
	gitBuildApprovedTree,
	gitDir,
	validateAndApproveRequest,
} from "../src/index.js"

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function initScratchRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-tree-")))
	git(dir, ["init", "-b", "main"])
	git(dir, ["config", "user.name", "Test User"])
	git(dir, ["config", "user.email", "test@localhost"])
	// The global core.hooksPath would refuse the commits of the scratch repo.
	git(dir, ["config", "core.hooksPath", "/dev/null"])
	writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
	git(dir, ["add", "README.md"])
	git(dir, ["commit", "-m", "initial"])
	return dir
}

test("a scratch file outside the repository does not break the approval tree", (t) => {
	const repo = initScratchRepo()
	const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-scratch-")))
	t.after(() => {
		rmSync(repo, { recursive: true, force: true })
		rmSync(scratchDir, { recursive: true, force: true })
	})
	const scratch = join(scratchDir, "recover_tasks.mjs")
	writeFileSync(scratch, "scratch\n", "utf8")

	writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")

	// The session record names the scratch file; the approval covers the repository path.
	const paths = gitApprovedPaths(repo, ["agent.txt", scratch])
	assert.deepEqual(paths, ["agent.txt"])
	const tree = gitBuildApprovedTree(repo, paths)

	// The tree holds the repository path; the scratch file contributes nothing.
	git(repo, ["add", "-A", "--", "agent.txt"])
	assert.equal(tree, git(repo, ["write-tree"]).trim())
})

test("only the paths inside the repository are approved", (t) => {
	const repo = initScratchRepo()
	t.after(() => rmSync(repo, { recursive: true, force: true }))

	const outside = join(repo, "..", "outside.txt")
	writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")
	assert.deepEqual(gitApprovedPaths(repo, [outside, "../elsewhere/file.txt", "agent.txt"]), ["agent.txt"])
	// An absolute path inside the repository is a repository path.
	assert.deepEqual(gitApprovedPaths(repo, [join(repo, "agent.txt")]), [join(repo, "agent.txt")])
})

test("a path that git refuses carries no content of the commit", (t) => {
	const repo = initScratchRepo()
	t.after(() => rmSync(repo, { recursive: true, force: true }))

	// A path that git does not know and that is not on the disk.
	assert.deepEqual(gitApprovedPaths(repo, ["$TMPIDX", "never-written.txt"]), [])
	// A path that git ignores cannot be staged.
	writeFileSync(join(repo, ".gitignore"), "ignored.txt\n", "utf8")
	writeFileSync(join(repo, "ignored.txt"), "ignored\n", "utf8")
	assert.deepEqual(gitApprovedPaths(repo, ["ignored.txt"]), [])
	// A file that is gone from the working tree still counts - the commit may delete it.
	unlinkSync(join(repo, "README.md"))
	assert.deepEqual(gitApprovedPaths(repo, ["README.md"]), ["README.md"])
})

test("a request that touched only scratch files approves nothing", (t) => {
	const repo = initScratchRepo()
	const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-scratch-")))
	t.after(() => {
		rmSync(repo, { recursive: true, force: true })
		rmSync(scratchDir, { recursive: true, force: true })
	})
	const scratch = join(scratchDir, "notes.mjs")
	writeFileSync(scratch, "scratch\n", "utf8")

	assert.deepEqual(gitApprovedPaths(repo, [scratch]), [])
})

test("D13: shared validateAndApproveRequest binds commit approval for judgement-needed", async (t) => {
	const repo = initScratchRepo()
	t.after(() => rmSync(repo, { recursive: true, force: true }))
	const target = join(repo, "feature.txt")
	writeFileSync(target, "work in progress\n", "utf8")

	const store = new MemoryStore()
	const engine = new RequestContractEngine(store)
	await engine.recordPrompt({ session: "ses_judge", prompt: "Update feature.txt", repo })
	const reading = await engine.recordReading({
		session: "ses_judge",
		requests: [{ "requested-action": "edit feature.txt", "expected-result": "feature.txt updated" }],
	})
	const requestId = reading.raisedIds![0]
	await engine.recordWrittenPaths("ses_judge", ["feature.txt"])

	const res = await validateAndApproveRequest(engine, store, {
		session: "ses_judge",
		requestId,
		verdict: "judgement-needed",
		expectedResult: "feature.txt updated",
		evidence: "wrote feature.txt; awaiting Simon's check",
		repoRoot: repo,
	})

	assert.equal(res.ok, true)
	assert.equal(res.approved, true)
	assert.match(res.approvalNote ?? "", /Commit approval bound/)
	const approval = await store.getApprovalToken(gitDir(repo))
	assert.ok(approval, "judgement-needed must bind a commit approval token")
	assert.equal(approval.requestId, requestId)
	assert.equal(approval.sessionId, "ses_judge")
	assert.deepEqual(approval.paths, ["feature.txt"])
})
