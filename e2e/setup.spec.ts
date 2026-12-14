import {expect, test, type Page} from "@playwright/test";

const header = "IMDb Rating,Title,Your Rating,Date Rated,Title Type,Const";
const csv = [header, ...[...Array(56).fill(10),9,7,2,1,1,1].map((score,i)=>
  `5.3,"Film, ${i+1}",${score},2025-01-01,Movie,tt${String(i+1).padStart(7,"0")}`),
  "3,Episode,4,2025-01-01,TV Episode,tt0000101",
  "8,Broken,0,2025-01-01,Movie,tt0000102",
].join("\r\n");
const button=(page:Page,name:string)=>page.getByRole("button",{name,exact:true});
const fits=async(page:Page)=>expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);

async function start(page:Page){
  await page.goto("/configure");
  await button(page,"Create profile").click();
  await expect(page.getByRole("heading",{name:"Save your recovery key"})).toBeVisible();
  await button(page,"Show").click();
  const key=await page.getByLabel("Recovery key",{exact:true}).inputValue();
  expect(key.length).toBeGreaterThan(40);
  await button(page,"I’ve saved my key").click();
  await expect(page.getByText(/Local test mode/)).toBeVisible();
  return key;
}

async function remove(page:Page){
  await button(page,"Account").click();
  await button(page,"Delete profile").click();
  await page.getByLabel("Type DELETE to confirm").fill("DELETE");
  await button(page,"Delete permanently").click();
  await expect(button(page,"Create profile")).toBeVisible();
}

test("desktop drag-and-drop, interrupted upload, review, preferences and private link", async({page})=>{
  const failures:string[]=[];
  page.on("pageerror",err=>failures.push(err.name));
  page.on("console",msg=>{if(msg.text().includes("Content Security Policy")) failures.push("CSP");});
  const key=await start(page);
  let calls=0;
  await page.route("**/api/import",async route=>{
    calls++;
    if(calls===2) await route.abort();
    else await route.continue();
  });
  const dataTransfer=await page.evaluateHandle(content=>{
    const dt=new DataTransfer();
    dt.items.add(new File([content],"ratings.csv",{type:"text/csv"}));
    return dt;
  },csv);
  await page.locator(".drop").dispatchEvent("drop",{dataTransfer});
  await expect(page.getByRole("heading",{name:"Review your ratings"})).toBeVisible();
  await expect(page.getByText("1 invalid",{exact:true})).toBeVisible();
  await expect(page.getByText("Film, 1",{exact:false}).first()).toBeVisible();
  expect(calls).toBe(0);
  await button(page,"Import 63 ratings").click();
  await expect(page.getByRole("alert")).toContainText("Could not reach");
  await button(page,"Resume import").click();
  await expect(page.getByRole("heading",{name:"Import complete"})).toBeVisible();
  expect(calls).toBe(3);
  await expect(page.getByText("62 scored",{exact:true})).toBeVisible({timeout:25000});
  await expect(page.getByText("0 series · 1 episode · 0 other",{exact:true})).toBeVisible();
  await button(page,"See my rows").click();
  await expect(page.getByRole("article").first()).toBeVisible();
  await expect(page.getByRole("article").first().locator("p")).not.toBeEmpty();
  await expect(page.getByRole("article").first().locator("img")).toHaveJSProperty("complete",true);
  await button(page,"Hide movie").first().click();
  await expect(page.getByText(/Movie hidden/)).toBeVisible();
  await page.getByLabel("Original language").selectOption("ta");
  await page.getByRole("slider").press("ArrowRight");
  await button(page,"Move Hidden Gems up").click();
  await page.getByRole("checkbox",{name:"Outside Your Comfort Zone"}).uncheck();
  await button(page,"Save preferences").click();
  await expect(page.getByText(/Preferences saved/)).toBeVisible();
  await button(page,"Install").click();
  await button(page,"Show").click();
  const input=page.getByLabel("Manifest URL",{exact:true});
  const link=await input.inputValue();
  expect(link.endsWith("/manifest.json") && !link.includes(key)).toBe(true);
  const manifest=await page.request.get(link);
  expect(manifest.ok()).toBe(true);
  const {catalogs}=await manifest.json();
  expect(catalogs).toHaveLength(6);
  expect(catalogs[1].id).toBe("hidden-gems");
  expect(catalogs.find((c:{id:string})=>c.id==="language").name).toMatch(/Tamil/);
  await page.reload();
  await button(page,"Install").click();
  await expect(button(page,"Copy link")).toBeVisible();
  page.once("dialog",dialog=>dialog.accept());
  await button(page,"Replace link").click();
  await expect(page.getByText(/new private link/)).toBeVisible();
  await button(page,"Show").click();
  const rotated=await input.inputValue();
  expect(rotated!==link && rotated.endsWith("/manifest.json")).toBe(true);
  expect((await page.request.get(link)).status()).toBe(404);
  page.once("dialog",dialog=>dialog.accept());
  await button(page,"Revoke link").click();
  await expect(button(page,"Generate link")).toBeVisible();
  expect((await page.request.get(rotated)).status()).toBe(404);
  await remove(page);
  expect(failures).toEqual([]);
});

