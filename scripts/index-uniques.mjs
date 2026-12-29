// Build the lookup used by Item:GetUniqueDBItem for XML and clipboard gear.
// Run the original item loader on the pinned data once during packaging.
import fs from "node:fs";
import path from "node:path";
import {gunzipSync} from "node:zlib";
import {LuaFactory} from "wasmoon";
import {runInThisContext} from "node:vm";

const lab = process.argv[2];
const files=JSON.parse(gunzipSync(fs.readFileSync(path.join(lab,"pob.gz"))));
const boot=runInThisContext(fs.readFileSync(path.join(lab,"runtime.js"),"utf8")+"\nboot");
const exportLevels = `
assert(not main.uniqueDB.loading, "Unique DB did not finish loading")
local levels={}
for name, item in pairs(main.uniqueDB.list) do
    local req=item.requirements
    levels[name]=assert(req.naturalLevel or req.level)
end
function compareJson() return json.encode(levels) end
`;
const lookup = await boot(new LuaFactory(), files, fs.readFileSync(path.join(lab,"compare.lua"),"utf8")+exportLevels+fs.readFileSync(process.argv[4],"utf8"));
const levels = lookup({});
if(Object.keys(levels).length<500 || Object.values(levels).some(v=>!Number.isInteger(v)||v<0)) throw Error("Incomplete unique level data");
fs.writeFileSync(process.argv[3],JSON.stringify(levels));
console.log("Indexed",Object.keys(levels).length,"unique item requirements.");
