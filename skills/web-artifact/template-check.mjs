// Uses the page the way a person would. Every expect() is something they could see go wrong.
export default async ({ page, expect }) => {
  expect(await page.text("#answer") === "Lasts 30 years, with $220K left over.", "the starting answer is wrong"); // worked out separately, not read off the page
  await page.tap("#spend"); // a real touch in the middle, so a covered slider fails
  expect(await page.text("#o_spend") !== "$25K", "touching the slider should move it");
  await page.set("#spend", 150); // exact values for the arithmetic
  expect(/runs out in year 4\./.test(await page.text("#answer")), "heavy spending should run out in year 4");
  await page.tap("#reset");
  expect(await page.text("#o_spend") === "$25K", "Start over should put the first numbers back");
};
