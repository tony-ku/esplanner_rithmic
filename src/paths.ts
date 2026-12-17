import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let cachedRoot: string | undefined;

export function findProjectRoot(startDir = path.dirname(fileURLToPath(import.meta.url))): string {
  if (cachedRoot) return cachedRoot;
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(current, 'package.json'))) {
      cachedRoot = current;
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  cachedRoot = process.cwd();
  return cachedRoot;
}

export function resolveProjectPath(input: string): string {
  if (path.isAbsolute(input)) return input;
  return path.resolve(findProjectRoot(), input);
}
