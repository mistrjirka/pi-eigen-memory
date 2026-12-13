import { MEMORY_POLICY_PROMPT, MEMORY_POLICY_PROMPT_COMPACT } from "./constants.js";
import type { MemoryConfig } from "./types.js";
import type { MemoryStore } from "./store/memory-store.js";
import type { StandingInstructions } from "./store/standing-instructions.js";

type MemoryPolicyConfig = Pick<MemoryConfig, "memoryPolicyStyle" | "memoryPolicyCustomText" | "memorySearchEnabled"> & { skillsEnabled?: boolean };

/** A built-in policy without its skill guidance: the skill paragraph and the skill_manage tool line. */
function withoutSkillGuidance(prompt: string): string {
  return prompt
    .split("\n\n")
    .filter((block) => !/^(Procedural skills:|Use the skill_manage tool)/.test(block))
    .map((block) => block.split("\n").filter((line) => !line.startsWith("- skill_manage:")).join("\n"))
    .join("\n\n");
}

/** Match built-in guidance to the registered manual read tools. Custom policies are user-owned. */
function withoutSearchGuidance(prompt: string): string {
  return prompt.split("\n\n")
    .filter((block) => !/^(Use memory_search|memory_search |Search guidance:|Treat memory search|Do not use memory_search|Use category only)/.test(block))
    .map((block) => block.split("\n").filter((line) => !/^- memory_(search|read):/.test(line)).join("\n"))
    .join("\n\n");
}

/** Upgrade only exact obsolete stock guidance embedded in older custom policies. */
export function upgradeLegacyMemoryPolicy(prompt: string): string {
  let result = prompt
    .replace('- For user preferences, search target="user" with concrete terms from the request.', '- For user preferences, search target="user", project=null with concrete terms from the request.')
    .replace('- For project conventions or repo decisions, search with the current project filter and concrete terms from the request; when the project name is unknown, search target="project" to match project-attributed memories regardless of name.', '- For project conventions or repo decisions, search with the current project filter and concrete terms from the request; to search other projects explicitly, use scope="all" with target="project".')
    .replace('- For general durable learnings, search target="memory" with concrete terms from the request.', '- For global durable learnings, search target="memory", project=null with concrete terms from the request.')
  ;
  if (!result.includes('- session_history:')) result = result.replace(/^- session_search: search indexed past conversation messages\.$/m, '- session_search: search indexed past conversation messages.\n- session_history: list original user messages without keywords, search, or read a message and nearby turns by ID; excludes known worker sessions by default.');
  return result;
}

export function resolveMemoryPolicyPrompt(config: MemoryPolicyConfig): string {
  const style = config.memoryPolicyStyle ?? "full";
  const builtIn = (prompt: string) => {
    if (config.skillsEnabled === false) prompt = withoutSkillGuidance(prompt);
    if (config.memorySearchEnabled === false) prompt = withoutSearchGuidance(prompt);
    return prompt;
  };

  switch (style) {
    case "compact":
      return builtIn(MEMORY_POLICY_PROMPT_COMPACT);
    case "custom":
      return config.memoryPolicyCustomText && config.memoryPolicyCustomText.trim().length > 0
        ? upgradeLegacyMemoryPolicy(config.memoryPolicyCustomText)
        : builtIn(MEMORY_POLICY_PROMPT_COMPACT);
    case "none":
      return "";
    case "full":
    default:
      return builtIn(MEMORY_POLICY_PROMPT);
  }
}

/**
 * Standing instructions are appended in *every* mode, including policy-only
 * and policy style "none". That is the whole point of the store: a rule the
 * user pinned must not depend on the model choosing to run memory_search
 * before the action it forbids (#121). They go last so they read as the
 * operative directive rather than as recalled context.
 */
export async function buildPromptContext(
  config: Pick<MemoryConfig, "memoryMode" | "memoryPolicyStyle" | "memoryPolicyCustomText" | "memorySearchEnabled"> & { skillsEnabled?: boolean },
  store: MemoryStore,
  projectStore: MemoryStore | null,
  projectName: string,
  standing: StandingInstructions | null = null,
  forChild = false,
): Promise<string> {
  const standingBlock = standing?.formatForSystemPrompt() ?? "";

  if (config.memoryMode === "policy-only") {
    // Children run with only the memory write tools, so the policy would advertise
    // tools they cannot call (memory_search, session_search, skill_manage).
    // Standing instructions still apply.
    if (forChild) return standingBlock;
    return [resolveMemoryPolicyPrompt(config), standingBlock].filter(Boolean).join("\n\n");
  }

  // Legacy blocks are memory data, not policy, so children keep them.
  const memoryBlock = store.formatForSystemPrompt();
  const projectBlock = projectStore ? projectStore.formatProjectBlock(projectName) : "";

  const parts: string[] = [];
  if (memoryBlock) parts.push(memoryBlock);
  if (projectBlock) parts.push(projectBlock);
  if (standingBlock) parts.push(standingBlock);

  return parts.join("\n\n");
}
