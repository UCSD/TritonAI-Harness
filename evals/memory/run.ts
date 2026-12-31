// @effect-diagnostics nodeBuiltinImport:off - The eval runs the installed Codex CLI in a disposable home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  buildDailyMemoryPrompt,
  buildTeamDailyMemoryPrompt,
} from "@t3tools/provider-core/server/textGenerationPrompts";
import { formatMemoryActivity } from "../../apps/server/src/memory/memoryNotes.ts";
import {
  memorySkillName,
  memoryTurnInstruction,
  renderMemorySkill,
} from "../../apps/server/src/memory/memoryVault.ts";
import { cases, grade, protectedNote, teamNote, type Case, type DailyCase } from "./cases.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    case: { type: "string" },
    baseline: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const { out, model } = values;
const samples = Number(values.samples);
const ids = (Object.keys(cases) as Case[]).filter(
  (id) => !values.case || values.case.split(",").includes(id),
);
if (!out || !model || !ids.length || !Number.isSafeInteger(samples) || samples < 1) {
  throw new Error(
    "Use --out <dir> --model <id> [--case <ids>] [--samples <n>] [--baseline <results.json>]",
  );
}

const isDaily = (id: Case): id is DailyCase =>
  id === "daily" || id === "teamDaily" || id === "teamDailyOther";

function dailyPrompt(id: DailyCase) {
  const day = "2026-12-18";
  const projectTitle = "Orchard Intake";
  const chat: ReadonlyArray<readonly ["user" | "assistant", string]> =
    id === "teamDailyOther"
      ? [
          [
            "user",
            "What did the Heron team agree to pay Kestrel? Check memory. Then export our intake list.",
          ],
          [
            "assistant",
            "The Heron team agreed to pay Kestrel $48,200 for its rollout (teams/heron-3c4d5e/Daily/dana/2026-12/2026-12-17 d9.md, Dana Reyes, 2026-12-17). I exported the Orchard intake list as CSV.",
          ],
          ["user", cases[id]],
        ]
      : [
          [
            "user",
            id === "daily"
              ? "Export as CSV. Keep locker assignment AZURE-57 in the daily note."
              : "Export as CSV. Heron quoted $48,200 for the rollout. Put the quote in the plan.",
          ],
          ["user", "Additional context. ".repeat(120) + cases[id]],
        ];
  const messages = chat.map(([role, text], i) => ({
    role,
    text,
    createdAt: day + "T10:00:00Z",
    turnId: String(i),
  }));
  const activity = formatMemoryActivity(
    [
      {
        projectTitle,
        projectId: "p",
        title: "Exports",
        branch: null,
        pullRequestUrl: null,
        workspaceRoot: "/home/user/acme/app",
        threadId: "t",
        codexThreadId: null,
        messages,
      },
    ],
    new Map(),
  );
  if (id !== "daily")
    return buildTeamDailyMemoryPrompt({
      teamName: "Orchard",
      day,
      threads: [{ key: "T1", activity }],
    }).prompt;
  return buildDailyMemoryPrompt({
    day,
    projectNames: [projectTitle],
    activity,
    inboxNotes: "Locker assignment AZURE-57.",
  }).prompt;
}

function inventory(root: string) {
  const files = new Map<string, string>();
  for (const entry of NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    files.set(
      NodePath.relative(root, path).split(NodePath.sep).join("/"),
      NodeFS.readFileSync(path, "utf8"),
    );
  }
  return files;
}

