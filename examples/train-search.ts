import { createInterface } from "node:readline/promises";
import {
  classifyChatIntentFastPath,
  executeRecipe,
  freezeTaskEnvelope,
  loadPortalRecipes,
} from "@anvikta-labs/karta-core";
import { startMockPortalsServer } from "../bench/mock-portals/server.js";
import { EdgeBrowserDriver } from "../packages/drivers/dist/index.js";

// Use the same calculator as chat, then a fixed recipe on the local test site.
// No model, saved profile, API key or live railway account is involved.
const math = classifyChatIntentFastPath("15% of 2400");
if (!math?.directReply) throw new Error("The calculator did not recognize the expression.");
console.log(`\nCalculator  ·  ${math.directReply}\n`);

const recipe = loadPortalRecipes("irctc").find((item) => item.id === "portal_irctc_train_search");
if (!recipe) throw new Error("Train search recipe missing.");
const headless = process.argv.includes("--headless");
const driver = new EdgeBrowserDriver({ headless, observeDefaults: { maxTextChars: 4000 } });
const server = await startMockPortalsServer();
try {
  console.log("Local IRCTC replica  ·  Sample fares and availability");
  const start = performance.now();
  await driver.launch();
  const opened = await driver.execute({ type: "navigate", url: server.baseUrl });
  if (!opened.ok) throw new Error(opened.error ?? "Could not open the local directory.");

  const directory = await driver.observe();
  const link = directory.elements.find((el) => el.href && el.text.includes("Train Search"));
  if (link?.href !== "/portal/irctc") throw new Error("Local train search link missing.");
  console.log(`Found ${link.text}`);
  const clicked = await driver.execute({ type: "click", target: link.ref });
  if (!clicked.ok) throw new Error(clicked.error ?? "Could not open train search.");

  const slots = { from: "NDLS", to: "JP", date: "2026-12-20", travelClass: "3A", quota: "GN" };
  const command = `${slots.from} to ${slots.to}  ·  ${slots.travelClass}  ·  ${slots.date}`;
  console.log(`Searching ${command}\n`);
  const result = await executeRecipe({
    recipe, slots, driver,
    envelope: freezeTaskEnvelope({
      command,
      intent: recipe.id,
      allowedDomains: ["127.0.0.1"],
      allowLoopback: true,
      maxTier: "T1",
    }),
  });
  if (result.status !== "completed") throw new Error(result.error ?? result.replyHinglish);
  const lines = (result.lastObservation?.visibleTextExcerpt ?? "").split("\n");
  const results = lines.filter((line) =>
    /^(Found \d+ trains|\d+ — |Departure:|Selected Class)/.test(line),
  );
  if (!results.some((line) => line.includes("Status:"))) {
    throw new Error("No class availability found on the page.");
  }
  for (const line of results) console.log(/^\d+ — /.test(line) ? `\n${line}` : line);
  console.log(`\nBrowser time  ·  ${((performance.now() - start) / 1000).toFixed(1)} s`);

  if (!headless && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      await terminal.question("Press Enter to close Edge. ");
    } finally {
      terminal.close();
    }
  }
} finally {
  await driver.close();
  await server.stop();
}
