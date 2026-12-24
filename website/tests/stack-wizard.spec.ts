import { expect, test } from "@playwright/test";

test("shows the MongoDB image of the generated project", async ({ page }) => {
  await page.goto("/start/");
  await page.selectOption("#wizard-db", "mongodb");
  await page.selectOption("#wizard-strategy", "database");
  await page.selectOption("#wizard-orm", "mongoose");
  await page.selectOption("#wizard-framework", "express");
  await expect(page.locator("#wizard-files")).toContainText("docker-compose.yml    # mongo:8");
});
