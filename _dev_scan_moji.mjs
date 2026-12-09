import fs from "node:fs";
for (const f of ["client.js", "index.js", "README.md", "package.json"]) {
  const t = fs.readFileSync(f, "utf8");
  const lines = t.split("\n");
  const hits = [];
  lines.forEach((l, i) => {
    if (/[\uFFFD]/.test(l) || /[\u9518\u9285\u9561\u93b6\u93ac\u93c8\u9699\u93a4\u9418]/.test(l)) hits.push(`${i + 1}: ${l.trim().slice(0, 120)}`);
  });
  console.log(`== ${f}: ${hits.length} suspicious lines`);
  hits.slice(0, 12).forEach((h) => console.log("  " + h));
}
