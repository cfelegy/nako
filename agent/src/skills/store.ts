import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";

export type SkillSummary = {
  name: string;
  description: string;
  category: string | null;
  dir: string;
  skillFile: string;
};

export type SkillViewResult = SkillSummary & {
  content: string;
  linkedFiles: string[];
};

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function parseFrontmatter(content: string): { name?: string; description?: string; body?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  try {
    const parsed = YAML.parse(match[1] ?? "") as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return {};
    return {
      body: content.slice(match[0].length).trim(),
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      description: typeof parsed.description === "string" ? parsed.description : undefined,
    };
  } catch {
    return {};
  }
}

function collectRelativeFiles(baseDir: string, currentDir = baseDir, out: string[] = []): string[] {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectRelativeFiles(baseDir, full, out);
    } else if (entry.isFile() && entry.name !== "SKILL.md") {
      out.push(relative(baseDir, full).replaceAll(sep, "/"));
    }
  }
  return out.toSorted();
}

export class SkillsStore {
  readonly #skillsDir: string;

  constructor(rootHome: string) {
    this.#skillsDir = join(rootHome, "skills");
    mkdirSync(this.#skillsDir, { recursive: true, mode: 0o700 });
  }

  list(category?: string): SkillSummary[] {
    const found: SkillSummary[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (!entry.isDirectory()) continue;
        const skillFile = join(full, "SKILL.md");
        if (existsSync(skillFile) && statSync(skillFile).isFile()) {
          const content = readFileSync(skillFile, "utf8");
          const fm = parseFrontmatter(content);
          const rel = relative(this.#skillsDir, full).split(sep);
          const cat = rel.length > 1 ? (rel[0] ?? null) : null;
          found.push({
            name: fm.name ?? entry.name,
            description: fm.description ?? "",
            category: cat,
            dir: full,
            skillFile,
          });
        } else {
          walk(full);
        }
      }
    };
    walk(this.#skillsDir);
    const filtered = category ? found.filter((s) => s.category === category) : found;
    return filtered.toSorted((a, b) => a.name.localeCompare(b.name));
  }

  find(name: string): SkillSummary | null {
    return this.list().find((s) => s.name === name) ?? null;
  }

  view(name: string, filePath?: string): SkillViewResult {
    const skill = this.find(name);
    if (!skill) {
      throw new Error(`Skill "${name}" not found`);
    }
    if (filePath) {
      const root = resolve(skill.dir);
      const target = resolve(root, filePath);
      if (target !== root && !target.startsWith(root + sep)) {
        throw new Error("Invalid linked file path");
      }
      if (!existsSync(target) || !statSync(target).isFile()) {
        throw new Error(`Linked file "${filePath}" not found in skill "${name}"`);
      }
      return {
        ...skill,
        content: readFileSync(target, "utf8"),
        linkedFiles: collectRelativeFiles(skill.dir),
      };
    }
    return {
      ...skill,
      content: readFileSync(skill.skillFile, "utf8"),
      linkedFiles: collectRelativeFiles(skill.dir),
    };
  }

  create(name: string, content: string, category?: string): SkillSummary {
    if (!SKILL_NAME_RE.test(name)) {
      throw new Error(`Invalid skill name "${name}"`);
    }
    if (this.find(name)) {
      throw new Error(`Skill "${name}" already exists`);
    }
    const dir = category ? join(this.#skillsDir, category, name) : join(this.#skillsDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), content, "utf8");
    return this.find(name)!;
  }

  patch(name: string, oldString: string, newString: string): SkillSummary {
    const skill = this.find(name);
    if (!skill) throw new Error(`Skill "${name}" not found`);
    const current = readFileSync(skill.skillFile, "utf8");
    const count = current.split(oldString).length - 1;
    if (count !== 1) {
      throw new Error(`old_string matched ${count} times in ${skill.skillFile}; expected 1`);
    }
    writeFileSync(skill.skillFile, current.replace(oldString, newString), "utf8");
    return this.find(name)!;
  }

  writeLinkedFile(name: string, relPath: string, content: string): string {
    const skill = this.find(name);
    if (!skill) throw new Error(`Skill "${name}" not found`);
    const root = resolve(skill.dir);
    const target = resolve(root, relPath);
    if (!target.startsWith(root + sep)) {
      throw new Error("Invalid supporting file path");
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
    return target;
  }

  removeLinkedFile(name: string, relPath: string): void {
    const skill = this.find(name);
    if (!skill) throw new Error(`Skill "${name}" not found`);
    const root = resolve(skill.dir);
    const target = resolve(root, relPath);
    if (!target.startsWith(root + sep)) {
      throw new Error("Invalid supporting file path");
    }
    rmSync(target, { force: true });
  }

  delete(name: string): void {
    const skill = this.find(name);
    if (!skill) throw new Error(`Skill "${name}" not found`);
    rmSync(skill.dir, { recursive: true, force: true });
  }
}
