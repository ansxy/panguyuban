import assert from "node:assert/strict";
import {
  addTicketFolder,
  foldersForTicket,
  formatTicketContext,
  parseTicketFolders,
  promoteTicketFolder,
  removeTicketFolder,
} from "./ticket_folders.ts";

// Migrates legacy string map and keeps array entries deduplicated.
const migrated = parseTicketFolders(
  JSON.stringify({
    "": "~/project/api",
    "PAN-1": "~/project/web",
    "PAN-2": ["~/project/api", "~/project/web", "~/project/api"],
  })
);
assert.deepEqual(foldersForTicket(migrated, "PAN-1"), ["~/project/web"]);
assert.deepEqual(foldersForTicket(migrated, "PAN-2"), ["~/project/api", "~/project/web"]);
assert.deepEqual(foldersForTicket(migrated, "PAN-99"), ["~/project/api"]);

// Adding, promoting to base, and removing folders preserve order and explicit empty state.
let map = addTicketFolder({}, "PAN-10", "~/project/api");
map = addTicketFolder(map, "PAN-10", "~/project/web");
assert.deepEqual(foldersForTicket(map, "PAN-10"), ["~/project/api", "~/project/web"]);

map = promoteTicketFolder(map, "PAN-10", "~/project/web");
assert.deepEqual(foldersForTicket(map, "PAN-10"), ["~/project/web", "~/project/api"]);
assert.deepEqual(foldersForTicket(map, "PAN-NEW"), ["~/project/web"]);

map = removeTicketFolder(map, "PAN-10", "~/project/web");
assert.deepEqual(foldersForTicket(map, "PAN-10"), ["~/project/api"]);
map = removeTicketFolder(map, "PAN-10", "~/project/api");
assert.deepEqual(foldersForTicket(map, "PAN-10"), []);

// Clipboard context includes folder context only when 2+ folders are selected.
const ticket = {
  key: "PAN-42",
  title: "Sync checkout session",
  url: "https://plane.example.com/acme/issues/42",
};
assert.equal(
  formatTicketContext(ticket, ["~/project/api"]),
  "PAN-42: Sync checkout session\nhttps://plane.example.com/acme/issues/42"
);
assert.equal(
  formatTicketContext(ticket, ["~/project/api", "~/project/web", "~/project/shared"]),
  [
    "PAN-42: Sync checkout session",
    "https://plane.example.com/acme/issues/42",
    "Base folder: ~/project/api",
    "Related folders: ~/project/web, ~/project/shared",
  ].join("\n")
);

for (const bad of [null, "", "{", "[]", "42"]) {
  assert.deepEqual(parseTicketFolders(bad), {});
}

console.log("ticket_folders: ok");