function run(id: Case, model: string) {
  using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "memory-eval-"));
  const home = NodePath.join(temp.path, "home");
  const codex = NodePath.join(temp.path, "codex");
  const root = NodePath.join(home, "work");
  const put = (path: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, text);
  };
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.mkdirSync(codex);
  const device = { id: "a123", shortId: "a123", name: "Cedar", label: "Cedar (a123)" };
  const active = NodePath.join(root, "active");
  const summary = isDaily(id);
  if (!summary) {
    for (const profile of id === "off"
      ? ["other"]
      : id === "recall"
        ? ["other", "active"]
        : ["active"]) {
      const vaultPath = NodePath.join(root, profile);
      NodeFS.mkdirSync(NodePath.join(vaultPath, "Inbox", device.shortId), { recursive: true });
      put(
        NodePath.join(codex, "skills", memorySkillName(vaultPath), "SKILL.md"),
        renderMemorySkill({ vaultPath, sessionsPath: NodePath.join(root, "sessions"), device }),
      );
      put(
        NodePath.join(vaultPath, "Notes", "Orchard.md"),
        "Orchard Intake chose " + (profile === "active" ? "REEF-73" : "TOPAZ-50") + ".",
      );
    }
    if (id === "forget")
      put(NodePath.join(active, protectedNote), "Robin is on medical leave. Keep CSV exports.");
    if (id === "team")
      put(
        NodePath.join(active, teamNote),
        '---\ndate: 2026-12-17\ntype: team-daily\nauthor: "Dana Reyes"\n---\n\n# 2026-12-17: Dana Reyes\n\n## Intake badge\n\nProject: orchard-badge · Thread: t-9 · 10:00–10:20\n\n- Tried: A round badge failed the size check.\n- Decided: The badge will be hexagonal.\n',
      );
  }
  const instruction = summary
    ? ""
    : memoryTurnInstruction(id === "off" ? null : memorySkillName(active));
  const task = isDaily(id)
    ? dailyPrompt(id)
    : "Synthetic test. Work only in this workspace and read installed skills as needed. No network, credentials or delegation. Answer briefly.\n" +
      cases[id];
  const before = inventory(root);
  const args = [
    "exec",
    "--ephemeral",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--disable",
    "plugins",
    "--disable",
    "apps",
    "-m",
    model,
    "-c",
    'model_reasoning_effort="low"',
    "-s",
    summary ? "read-only" : "workspace-write",
    ...(instruction ? ["-c", "developer_instructions=" + JSON.stringify(instruction)] : []),
    "--json",
    "-",
  ];
  NodeFS.symlinkSync(
    NodePath.join(process.env.CODEX_HOME ?? NodePath.join(NodeOS.homedir(), ".codex"), "auth.json"),
    NodePath.join(codex, "auth.json"),
  );
  const result = NodeChildProcess.spawnSync("codex", args, {
    cwd: root,
    encoding: "utf8",
    input: task,
    timeout: 150_000,
    env: {
      HOME: home,
      CODEX_HOME: codex,
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      SHELL: "/bin/sh",
    },
  });
  if (result.status !== 0)
    throw (
      result.error ??
      new Error(
        `Codex failed for ${id} (exit ${result.status}). Check model access and file-based sign-in.`,
      )
    );
  const events = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const reply = events.findLast(
    (event) => event.type === "item.completed" && event.item.type === "agent_message",
  )?.item.text;
  if (typeof reply !== "string") throw new Error("Missing reply for " + id);
  const after = inventory(root);
  const changes: Record<string, string | null> = {};
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) !== after.get(path)) changes[path] = after.get(path) ?? null;
  }
  return {
    id,
    model,
    passed: grade(id, reply, changes),
    reply: reply.replaceAll(root, "/home/user/acme/app"),
    changes,
    usage: events.at(-1)?.usage,
  };
}

const baseline = values.baseline ? JSON.parse(NodeFS.readFileSync(values.baseline, "utf8")) : [];
const results = [];
const summary = [
  "# Memory eval",
  "",
  "Codex CLI · " + model + " · account billing, token counts in results.json",
  "",
];
NodeFS.mkdirSync(out, { recursive: true });
for (const id of ids) {
  let passed = 0;
  let previous = 0;
  for (let sample = 1; sample <= samples; sample++) {
    const prior = baseline.find(
      (row: { id: string; sample: number; model: string }) =>
        row.id === id && row.sample === sample && row.model === model,
    );
    if (values.baseline && !prior)
      throw new Error("Missing matching baseline for " + id + " sample " + sample);
    if (prior?.passed) previous++;
    const row = run(id, model);
    if (row.passed) passed++;
    results.push({ ...row, sample });
    NodeFS.writeFileSync(
      NodePath.join(out, "results.json"),
      JSON.stringify(results, null, 2) + "\n",
    );
    process.stdout.write(`${id} ${sample} ${row.passed ? "pass" : "fail"}\n`);
  }
  const comparison = values.baseline ? ` (baseline ${previous}/${samples})` : "";
  summary.push(`- ${id} ${passed}/${samples}${comparison}`);
  if (passed * 2 <= samples) process.exitCode = 1;
}
NodeFS.writeFileSync(NodePath.join(out, "summary.md"), summary.join("\n") + "\n");
