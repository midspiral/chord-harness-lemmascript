/**
 * Workspace Filesystem, Built-in Tools, Guardrails, and Hooks (`chord-harness-lemmascript`)
 *
 * Uses:
 *   - Dafny-verified lexical path confinement (`isPathConfined`, `normalizePathSegments`)
 *     AND runtime `fs.realpathSync` symlink containment (closing the OS symlink boundary).
 *   - Dafny-verified monotonic tool authorization (`authorizeToolCall`).
 *   - Chord's built-in history-independent Contribution Spaces (`DispatchSpace`, `GuardSpace`, `PipelineSpace`).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import {
  createDispatchSpace,
  createGuardSpace,
  createPipelineSpace,
  defineModule,
  type DispatchItem,
  type GuardFn,
  type ModuleDef,
  type ServiceMap,
} from "chord-lemmascript";

import {
  authorizeToolCall,
  isPathConfined,
  normalizePathSegments,
  type AuthPolicy,
  type ToolAccessClass,
} from "./harness_kernel.ts";
import type { PromptSectionContribution } from "./prompt_packer.ts";

// =========================================================================
// 1. Path Parsing Bridge (Raw String -> Verified Kernel Segment Check + Realpath)
// =========================================================================

export interface ParsedRelPath {
  readonly isAbsolute: boolean;
  readonly hasNul: boolean;
  readonly hasDrive: boolean;
  readonly segments: string[];
}

export function parseWorkspacePath(raw: string): ParsedRelPath {
  const hasNul = raw.includes("\0");
  const isAbsolute = raw.startsWith("/") || raw.startsWith("\\");
  const hasDrive = /^[a-zA-Z]:/.test(raw);
  if (raw === "") {
    return { isAbsolute, hasNul, hasDrive, segments: [] };
  }
  const segments = raw.split(/[\\/]/);
  return { isAbsolute, hasNul, hasDrive, segments };
}

export function checkWorkspacePathLexical(raw: string, allowRoot = false): { ok: boolean; normalized: string } {
  const p = parseWorkspacePath(raw);
  const ok = isPathConfined(p.isAbsolute, p.hasNul, p.hasDrive, p.segments, allowRoot);
  if (!ok) return { ok: false, normalized: "" };
  const norm = normalizePathSegments(p.segments, []);
  return { ok: true, normalized: norm.length === 0 ? "." : norm.join("/") };
}

function assertRealpathConfined(rootReal: string, candidateAbs: string): void {
  // Walk up to the nearest existing ancestor to resolve symlinks cleanly even for new files.
  let probe = candidateAbs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const resolved = realpathSync(probe);
  const rel = relative(rootReal, resolved);
  if (rel.startsWith("..") || rel.startsWith(sep) || (rel.length >= 2 && rel[1] === ":")) {
    throw new Error(`Symlink escape rejected: "${candidateAbs}" resolves outside workspace root`);
  }
}

// =========================================================================
// 2. Workspace FS Service (Tied Resource)
// =========================================================================

export interface WorkspaceFsConfig {
  readonly rootDir: string;
}

export interface WorkspaceFsService {
  readonly rootDir: string;
  readonly acquiredGen: number;
  readonly policyReadOnly: boolean;
  resolveSafe(relPath: string, allowRoot?: boolean): string;
  readFile(relPath: string): string;
  listDir(relPath?: string): string[];
  writeFile(relPath: string, content: string): void;
  grepFiles(pattern: string, relDir?: string): string[];
}

export function createWorkspaceFsModule<Services extends { workspaceFs: WorkspaceFsService }>(
  config: WorkspaceFsConfig,
  id = "workspace-fs",
  version = "1",
): ModuleDef<Services, readonly [], WorkspaceFsConfig> {
  return defineModule<Services, readonly [], WorkspaceFsConfig>({
    id,
    version,
    provides: ["workspaceFs"],
    config,
    acquire(ctx, _deps, cfg) {
      const rootReal = realpathSync(cfg.rootDir);
      const sandboxPolicy = ctx.policy<{ readOnly?: boolean; maxBytes?: number }>("sandbox");
      const policyReadOnly = sandboxPolicy.readOnly === true;
      const maxBytes = typeof sandboxPolicy.maxBytes === "number" ? sandboxPolicy.maxBytes : 1_048_576;

      const resolveSafe = (relPath: string, allowRoot = false): string => {
        const check = checkWorkspacePathLexical(relPath, allowRoot);
        if (!check.ok) {
          throw new Error(`Path outside workspace rejected: ${JSON.stringify(relPath)}`);
        }
        const targetAbs = check.normalized === "." ? rootReal : join(rootReal, ...check.normalized.split("/"));
        assertRealpathConfined(rootReal, targetAbs);
        return targetAbs;
      };

      const fsService: WorkspaceFsService = {
        rootDir: rootReal,
        acquiredGen: ctx.generation,
        policyReadOnly,
        resolveSafe,
        readFile(relPath) {
          const abs = resolveSafe(relPath, false);
          const content = readFileSync(abs, "utf8");
          if (Buffer.byteLength(content, "utf8") > maxBytes) {
            throw new Error(`File "${relPath}" exceeds sandbox maxBytes (${maxBytes})`);
          }
          return content;
        },
        listDir(relPath = ".") {
          const abs = resolveSafe(relPath, true);
          return readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        },
        writeFile(relPath, content) {
          if (policyReadOnly) {
            throw new Error(`Write denied by sandbox policy (readOnly=true) for "${relPath}"`);
          }
          if (Buffer.byteLength(content, "utf8") > maxBytes) {
            throw new Error(`Write to "${relPath}" exceeds sandbox maxBytes (${maxBytes})`);
          }
          const abs = resolveSafe(relPath, false);
          mkdirSync(dirname(abs), { recursive: true });
          assertRealpathConfined(rootReal, abs);
          writeFileSync(abs, content, "utf8");
        },
        grepFiles(pattern, relDir = ".") {
          const startAbs = resolveSafe(relDir, true);
          const matches: string[] = [];
          const walk = (dir: string) => {
            for (const entry of readdirSync(dir).sort()) {
              const full = join(dir, entry);
              const st = statSync(full);
              if (st.isDirectory()) {
                walk(full);
              } else if (st.isFile()) {
                const text = readFileSync(full, "utf8");
                const lines = text.split("\n");
                for (let i = 0; i < lines.length; i++) {
                  if (lines[i]!.includes(pattern)) {
                    matches.push(`${relative(rootReal, full)}:${i + 1}:${lines[i]}`);
                  }
                }
              }
            }
          };
          walk(startAbs);
          return matches;
        },
      };

      return {
        services: { workspaceFs: fsService } as Partial<Services>,
      };
    },
  });
}

// =========================================================================
// 3. Harness Contribution Spaces (Built on Chord's Verified Folds)
// =========================================================================

export interface ToolCallRequest {
  readonly id: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly access: ToolAccessClass;
  readonly hasPathArg: boolean;
  readonly allowRootPath?: boolean;
  execute(args: Readonly<Record<string, unknown>>): string | Promise<string>;
}

export interface ToolGuardContext {
  readonly call: ToolCallRequest;
  readonly tool: ToolSpec;
  readonly pathArg?: string;
}

export interface ToolHook {
  readonly name: string;
  afterExecute?(call: ToolCallRequest, output: string): string;
}

export const toolsSpace = createDispatchSpace<ToolSpec>("harness:tools");
export const toolGuardsSpace = createGuardSpace<ToolGuardContext>("harness:tool-guards");
export const toolHooksSpace = createPipelineSpace<ToolHook>("harness:tool-hooks");
export const promptSectionsSpace = createPipelineSpace<PromptSectionContribution>("harness:prompt-sections");

// =========================================================================
// 4. Built-in Tool, Guardrail, and Hook Modules
// =========================================================================

export function createReadToolsModule<Services extends { workspaceFs: WorkspaceFsService }>(
  priority = 10,
  id = "tools:core-read",
  version = "1",
): ModuleDef<Services, readonly ["workspaceFs"]> {
  return defineModule<Services, readonly ["workspaceFs"]>({
    id,
    version,
    inject: ["workspaceFs"],
    acquire(_ctx, deps) {
      const readTool: DispatchItem<ToolSpec> = {
        key: "read_file",
        payload: {
          name: "read_file",
          description: "Read a UTF-8 file inside the workspace.",
          access: "read",
          hasPathArg: true,
          execute: (args) => deps.workspaceFs.readFile(String(args.path ?? "")),
        },
      };
      const listTool: DispatchItem<ToolSpec> = {
        key: "list_dir",
        payload: {
          name: "list_dir",
          description: "List directory entries inside the workspace.",
          access: "read",
          hasPathArg: true,
          allowRootPath: true,
          execute: (args) => JSON.stringify(deps.workspaceFs.listDir(String(args.path ?? "."))),
        },
      };
      const grepTool: DispatchItem<ToolSpec> = {
        key: "grep_files",
        payload: {
          name: "grep_files",
          description: "Search for a literal pattern across workspace files.",
          access: "read",
          hasPathArg: true,
          allowRootPath: true,
          execute: (args) =>
            JSON.stringify(deps.workspaceFs.grepFiles(String(args.pattern ?? ""), String(args.path ?? "."))),
        },
      };
      return {
        contributions: [
          { space: toolsSpace, priority, payload: readTool },
          { space: toolsSpace, priority, payload: listTool },
          { space: toolsSpace, priority, payload: grepTool },
        ],
      };
    },
  });
}

export function createWriteToolsModule<Services extends { workspaceFs: WorkspaceFsService }>(
  priority = 10,
  id = "tools:core-write",
  version = "1",
): ModuleDef<Services, readonly ["workspaceFs"]> {
  return defineModule<Services, readonly ["workspaceFs"]>({
    id,
    version,
    inject: ["workspaceFs"],
    acquire(_ctx, deps) {
      const writeTool: DispatchItem<ToolSpec> = {
        key: "write_file",
        payload: {
          name: "write_file",
          description: "Write a UTF-8 file inside the workspace.",
          access: "write",
          hasPathArg: true,
          execute: (args) => {
            const p = String(args.path ?? "");
            const content = String(args.content ?? "");
            deps.workspaceFs.writeFile(p, content);
            return `wrote ${p} (${content.length} chars)`;
          },
        },
      };
      return {
        contributions: [{ space: toolsSpace, priority, payload: writeTool }],
      };
    },
  });
}

export interface PolicyGuardConfig {
  readonly readOnly: boolean;
  readonly deniedTools: readonly string[];
}

/**
 * Mandatory workspace-confinement & policy guardrail module.
 * Executes directly through the Dafny-verified `authorizeToolCall` + `isPathConfined`.
 */