test("phone-sized setup, IMDb fallback, file picker, manual override and recovery", async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const key=await start(page);
  await fits(page);
  await button(page,"Trakt").click();
  await expect(page.getByRole("heading",{name:"Trakt unavailable"})).toBeVisible();
  await button(page,"IMDb profile").click();
  await page.getByLabel("Profile ID or URL").fill("https://www.imdb.com/user/ur12345678/ratings/?ref_=example");
  await button(page,"Save reference").click();
  await expect(page.getByText(/reference saved/)).toBeVisible();
  await expect(page.getByRole("heading",{name:"Automatic IMDb sync unavailable"})).toBeVisible();
  await button(page,"Import CSV instead").click();
  const picker=page.locator('input[type=file]');
  await picker.setInputFiles({name:"bad.csv",mimeType:"text/csv",buffer:Buffer.from("Unrelated\n1")});
  await expect(page.getByRole("alert")).toContainText("Missing");
  // setInputFiles also dispatches events on disabled inputs in WebKit.
  // Wait for the previous upload error to finish updating the profile.
  await expect(picker).toBeEnabled();
  await picker.setInputFiles({name:"film.csv",mimeType:"text/csv",buffer:Buffer.from(`${header}\n2,Title,8,2025-02-28,Movie,tt0000001`)});
  await button(page,"Import 1 rating").click();
  await expect(page.getByRole("heading",{name:"Import complete"})).toBeVisible();
  await fits(page);
  const score=page.getByLabel("Score for tt0000001");
  await expect(score).toHaveValue("8");
  await score.selectOption("1");
  await expect(score).toHaveValue("1");
  await button(page,"Undo rating").click();
  await expect(score).toHaveValue("8");
  await page.getByLabel("Watched",{exact:true}).click();
  await expect(page.getByLabel("Watched",{exact:true})).toBeChecked();
  await button(page,"Account").click();
  await fits(page);
  await button(page,"Sign out").click();
  await button(page,"Recover profile").click();
  await page.getByLabel("Recovery key").fill(key);
  await button(page,"Sign in").click();
  await expect(score).toHaveValue("8");
  await expect(page.getByLabel("Watched",{exact:true})).toBeChecked();
  await button(page,"Install").click();
  await expect(page.getByText(/installed link still works/)).toBeVisible();
  await fits(page);
  await remove(page);
});

test("a blocked sign-in cookie preserves the recovery path", async ({ page }) => {
  // Simulate a browser that accepted neither the secure cookie nor a session.
  await page.route("**/api/status", route => route.fulfill({ status: 401, json: { error: "Sign in." } }));
  const response = page.waitForResponse("**/api/create");
  await page.goto("/configure");
  await button(page, "Create profile").click();
  const { key } = await (await response).json();
  const warning = page.getByRole("alert");
  await expect(warning).toContainText(/recover your profile/);
  await expect(page.getByLabel("Recovery key", { exact: true })).toBeVisible();
  await button(page, "I’ve saved my key").click();
  await expect(warning).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recover your profile" })).toBeVisible();
  await page.unroute("**/api/status");
  await page.getByLabel("Recovery key").fill(key);
  await button(page, "Sign in").click();
  await expect(page.getByText(/Local test mode/)).toBeVisible();
  await remove(page);
});
