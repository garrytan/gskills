// EXAMPLE: a first visit to the small shopping list in this folder. Copy it and replace the steps with your product's jobs.
import { fileURLToPath } from "node:url";

export const start = fileURLToPath(new URL("list.html", import.meta.url)); // your test copy, such as "http://127.0.0.1:4173/"
export const never = []; // the live addresses, such as ["app.example.com"]

const must = (ok, message) => { if (!ok) throw new Error(message); };

export default async ({ page, step, turn }) => {
  const items = () => page.evaluate("[...document.querySelectorAll('li span')].map((e) => e.innerText)");
  await step("add with nothing typed", async () => {
    await page.tapText("Add"); // found by the word a person reads
    must(await page.count("li") === 0, "an empty item was added");
    return page.text("#note"); // printed, so you can judge the wording
  });
  await step("type an item", async () => { await page.tapText("What do you need?"); await page.type("Olive oil"); });
  await step("turn the phone while typing", async () => {
    await turn();
    must(await page.value("#item") === "Olive oil", "the typed words were lost");
    await turn(false);
  });
  await step("add it", async () => { await page.tapText("Add"); must((await items()).join() === "Olive oil", "the item is not on the list"); });
  await step("double tap adds one", async () => {
    await page.fill("#item", "Bread");
    await page.tapText("Add");
    await page.tapText("Add");
    must(await page.count("li") === 2, "the second tap added another item");
  });
  await step("still there after a reload", async () => { await page.reload(); must((await items()).join() === "Olive oil,Bread", "the list was not saved"); });
  await step("offline", async () => {
    await page.offline(true);
    try { await page.fill("#item", "Salt"); await page.tapText("Add"); must(await page.count("li") === 3, "adding failed offline"); }
    finally { await page.offline(false); } // so a failure here doesn't break the steps after it
  });
  await step("cross one off", async () => { await page.tapText("Bread"); return page.text("#left"); });
};
