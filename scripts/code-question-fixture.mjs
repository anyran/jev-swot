import { readFile } from "node:fs/promises";

// Read the literal source arrays from the checked-in debug exam. Never execute
// the HTML's scripts, and never include its answer/explanation in model input.
export async function loadCodeQuestion() {
  const html = await readFile(new URL("../debug-exam.html", import.meta.url), "utf8");
  const literal = name => {
    const match = new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]|"(?:[^"\\\\]|\\\\.)*");`).exec(html);
    if (!match) throw new Error(`Missing debug-exam fixture: ${name}`);
    return JSON.parse(match[1]);
  };
  const header = literal("javaHeader"), body = literal("javaBody");
  return { source: "user-edited", questionType: "single", stem: literal("javaPrompt"), context: "", options: [
    body.map(line => line.replace("lock.wait();", "lock.wait(1);").replace("while (num <= 30 && turn != threadId)", "if (num <= 30 && turn != threadId)")),
    body.map(line => line.replace("i < 3 && num <= 30", "i < 1 && num <= 30")),
    body.map(line => line.replace("num <= 30 && turn != threadId", "turn != threadId").replace("lock.notifyAll();", "lock.notify();")), body
  ].map((lines, index) => ({ id: `option_${index+1}`, label: "ABCD"[index], text: header.concat(lines).join("\n") })) };
}
