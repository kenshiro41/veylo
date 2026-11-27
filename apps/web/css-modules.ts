import { createHash } from "node:crypto";
import { basename, relative, sep } from "node:path";

export function scopedCssName(root: string, production: boolean) {
  const owners = new Map<string, string>();
  return (name: string, filename: string): string => {
    const path = relative(root, filename).split(sep).join("/");
    const identity = `${path}:${name}`;
    const hash = createHash("sha256").update(identity).digest("base64url").slice(0, 6);
    const scoped = production
      ? `_${hash}`
      : `${basename(path, ".module.css")}__${name}__${hash}`;
    const owner = owners.get(scoped);
    if (owner !== undefined && owner !== identity) {
      throw new Error(`CSS Modules class collision: ${owner} and ${identity}`);
    }
    owners.set(scoped, identity);
    return scoped;
  };
}
