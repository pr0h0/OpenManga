import { expect, test } from "@playwright/test";
import { api, expectNoErrors, sharedPage } from "./helpers.ts";

test("save chapter production, restore it and undo the restoration from Pages", async ({ browser }) => {
  const { page, errors } = await sharedPage(browser, "snapshots");
  try {
    const a = api(page);
    const { project } = await a.post<{ project: { id: string } }>("/projects", { title: "Snapshot browser check" });
    const { chapter } = await a.post<{ chapter: { id: string } }>(`/projects/${project.id}/chapters`, { title: "One" });
    await a.post(`/chapters/${chapter.id}/pages`, { layoutTemplate: "full-page" });
    await page.goto(`/app/projects/${project.id}/pages?chapterId=${chapter.id}`);
    await page.getByRole("button", { name: "Snapshots", exact: true }).click();
    await page.getByRole("textbox", { name: "Snapshot name" }).fill("UI checkpoint");
    await page.getByRole("button", { name: "Save chapter", exact: true }).click();
    await expect(page.getByText("UI checkpoint", { exact: true })).toBeVisible();
    await a.post(`/chapters/${chapter.id}/pages`, { layoutTemplate: "full-page" });
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    await page.getByRole("button", { name: "Restore", exact: true }).last().click();
    await expect.poll(async () => (await a.get<{ pages: unknown[] }>(`/chapters/${chapter.id}`)).pages.length).toBe(1);
    await expect(page.getByText("Before restoring snapshot", { exact: true })).toBeVisible();
    const undo = page.getByText("Before restoring snapshot", { exact: true }).locator("..").locator("..");
    await undo.getByRole("button", { name: "Restore", exact: true }).click();
    await page.getByRole("button", { name: "Restore", exact: true }).last().click();
    await expect.poll(async () => (await a.get<{ pages: unknown[] }>(`/chapters/${chapter.id}`)).pages.length).toBe(2);
    expectNoErrors(errors);
  } finally {
    await page.context().close();
  }
});