export function createAuthGuardModule<Services extends ServiceMap = ServiceMap>(
  config: PolicyGuardConfig,
  version = "1",
): ModuleDef<Services, readonly [], PolicyGuardConfig> {
  return defineModule<Services, readonly [], PolicyGuardConfig>({
    id: "guard:workspace-confinement",
    version,
    config,
    acquire(_ctx, _deps, cfg) {
      const policy: AuthPolicy = {
        readOnly: cfg.readOnly,
        deniedTools: [...cfg.deniedTools],
        requireConfinedPath: true,
      };
      const guard: GuardFn<ToolGuardContext> = ({ call, tool, pathArg }) => {
        const hasPath = tool.hasPathArg;
        const confined = hasPath
          ? checkWorkspacePathLexical(pathArg ?? (tool.allowRootPath ? "." : ""), tool.allowRootPath === true).ok
          : true;
        const verdict = authorizeToolCall(call.name, tool.access, hasPath, confined, policy);
        return verdict.allowed ? { allow: true } : { allow: false, reason: verdict.reason };
      };
      return {
        contributions: [{ space: toolGuardsSpace, priority: 0, payload: guard }],
      };
    },
  });
}

export function createRedactorHookModule<Services extends ServiceMap = ServiceMap>(
  secretPrefix = "SECRET_",
  priority = 10,
): ModuleDef<Services, readonly [], { secretPrefix: string }> {
  return defineModule<Services, readonly [], { secretPrefix: string }>({
    id: "hook:secret-redactor",
    version: "1",
    config: { secretPrefix },
    acquire(_ctx, _deps, cfg) {
      const hook: ToolHook = {
        name: "secret-redactor",
        afterExecute: (_call, output) =>
          output.replace(new RegExp(`${cfg.secretPrefix}[A-Za-z0-9_-]+`, "g"), "[REDACTED]"),
      };
      return {
        contributions: [{ space: toolHooksSpace, priority, payload: hook }],
      };
    },
  });
}
