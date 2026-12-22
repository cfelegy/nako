/** Writes a brotli copy beside each large text or wasm file in a web build, for the Portal to serve. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";

const root = process.argv[2];
if (!root) throw new Error("usage: compress-web.ts <web build dir>");
const compress = promisify(brotliCompress);

await Promise.all(readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((name) => /\.(wasm|js|ttf|html)$/.test(name))
  .map(async (name) => {
    const path = join(root, name);
    const params = { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24 };
    await Bun.write(`${path}.br`, await compress(await Bun.file(path).bytes(), { params }));
  }));
