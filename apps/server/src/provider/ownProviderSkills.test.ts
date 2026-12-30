import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { memorySkillName } from "../memory/memoryVault.ts";
import { ownSkillPaths } from "./ownProviderSkills.ts";

const skill = (name: string, extra: Partial<ServerProviderSkill> = {}): ServerProviderSkill => ({
  name,
  path: `/home/alice/.codex/skills/${name}/SKILL.md`,
  enabled: true,
  ...extra,
});
const codex = (skills: ServerProviderSkill[]) =>
  ({ driver: "codex", skills }) as unknown as ServerProvider;

it("offers only skills the user wrote or added themselves", () => {
  const paths = ownSkillPaths({
    providers: [
      codex([
        skill("release-checklist"),
        skill("turned-off", { enabled: false }),
        skill("ucsd-brand"),
        skill("system-tool", { scope: "System" }),
        skill("plugin-tool", { path: "/home/alice/.codex/plugins/x/skills/y/SKILL.md" }),
        skill("tritonai-feedback"),
        skill(memorySkillName("/home/alice/Memory")),
        skill("relative", { path: "skills/relative/SKILL.md" }),
        skill("not-a-skill-file", { path: "/home/alice/notes.md" }),
      ]),
      // The same file through a second Codex account is one skill.
      codex([skill("release-checklist")]),
      { driver: "claude", skills: [skill("elsewhere")] } as unknown as ServerProvider,
    ],
    tritonAiSkillNames: new Set(["ucsd-brand"]),
    isAbsolute: (path) => path.startsWith("/"),
  });
  expect(paths).toEqual([
    "/home/alice/.codex/skills/release-checklist/SKILL.md",
    "/home/alice/.codex/skills/turned-off/SKILL.md",
  ]);
});
