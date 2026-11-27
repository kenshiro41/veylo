import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { basename, relative, sep } from "node:path";
import { type CSSOptions } from "vite";

export function scopedCssName(root: string, production: boolean, auditPath?: string) {
  const owners = new Map<string, string>();
  return (name: string, filename: string): string => {
    const cleanFilename = filename.split("?", 1)[0];
    const path = relative(root, cleanFilename).split(sep).join("/");
    const identity = `${path}:${name}`;
    const hash = createHash("sha256").update(identity).digest("base64url").slice(0, 6);
    const scoped = production ? `_${hash}` : `${basename(path, ".module.css")}__${name}__${hash}`;
    const owner = owners.get(scoped);
    if (owner !== undefined && owner !== identity) {
      throw new Error(`CSS Modules class collision: ${owner} and ${identity}`);
    }
    owners.set(scoped, identity);
    if (auditPath && owner === undefined) {
      appendFileSync(auditPath, `${JSON.stringify({ identity, scoped })}\n`);
    }
    return scoped;
  };
}

export function cssModulesConfig(
  root: string,
  production: boolean,
  auditPath?: string,
): CSSOptions {
  return {
    transformer: "postcss",
    modules: { generateScopedName: scopedCssName(root, production, auditPath) },
  };
}
