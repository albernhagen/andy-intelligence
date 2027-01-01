import { Buffer } from "node:buffer";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";

/** Test helpers for the Go scripts: a Go module proxy in a folder, read through `file://`. */

const OLD = "2024-01-01T00:00:00Z";
/** A commit's version; the proxy lists no tag for it. */
export const COMMIT = "v0.0.0-20230101000000-abcdefabcdef";

export function writeAll(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** A zip with its files stored as they are: what the module proxy serves. */
function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, Buffer.from(name), data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(
      Buffer.concat([Buffer.from("PK\x01\x02\x14\x00"), common, tail, Buffer.from(name)]),
    );
    parts.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

/** Serves one version of `example.com/<name>` from the folder `proxy`. */
export function publish(
  proxy,
  name,
  version,
  { requires = [], go = "1.20", time = OLD, files } = {},
) {
  const path = `example.com/${name}`;
  const dir = join(proxy, path, "@v");
  const mod = `module ${path}\n\ngo ${go}\n${requires.map((r) => `\nrequire example.com/${r}\n`).join("")}`;
  const all = { "go.mod": mod, "x.go": `package ${name}\n\nfunc F() int { return 1 }\n`, ...files };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${version}.mod`), mod);
  writeFileSync(join(dir, `${version}.info`), JSON.stringify({ Version: version, Time: time }));
  writeFileSync(
    join(dir, `${version}.zip`),
    zip(Object.fromEntries(Object.entries(all).map(([f, c]) => [`${path}@${version}/${f}`, c]))),
  );
  writeFileSync(join(dir, "list"), version === COMMIT ? "" : `${version}\n`, { flag: "a" });
}
