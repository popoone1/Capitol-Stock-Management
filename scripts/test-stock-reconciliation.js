"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const net = require("node:net");

const root = path.join(__dirname, "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "capitol-stock-check-"));
const dataDir = path.join(tempDir, "data");
const databasePath = path.join(dataDir, "capitol-stock.sqlite");
let server;
let output = "";

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function startServer(port) {
  server = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    env: { ...process.env, CAPITOL_DATA_DIR: dataDir, PORT: String(port), NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", chunk => { output += chunk.toString(); });
  server.stderr.on("data", chunk => { output += chunk.toString(); });
  const origin = `http://127.0.0.1:${port}`;
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Test server exited early:\n${output}`);
    try {
      const response = await fetch(`${origin}/api/health`);
      if (response.ok) return origin;
      lastError = new Error(`Health check returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Test server did not become ready (${lastError?.message || "unknown startup error"}):\n${output}`);
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise(resolve => server.once("exit", resolve));
  server.kill();
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 4000))]);
  if (server.exitCode === null) server.kill();
}

async function request(origin, pathname, { method = "GET", body, cookie = "", csrf = "", expectedStatus = null } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers.Origin = origin;
    headers["X-CSRF-Token"] = csrf;
  }
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${origin}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let payload = null;
  const contentType = response.headers.get("content-type") || "";
  if (text && contentType.includes("application/json")) {
    try {
      payload = JSON.parse(text);
    } catch (error) {
      throw new Error(`${method} ${pathname} returned invalid JSON: ${error.message}`);
    }
  }
  if (expectedStatus === null) {
    assert.equal(response.ok, true, `${method} ${pathname} failed (${response.status}): ${text}`);
  } else {
    assert.equal(response.status, expectedStatus, `${method} ${pathname} returned ${response.status}: ${text}`);
  }
  return { payload, response, text };
}

async function signIn(origin) {
  const { payload, response } = await request(origin, "/api/login", {
    method: "POST",
    body: { username: "stock-check-admin", password: "1234" },
  });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie, "login should create a session cookie");
  return { cookie, csrf: payload.csrfToken };
}

async function run() {
  const port = await unusedPort();
  let origin = await startServer(port);
  let previousMonthArchiveKey = "";
  try {
    await request(origin, "/api/setup", {
      method: "POST",
      body: { username: "stock-check-admin", displayName: "Regression Admin", password: "1234" },
    });
    let session = await signIn(origin);
    let bootstrap = (await request(origin, "/api/bootstrap", { cookie: session.cookie })).payload;
    assert.ok(bootstrap.stores.includes("Chemical Store") && bootstrap.stores.includes("Frozen Store"));
    const locationRows = (await request(origin, "/api/items", { cookie: session.cookie })).payload.locations;
    const locations = Object.fromEntries(locationRows.map(row => [row.name, row]));
    const chemical = locations["Chemical Store"];
    const frozen = locations["Frozen Store"];
    const dry = locations["Dry Store"];
    assert.ok(chemical && frozen && dry, "default stock locations are available");
    const createItem = async item => (await request(origin, "/api/admin/items", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { reorderLevel: 0, previousMonthQuantity: 0, ...item },
    })).payload.item;
    const hairnet = await createItem({
      sku: "CHE020",
      name: "Hairnet",
      category: "Chemical",
      store: "Chemical Store",
      unit: "pieces",
      receivedStockQuantity: 11,
      initialQuantity: 11,
      locationId: chemical.id,
    });
    const fish = await createItem({
      sku: "FRZ018",
      name: "Fish fillet",
      category: "Protein",
      store: "Frozen Store",
      unit: "kg",
      receivedStockQuantity: 13,
      initialQuantity: 13,
      locationId: frozen.id,
    });
    const emptyItem = await createItem({
      sku: "CHE021",
      name: "Out of stock test item",
      category: "Chemical",
      store: "Chemical Store",
      unit: "pieces",
      reorderLevel: 1,
      receivedStockQuantity: 0,
      initialQuantity: 0,
      locationId: chemical.id,
    });
    await stopServer();

    const localDb = new DatabaseSync(databasePath);
    try {
      localDb.prepare("UPDATE batches SET location_id = ?, quantity_remaining = 0 WHERE item_id = ?")
        .run(dry.id, hairnet.id);
      localDb.prepare("UPDATE batches SET location_id = ?, quantity_remaining = 3 WHERE item_id = ?")
        .run(dry.id, fish.id);
    } finally {
      localDb.close();
    }

    output = "";
    origin = await startServer(port);
    session = await signIn(origin);
    bootstrap = (await request(origin, "/api/bootstrap", { cookie: session.cookie })).payload;
    const inventory = (await request(origin, "/api/inventory", { cookie: session.cookie })).payload;
    const inventoryHairnet = inventory.items.find(row => row.id === hairnet.id);
    const inventoryFish = inventory.items.find(row => row.id === fish.id);
    const chemicalIssueItems = (await request(origin, `/api/items?locationId=${encodeURIComponent(chemical.id)}`, {
      cookie: session.cookie,
    })).payload.items;
    const frozenIssueItems = (await request(origin, `/api/items?locationId=${encodeURIComponent(frozen.id)}`, {
      cookie: session.cookie,
    })).payload.items;
    assert.equal(inventoryHairnet.remainder, 11, "inventory must preserve the recovered Hairnet balance");
    assert.equal(chemicalIssueItems.find(row => row.id === hairnet.id).on_hand, 11, "Hairnet issue availability must match Chemical Store inventory");
    assert.equal(inventoryFish.remainder, 13, "inventory must restore the recovered Fish fillet balance");
    assert.equal(frozenIssueItems.find(row => row.id === fish.id).on_hand, 13, "Fish fillet issue availability must match Frozen Store inventory");

    const wrongStoreReceipt = await fetch(`${origin}/api/stock/receipt`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-CSRF-Token": session.csrf,
        Cookie: session.cookie,
      },
      body: JSON.stringify({ itemId: hairnet.id, locationId: dry.id, quantity: 1 }),
    });
    assert.equal(wrongStoreReceipt.status, 400, "future receipts cannot create another cross-store balance");

    const localDate = new Date();
    const date = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, "0")}-${String(localDate.getDate()).padStart(2, "0")}`;
    await request(origin, "/api/stock/issue", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: {
        department: "Chef",
        person: "Togbe",
        issuedBy: "Regression Admin",
        date,
        lines: [
          { itemId: hairnet.id, locationId: chemical.id, quantity: 2 },
          { itemId: fish.id, locationId: frozen.id, quantity: 1 },
        ],
      },
    });
    const reportDb = new DatabaseSync(databasePath);
    try {
      reportDb.prepare(`
        UPDATE stock_transactions SET request_group_id = 'shared-multi-item-requisition'
        WHERE item_id IN (?, ?) AND request_date = ? AND quantity < 0 AND kind IN ('requisition', 'issue')
      `).run(hairnet.id, fish.id, date);
    } finally {
      reportDb.close();
    }
    const updatedInventory = (await request(origin, "/api/inventory", { cookie: session.cookie })).payload;
    const updatedIssueItems = (await request(origin, `/api/items?locationId=${encodeURIComponent(chemical.id)}`, {
      cookie: session.cookie,
    })).payload.items;
    assert.equal(updatedInventory.items.find(row => row.id === hairnet.id).remainder, 9);
    assert.equal(updatedIssueItems.find(row => row.id === hairnet.id).on_hand, 9);
    const dashboard = (await request(origin, "/api/dashboard", { cookie: session.cookie })).payload;
    assert.ok(dashboard.stockAlertItems.some(item => item.sku === emptyItem.sku && item.store === "Chemical Store" && item.remainder === 0));

    const report = async body => (await request(origin, "/api/reports", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body,
    })).payload;
    const dailyRequisitions = await report({ report: "stock", reportKind: "requisition", type: "daily", date });
    assert.equal(dailyRequisitions.rows.length, 2, "a shared request group retains every requisition item");
    assert.deepEqual(new Set(dailyRequisitions.rows.map(row => row.Item)), new Set(["Hairnet", "Fish fillet"]));
    const chemicalRequisitions = await report({ report: "stock", reportKind: "requisition", type: "daily", date, store: "Chemical Store" });
    assert.deepEqual(chemicalRequisitions.rows.map(row => row.Item), ["Hairnet"]);
    const frozenRequisitions = await report({ report: "stock", reportKind: "requisition", type: "daily", date, store: "Frozen Store" });
    assert.deepEqual(frozenRequisitions.rows.map(row => row.Item), ["Fish fillet"]);
    assert.equal((await report({ report: "stock", reportKind: "requisition", type: "range", from: date, to: date })).rows.length, 2);
    assert.equal((await report({ report: "stock", reportKind: "requisition", type: "monthly", month: date.slice(0, 7) })).rows.length, 2);
    assert.equal((await report({ report: "stock", reportKind: "entries", type: "daily", date })).rows.length, 2);
    assert.equal((await report({ report: "stock", reportKind: "movements", type: "daily", date })).rows.length, 4);
    const updates = await report({ report: "stock", reportKind: "updates", store: "Chemical Store" });
    assert.equal(updates.rows.length, 2, "stock updates include every catalog item in the selected store");

    const cooldownRooms = bootstrap.waterRooms.filter(room => room !== "Room 1");
    const exemptRooms = ["Room 28", "Room 29", "Room 30", "Room 31", "Room 32", "Room 36", "Room 38", "Room 39", "Room 1"];
    const waterRuleResponse = await request(origin, "/api/admin/water-rules", {
      method: "PUT",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { cooldownRooms, exemptRooms },
    });
    assert.ok(waterRuleResponse.payload.waterRules.exemptRooms.includes("Room 1"));
    let water = (await request(origin, "/api/water", { cookie: session.cookie })).payload;
    assert.ok(water.recipients.find(recipient => recipient.recipient === "Room 1").dailyAllowed);
    await request(origin, "/api/water/issue", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { recipients: ["Room 1"], quantity: 1, requestedBy: bootstrap.waterRequesters[0], issuedBy: "Regression Admin" },
    });
    assert.ok(bootstrap.waterRequesters.length > 1, "water report test has multiple requesters");
    const secondWaterIssue = await request(origin, "/api/water/issue", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { recipients: [bootstrap.waterStaff[0]], quantity: 2, requestedBy: bootstrap.waterRequesters[1], issuedBy: "Second Issuer" },
    });
    assert.equal(secondWaterIssue.response.status, 200);
    const dailyWaterReport = await report({ report: "water", type: "daily", date });
    assert.deepEqual(dailyWaterReport.headers, ["Rooms/ Area", "Quantity In Packs", "Requested By", "Issued By"]);
    assert.ok(dailyWaterReport.rows.every(row => row["Requested By"] && row["Issued By"]));
    assert.ok(dailyWaterReport.rows.some(row => row["Requested By"] === bootstrap.waterRequesters[0] && row["Issued By"] === "Regression Admin"));
    assert.ok(dailyWaterReport.rows.some(row => row["Requested By"] === bootstrap.waterRequesters[1] && row["Issued By"] === "Second Issuer"));

    const requests = (await request(origin, "/api/requests", { cookie: session.cookie })).payload;
    assert.equal(requests.rows.length, 2, "current-month requests list every issued item");
    const archives = (await request(origin, "/api/requests/archives", { cookie: session.cookie })).payload.archives;
    assert.ok(archives.length > 0, "a completed-month request archive is created");
    assert.ok(archives[0].stores.includes("Chemical Store"));
    assert.equal(archives[0].rows.length, 0, "empty request archives retain the store list with zero rows");

    const shell = await request(origin, "/");
    assert.ok(shell.text.includes('class="boot-screen"'), "the PWA starts with a visible workspace splash");
    assert.ok(shell.text.includes("Loading the latest live workspace and inventory"), "the splash communicates live startup loading");
    const manifest = (await request(origin, "/manifest.json")).payload;
    assert.equal(manifest.display, "standalone");
    assert.deepEqual(manifest.icons.map(icon => icon.sizes), ["192x192", "512x512"]);
    const worker = await request(origin, "/service-worker.js");
    assert.ok(worker.text.includes("capitol-stock-shell-v4"), "the refreshed PWA shell is installed for mobile clients");
    assert.equal(bootstrap.appVersion, "1.0.7", "the app exposes its current PC release version");
    for (const pathname of ["/assets/capitol-stock-icon-180.png", "/assets/capitol-stock-icon-192.png", "/assets/capitol-stock-icon-512.png"]) {
      const asset = await request(origin, pathname);
      assert.equal(asset.response.status, 200);
      assert.ok(asset.text.length > 0 || asset.response.headers.get("content-type") === "image/png");
    }

    await stopServer();
    output = "";
    origin = await startServer(port);
    session = await signIn(origin);
    const restartedItems = (await request(origin, `/api/items?locationId=${encodeURIComponent(chemical.id)}`, {
      cookie: session.cookie,
    })).payload.items;
    const restartedFrozenItems = (await request(origin, `/api/items?locationId=${encodeURIComponent(frozen.id)}`, {
      cookie: session.cookie,
    })).payload.items;
    assert.equal(restartedItems.find(row => row.id === hairnet.id).on_hand, 9, "reconciliation is idempotent after issuing stock");
    assert.equal(restartedFrozenItems.find(row => row.id === fish.id).on_hand, 12, "other store balances remain aligned after restart");
    water = (await request(origin, "/api/water", { cookie: session.cookie })).payload;
    assert.ok(water.rules.exemptRooms.includes("Room 1"), "water rule edits persist after restart");

    for (const item of [hairnet, fish, emptyItem]) {
      await request(origin, `/api/admin/items/${encodeURIComponent(item.id)}`, {
        method: "DELETE",
        cookie: session.cookie,
        csrf: session.csrf,
        body: {},
      });
    }
    const archivedBeforeRestore = (await request(origin, "/api/admin/archived-items", { cookie: session.cookie })).payload.items;
    assert.deepEqual(new Set(archivedBeforeRestore.map(item => item.id)), new Set([hairnet.id, fish.id, emptyItem.id]));
    assert.equal((await request(origin, "/api/inventory", { cookie: session.cookie })).payload.items.length, 0,
      "archived items are not in active inventory");
    const invalidBulkRestore = await request(origin, "/api/admin/archived-items/restore", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { itemIds: [fish.id, "missing-item-id"] },
      expectedStatus: 404,
    });
    assert.equal(invalidBulkRestore.response.status, 404);
    assert.equal((await request(origin, "/api/admin/archived-items", { cookie: session.cookie })).payload.items.length, 3,
      "bulk restore rejects all IDs atomically if any selected item is invalid");
    const singleRestore = await request(origin, "/api/admin/archived-items/restore", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { itemIds: [hairnet.id] },
    });
    assert.equal(singleRestore.payload.restored, 1, "an archived item can be restored individually");
    assert.equal((await request(origin, "/api/inventory", { cookie: session.cookie })).payload.items
      .find(item => item.id === hairnet.id).on_hand, 9, "individual restoration preserves existing stock");
    const bulkRestore = await request(origin, "/api/admin/archived-items/restore", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { itemIds: [fish.id, emptyItem.id] },
    });
    assert.equal(bulkRestore.payload.restored, 2, "multiple archived items can be restored in one operation");
    const restoredInventory = (await request(origin, "/api/inventory", { cookie: session.cookie })).payload;
    assert.equal(restoredInventory.items.length, 3, "all restored catalog items return to active inventory");
    assert.equal(restoredInventory.items.find(item => item.id === fish.id).on_hand, 12,
      "bulk restoration preserves the selected items' existing stock");
    assert.equal((await request(origin, "/api/admin/archived-items", { cookie: session.cookie })).payload.items.length, 0);

    await stopServer();
    const snapshotDb = new DatabaseSync(databasePath);
    try {
      const currentDate = new Date();
      const currentMonth = `${currentDate.getFullYear()}-${String(currentDate.getMonth() + 1).padStart(2, "0")}`;
      previousMonthArchiveKey = currentDate.getMonth() === 0
        ? `${currentDate.getFullYear() - 1}-12`
        : `${currentDate.getFullYear()}-${String(currentDate.getMonth()).padStart(2, "0")}`;
      snapshotDb.prepare(`
        INSERT OR REPLACE INTO inventory_month_archives (month, payload, created_at)
        VALUES (?, ?, ?)
      `).run(previousMonthArchiveKey, JSON.stringify({
        month: previousMonthArchiveKey,
        stores: ["Chemical Store"],
        inventoryColumns: [],
        items: [{
          id: emptyItem.id,
          sku: emptyItem.sku,
          name: emptyItem.name,
          category: emptyItem.category,
          store: emptyItem.store,
          unit: emptyItem.unit,
          active: true,
          previous_month_quantity: 0,
          received_stock_quantity: 0,
          current_quantity: 0,
          removed: 0,
          remainder: 0,
          status_percent: 0,
          status_color: "danger",
          custom_values: {},
        }],
      }), new Date().toISOString());
      assert.ok(currentMonth > previousMonthArchiveKey, "previous-month archive fixture targets the opening-stock period");
    } finally {
      snapshotDb.close();
    }

    output = "";
    origin = await startServer(port);
    session = await signIn(origin);
    await request(origin, `/api/admin/items/${encodeURIComponent(emptyItem.id)}`, {
      method: "PUT",
      cookie: session.cookie,
      csrf: session.csrf,
      body: {
        sku: emptyItem.sku,
        name: emptyItem.name,
        category: emptyItem.category,
        store: emptyItem.store,
        unit: emptyItem.unit,
        reorderLevel: 0,
        previousMonthQuantity: 4,
        receivedStockQuantity: 0,
        customValues: {},
      },
    });
    const updatedOpeningInventory = (await request(origin, "/api/inventory", { cookie: session.cookie })).payload;
    const updatedOpeningItem = updatedOpeningInventory.items.find(item => item.id === emptyItem.id);
    assert.equal(updatedOpeningItem.previous_month_quantity, 4, "editing previous-month stock overrides any stale archive value");
    assert.equal(updatedOpeningItem.current_quantity, 4);
    assert.equal(updatedOpeningItem.remainder, 4);
    const updatedOpeningItems = (await request(origin, `/api/items?locationId=${encodeURIComponent(chemical.id)}`, {
      cookie: session.cookie,
    })).payload.items;
    assert.equal(updatedOpeningItems.find(item => item.id === emptyItem.id).on_hand, 4, "opening stock edits update stock issue availability");
    const updatedOpeningArchives = (await request(origin, "/api/inventory/archives", { cookie: session.cookie })).payload.archives;
    const updatedClosingItem = updatedOpeningArchives.find(archive => archive.month === previousMonthArchiveKey)
      ?.items.find(item => item.id === emptyItem.id);
    assert.equal(updatedClosingItem?.remainder, 4, "previous-month archive reflects the corrected opening balance");

    const archiveDb = new DatabaseSync(databasePath);
    try {
      archiveDb.prepare(`
        INSERT OR REPLACE INTO inventory_month_archives (month, payload, created_at)
        VALUES (?, ?, ?)
      `).run("2000-01", JSON.stringify({
        month: "2000-01",
        stores: ["Chemical Store"],
        inventoryColumns: [],
        items: [{
          id: hairnet.id,
          sku: "CHE020",
          name: "Hairnet",
          category: "Chemical",
          store: "Chemical Store",
          unit: "pieces",
          active: true,
          previous_month_quantity: 8,
          received_stock_quantity: 3,
          current_quantity: 11,
          removed: 2,
          remainder: 9,
          status_percent: 81.8,
          status_color: "good",
          custom_values: {},
        }],
      }), new Date().toISOString());
    } finally {
      archiveDb.close();
    }

    const invalidClear = await request(origin, "/api/admin/clear-stock-quantities", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { confirmation: "CLEAR ALL" },
      expectedStatus: 400,
    });
    assert.equal(invalidClear.response.status, 400, "stock clearing requires its specific confirmation phrase");
    const clearResult = await request(origin, "/api/admin/clear-stock-quantities", {
      method: "POST",
      cookie: session.cookie,
      csrf: session.csrf,
      body: { confirmation: "CLEAR STOCK QUANTITIES" },
    });
    assert.equal(clearResult.response.status, 200);
    assert.equal(clearResult.payload.items, 3, "clearing preserves all stock catalog items");
    const clearedInventory = (await request(origin, "/api/inventory", { cookie: session.cookie })).payload;
    assert.equal(clearedInventory.items.length, 3);
    assert.ok(clearedInventory.items.every(item =>
      item.previous_month_quantity === 0 &&
      item.received_stock_quantity === 0 &&
      item.current_quantity === 0 &&
      item.removed === 0 &&
      item.remainder === 0 &&
      item.status_percent === 0,
    ), "all active inventory quantity columns are zero");
    const clearedStoreItems = (await request(origin, `/api/items?locationId=${encodeURIComponent(chemical.id)}`, {
      cookie: session.cookie,
    })).payload.items;
    assert.equal(clearedStoreItems.find(item => item.id === hairnet.id).on_hand, 0);
    assert.deepEqual(new Set(clearedInventory.locations.map(location => location.name)), new Set([
      "Chemical Store", "Dry Store", "Frozen Store", "Fruit Store", "Protein Store", "Vegetable Store",
    ]));
    const clearedRequests = (await request(origin, "/api/requests", { cookie: session.cookie })).payload;
    assert.equal(clearedRequests.rows.length, 0, "cleared stock requests no longer have active quantities");
    const clearedRequestArchives = (await request(origin, "/api/requests/archives", { cookie: session.cookie })).payload.archives;
    assert.ok(clearedRequestArchives.every(archive => archive.rows.length === 0));
    const clearedInventoryArchives = (await request(origin, "/api/inventory/archives", { cookie: session.cookie })).payload.archives;
    const retainedArchive = clearedInventoryArchives.find(archive => archive.month === "2000-01");
    assert.ok(retainedArchive, "inventory archive metadata and entries are retained");
    assert.equal(retainedArchive.items[0].sku, "CHE020");
    assert.equal(retainedArchive.items[0].previous_month_quantity, 0);
    assert.equal(retainedArchive.items[0].received_stock_quantity, 0);
    assert.equal(retainedArchive.items[0].current_quantity, 0);
    assert.equal(retainedArchive.items[0].removed, 0);
    assert.equal(retainedArchive.items[0].remainder, 0);
    assert.equal(retainedArchive.items[0].status_percent, 0);
    const clearedAdmin = (await request(origin, "/api/admin", { cookie: session.cookie })).payload;
    assert.ok(clearedAdmin.audit.some(entry => entry.action === "stock.quantities.clear"));

    await stopServer();
    output = "";
    origin = await startServer(port);
    session = await signIn(origin);
    const persistedItems = (await request(origin, "/api/items", { cookie: session.cookie })).payload.items;
    assert.ok(persistedItems.every(item => item.on_hand === 0), "cleared balances remain zero after restart");
    assert.equal((await request(origin, "/api/requests", { cookie: session.cookie })).payload.rows.length, 0);
    console.log("Stock reports, water reports/rules, dashboard alerts, version metadata, PWA and stock-quantity clearing checks passed.");
  } finally {
    await stopServer();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  if (output) console.error(output);
  process.exitCode = 1;
});
