import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const extPath = path.resolve(process.argv[2] || "vscode-extension/extension.js");
const src = fs.readFileSync(extPath, "utf8");
const m = src.match(/function buildChatWebviewHtml[\s\S]*?\n\}\n/);
if (!m) {
  throw new Error(`buildChatWebviewHtml() not found in ${extPath}`);
}
const fn = new Function(`${m[0]}; return buildChatWebviewHtml;`)();
const html = fn(false, 1);
const sm = html.match(/<script>([\s\S]*?)<\/script>/);
if (!sm) {
  throw new Error("<script> block not found in rendered webview HTML");
}
new vm.Script(sm[1], { filename: "orbitagents_webview_inline.js" });
console.log(`  VS Code webview inline script verified (${sm[1].length} bytes, syntax OK)`);
